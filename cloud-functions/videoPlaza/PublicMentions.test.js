const test = require('node:test');
const assert = require('node:assert/strict');
const { memoryDB } = require('../testSupport/memoryDatabase');
const { createPublicMentions, idFor } = require('./publicMentions');
const { publicSource } = require('./publicSource');
const { hasUnread } = require('./conversationState');

async function fixture() {
    const db = memoryDB();
    const blocked = new Set();
    const service = createPublicMentions(db, { allowedPeers: async (_, ids) => new Set(ids.filter(id => !blocked.has(id))) });
    await db.collection('plaza_videos').doc('video-doc').set({ videoId: 'video', isAuthorized: true, stats: { comments: 0 } });
    for (let i = 1; i <= 6; i++) await db.collection('coach_connections').doc(`space-${i}`).set({ coachUserId: 'author', studentUserId: `user-${i}`, status: 'active' });
    const add = (extra = {}) => service.addComment({ userId: 'author', userName: '作者', videoId: 'video', content: '引用时的原文',
        mentionUserIds: ['user-1'], clientRequestId: 'request', ...extra });
    const rows = async name => (await db.collection(name).where({}).get()).data;
    return { db, blocked, service, add, rows };
}

test('public mention retry produces one card, one comment and recipient-only unread', async () => {
    const f = await fixture();
    await Promise.all([f.add(), f.add()]);
    assert.equal((await f.rows('plaza_comments')).length, 1);
    const cards = await f.rows('coach_workspace_direct_messages');
    assert.equal(cards.length, 1);
    assert.match((await f.rows('plaza_comments'))[0].id, /^[a-f0-9-]{36}$/);
    const state = (await f.rows('coach_workspace_direct_state'))[0];
    assert.equal(hasUnread(state, 'author'), false);
    assert.equal(hasUnread(state, 'user-1'), true);
    await f.db.collection('coach_workspace_direct_state').doc('space-1').update({ readSeqByUser: { 'user-1': 1 } });
    await f.add();
    assert.equal(hasUnread((await f.rows('coach_workspace_direct_state'))[0], 'user-1'), false);
    assert.equal((await f.rows('coach_workspace_items')).length, 0);
    const jobs = await f.rows('notification_outbox');
    const eventId = `mention:${cards[0]._id}`;
    assert.equal(jobs.length, 1);
    assert.ok(jobs[0].nextAttemptAt instanceof Date);
    assert.deepEqual(jobs[0], { _id: idFor(JSON.stringify(['user-1', eventId])),
        ownerId: 'user-1', peerId: 'author', role: 'student', connectionId: 'space-1',
        itemId: '', kind: 'mention', eventId, createdAt: +cards[0].createdAt,
        attempts: 0, nextAttemptAt: jobs[0].nextAttemptAt, status: 'pending' });
});

test('failed notification enqueue rolls back only the card; retry commits one event per valid recipient', async () => {
    const f = await fixture();
    await f.db.collection('coach_connections').doc('space-1').set({
        relationshipType: 'friend', memberUserIdA: 'user-1', memberUserIdB: 'author', status: 'active'
    });
    await f.db.collection('coach_connections').doc('space-2').set({
        coachUserId: 'user-2', studentUserId: 'author', status: 'active'
    });
    f.db.failWriteCollection = 'notification_outbox';
    const result = await f.add({ mentionUserIds: ['user-1', 'user-2'] });
    assert.equal(result.success, true);
    assert.equal((await f.rows('plaza_comments')).length, 1);
    assert.equal((await f.rows('coach_workspace_direct_messages')).length, 0);
    assert.equal((await f.rows('notification_outbox')).length, 0);
    f.db.failWriteCollection = null;
    await f.service.deliverComment(result.comment.id);
    await f.service.deliverComment(result.comment.id);
    assert.equal((await f.rows('coach_workspace_direct_messages')).length, 2);
    const jobs = await f.rows('notification_outbox');
    assert.deepEqual(jobs.map(job => [job.ownerId, job.role]).sort(), [['user-1', ''], ['user-2', 'coach']]);
});

test('comment and durable job commit together; failed delivery retries without duplicating', async () => {
    const f = await fixture();
    f.db.failWriteCollection = 'plaza_mention_outbox';
    await assert.rejects(f.add());
    assert.equal((await f.rows('plaza_comments')).length, 0);
    f.db.failWriteCollection = 'coach_workspace_direct_state';
    assert.equal((await f.add()).success, true);
    assert.equal((await f.rows('coach_workspace_direct_messages')).length, 0);
    assert.equal((await f.rows('plaza_mention_outbox'))[0].status, 'pending');
    f.db.failWriteCollection = null;
    await f.service.deliverComment((await f.rows('plaza_comments'))[0].id);
    assert.equal((await f.rows('coach_workspace_direct_messages')).length, 1);
    assert.equal((await f.rows('plaza_mention_outbox'))[0].status, 'delivered');
});

test('max five recipients, current connection and both-direction block govern delivery', async () => {
    const f = await fixture();
    f.blocked.add('user-2');
    await f.db.collection('coach_connections').doc('space-3').update({ status: 'disconnected' });
    await f.add({ mentionUserIds: Array.from({ length: 6 }, (_, i) => `user-${i + 1}`) });
    assert.deepEqual((await f.rows('coach_workspace_direct_messages')).map(x => x.connectionId).sort(), ['space-1', 'space-4', 'space-5']);
    assert.equal((await f.rows('coach_connections')).length, 6);
});

test('disconnect or block during pending delivery prevents later private card', async () => {
    for (const action of ['disconnect', 'block', 'delete']) {
        const f = await fixture();
        f.db.failWriteCollection = 'coach_workspace_direct_state'; await f.add(); f.db.failWriteCollection = null;
        if (action === 'disconnect') await f.db.collection('coach_connections').doc('space-1').update({ status: 'disconnected' });
        if (action === 'block') f.blocked.add('user-1');
        if (action === 'delete') await f.db.collection('plaza_comments').doc((await f.rows('plaza_comments'))[0].id).update({ deleted: true });
        await f.service.deliverComment((await f.rows('plaza_comments'))[0].id);
        assert.equal((await f.rows('coach_workspace_direct_messages')).length, 0);
        assert.equal((await f.rows('notification_outbox')).length, 0);
    }
});

test('source preserves quoted original on edit and hides text when source unavailable', async () => {
    const f = await fixture(); await f.add();
    const source = (await f.rows('coach_workspace_direct_messages'))[0].source;
    await f.db.collection('plaza_comments').doc(source.commentId).update({ content: '修改后' });
    assert.equal((await publicSource(f.db, source)).quotedText, '引用时的原文');
    await f.db.collection('plaza_comments').doc(source.commentId).update({ deleted: true });
    assert.equal((await publicSource(f.db, source)).quotedText, '');
    await f.db.collection('plaza_comments').doc(source.commentId).update({ deleted: false });
    await f.db.collection('plaza_videos').doc('video-doc').update({ isAuthorized: false });
    assert.equal((await publicSource(f.db, source)).available, false);
    assert.equal((await f.rows('coach_workspace_direct_messages')).length, 1);
});

test('ordinary public comments create no private event and expose the public messaging contracts', async () => {
    const f = await fixture(); await f.add({ mentionUserIds: [] });
    assert.equal((await f.rows('coach_workspace_direct_messages')).length, 0);
    assert.equal((await f.rows('notification_outbox')).length, 0);
    assert.equal(typeof require('./contactPolicy').createContactPolicy, 'function');
    assert.equal(typeof require('./conversationState').hasUnread, 'function');
    assert.equal(typeof require('./publicSource').publicSource, 'function');
});
