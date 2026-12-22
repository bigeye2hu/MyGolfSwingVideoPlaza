const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const vm = require('vm');
const { createRequire } = require('module');
const { createPlazaTestDatabase: testDB } = require('../testSupport/plazaDatabase');
const { createRecommendationService, COLLECTIONS } = require('./recommendationService');
const { canonicalContentId, buildQueue, isEligible } = require('./recommendationPolicy');
const { createContactPolicy } = require('./contactPolicy');

async function fixture(count = 30, options = {}) {
    const db = testDB(); let timestamp = Date.UTC(2026, 10, 20, 0, 0, 0);
    for (let i = 0; i < count; i++) await db.collection('plaza_videos').doc(`video-${String(i).padStart(5, '0')}`).set({
        videoId: `v${i}`, title: `高尔夫教学 ${i}`, vodURL: `https://media.example/${i}.mp4`, duration: 60,
        sourceAwemeId: String(10000 + i), isAuthorized: true, coachId: `coach${i % 7}`,
        categoryId: `category${i % 5}`, publishTime: timestamp - i * 1000000,
        qualityReview: { qualityScore: 60 + i % 40 }, stats: { views: 0 }
    });
    const service = createRecommendationService(db, { authenticate: async (_, params) =>
        params.authToken === 'valid-a' ? { userId: 'account-a' } : params.authToken === 'valid-b' ? { userId: 'account-b' } : null
    }, { now: () => timestamp, ...options });
    const viewer = { guestId: 'guest-random-00000001' };
    const feed = params => service.getRecommendedFeed({}, { ...viewer, ...params });
    const history = params => service.getWatchHistory({}, { ...viewer, ...params });
    const report = (historyEpoch, events, extra) => service.reportPlaybackEvents({}, { ...viewer, historyEpoch, events, ...extra });
    const rows = async name => (await db.collection(name).where({}).get()).data;
    return { db, service, viewer, feed, history, report, rows, advance: ms => { timestamp += ms; }, time: () => timestamp };
}

const frame = (id, extra = {}) => ({ eventId: `frame-${id}`, playbackSessionId: `playback-${id}`, videoId: id,
    type: 'firstFrame', source: 'recommended', ...extra });

test('whole-library queue reaches old inventory beyond 500, deduplicates canonical sources and excludes ineligible content', async () => {
    const f = await fixture(637);
    await f.db.collection('plaza_videos').doc('alias').set({ videoId: 'duplicate', sourceAwemeId: 10001,
        title: 'same source', vodURL: 'https://media.example/alias', isAuthorized: true });
    await f.db.collection('plaza_videos').doc('hidden').set({ videoId: 'hidden', vodURL: 'x', isAuthorized: true, qualityStatus: 'hidden' });
    await f.db.collection('plaza_videos').doc('pending').set({ videoId: 'pending', vodURL: 'x', isAuthorized: true, categoryId: 'pending_subcategory' });
    let page = await f.feed({ requestId: 'whole-library' }), ids = [], contentIds = [];
    const firstPage = page;
    await f.db.collection('plaza_videos').doc('new-after-snapshot').set({ videoId: 'new', vodURL: 'x', isAuthorized: true });
    while (true) {
        ids.push(...page.videos.map(row => row.videoId)); contentIds.push(...page.videos.map(row => row.contentId));
        if (!page.hasMore) break;
        assert.equal(page.videos.length, 12);
        page = await f.feed({ sessionId: page.sessionId, cursor: page.nextCursor });
    }
    assert.equal(ids.length, 637); assert.equal(new Set(contentIds).size, 637);
    assert.ok(ids.includes('v636')); assert.ok(!ids.includes('new')); assert.ok(!ids.includes('hidden'));
    assert.equal(page.endReason, 'unseen_exhausted'); assert.equal(page.nextCursor, null);
    assert.deepEqual((await f.feed({ requestId: 'whole-library' })).videos.map(row => row.videoId), firstPage.videos.map(row => row.videoId));
});

test('quality pool preserves unknown scores; numeric source IDs match; author/topic spreading is feasible', () => {
    assert.equal(canonicalContentId({ videoId: '1', sourceAwemeId: 12345 }), 'douyin:12345');
    assert.equal(isEligible({ videoId: '1', vodURL: 'x', isAuthorized: true, qualityReview: { qualityScore: null } }), true);
    assert.equal(isEligible({ videoId: '1', vodURL: 'x', isAuthorized: true, qualityReview: { qualityScore: 39 } }), false);
    const videos = Array.from({ length: 36 }, (_, i) => ({ _id: String(i), videoId: String(i), vodURL: 'x', isAuthorized: true,
        coachId: `author${i % 4}`, categoryId: `topic${i % 3}`, qualityReview: { qualityScore: 90 - i } }));
    const queue = buildQueue(videos, { seed: 'seed' });
    for (let i = 1; i < queue.length - 5; i++) assert.notEqual(queue[i].coachId, queue[i - 1].coachId);
    assert.deepEqual(buildQueue(videos, { seed: 'seed' }), queue);
});

test('concurrent replay of a cursor commits one stable page and advances once', async () => {
    const f = await fixture(60), first = await f.feed({ requestId: 'concurrent' });
    const args = { sessionId: first.sessionId, cursor: first.nextCursor };
    const [a, b] = await Promise.all([f.feed(args), f.feed(args)]);
    assert.deepEqual(a, b); assert.equal((await f.rows(COLLECTIONS.PAGES)).length, 2);
    const next = await f.feed({ sessionId: a.sessionId, cursor: a.nextCursor });
    assert.equal(new Set([...first.videos, ...a.videos, ...next.videos].map(row => row.contentId)).size, 36);
    await assert.rejects(f.feed({ sessionId: a.sessionId, cursor: `${a.nextCursor}x` }), { code: 'INVALID_CURSOR' });
});

test('12-item batches cap an author at two whenever alternatives exist and progressively relax only to fill shortages', () => {
    const videos = Array.from({ length: 72 }, (_, i) => ({ _id: String(i), videoId: String(i), vodURL: 'x', isAuthorized: true,
        coachId: i < 36 ? 'dominant' : `alternative-${i % 18}`, qualityReview: { qualityScore: i < 36 ? 100 : 50 } }));
    const queue = buildQueue(videos, { seed: 'quota' });
    const first = queue.slice(0, 12), counts = new Map();
    for (const row of first) counts.set(row.coachId, (counts.get(row.coachId) || 0) + 1);
    assert.ok([...counts.values()].every(count => count <= 2)); assert.equal(queue.length, 72);
    const concentrated = videos.slice(0, 15);
    assert.equal(buildQueue(concentrated, { seed: 'shortage' }).length, 15);
});

test('only firstFrame creates history; repeated events, seeking, failures and loops do not inflate watches or views', async () => {
    const f = await fixture(), first = await f.feed();
    await f.report(first.historyEpoch, [frame('v0', { type: 'failure', eventId: 'failure-0' }), frame('v1', { type: 'progress', watchedSeconds: 30 })]);
    assert.equal((await f.history()).entries.length, 0);
    const event = frame('v0', { startupMilliseconds: 230, prewarmed: true, stallSeconds: 0 });
    const result = await f.report(first.historyEpoch, [event]);
    assert.equal(result.accepted, 1); assert.equal((await f.history()).entries.length, 1);
    assert.equal((await f.report(first.historyEpoch, [event])).duplicates, 1);
    f.advance(10000);
    const progress = frame('v0', { type: 'progress', eventId: 'progress-1', positionSeconds: 45, watchedSeconds: 1000 });
    await f.report(first.historyEpoch, [progress]);
    let entry = (await f.history()).entries[0];
    assert.equal(entry.positionSeconds, 45); assert.equal(entry.watchedSeconds, 12); assert.equal(entry.completed, false);
    f.advance(70000);
    await f.report(first.historyEpoch, [frame('v0', { type: 'ended', eventId: 'ended-1', watchedSeconds: 1000, positionSeconds: 60 })]);
    await f.report(first.historyEpoch, [frame('v0', { eventId: 'another-play', playbackSessionId: 'second-play' })]);
    entry = (await f.history()).entries[0];
    assert.equal(entry.watchedSeconds, 60); assert.equal(entry.completed, false); assert.equal(entry.positionSeconds, 0);
    assert.equal((await f.db.collection('plaza_videos').doc('video-00000').get()).data[0].stats.views, 1);
    const metric = (await f.rows(COLLECTIONS.EVENTS)).find(row => row.eventId === event.eventId);
    assert.equal(metric.startupMilliseconds, 230); assert.equal(metric.prewarmed, true);
    await assert.rejects(f.report(first.historyEpoch, [frame('v2', { source: 'preload' })]), { code: 'INVALID_EVENT' });
    assert.equal((await f.history()).entries.length, 1);
});

test('offline event time restores watched duration and late prior sessions cannot overwrite latest progress', async () => {
    const f = await fixture(), first = await f.feed(), start = f.time(); f.advance(120000);
    await f.report(first.historyEpoch, [frame('v0', { occurredAt: start }), frame('v0', { eventId: 'offline-progress', type: 'progress',
        occurredAt: new Date(start + 55000).toISOString(), watchedSeconds: 55, positionSeconds: 55 })]);
    let entry = (await f.history()).entries[0];
    assert.equal(entry.watchedSeconds, 55); assert.equal(entry.lastPlayedAt, start + 55000);
    await f.report(first.historyEpoch, [frame('v0', { eventId: 'latest-first', playbackSessionId: 'latest', occurredAt: start + 100000 }),
        frame('v0', { eventId: 'latest-progress', playbackSessionId: 'latest', type: 'progress', occurredAt: start + 110000, watchedSeconds: 10, positionSeconds: 10 })]);
    await f.report(first.historyEpoch, [frame('v0', { eventId: 'late-ended', type: 'ended', occurredAt: start + 60000, watchedSeconds: 60, positionSeconds: 60 })]);
    entry = (await f.history()).entries[0];
    assert.equal(entry.positionSeconds, 10); assert.equal(entry.completed, false); assert.equal(entry.lastPlayedAt, start + 110000);
    assert.equal(entry.watchedSeconds, 60);
});

test('40-day offline playback retains original history time and duration; invalid/future times identify the offending event', async () => {
    const f = await fixture(), first = await f.feed();
    const past = f.time() - 40 * 86400000;
    await f.report(first.historyEpoch, [frame('v0', { occurredAt: past }), frame('v0', {
        eventId: 'long-offline-progress', type: 'progress', occurredAt: past + 55000, watchedSeconds: 55, positionSeconds: 55
    })]);
    const entry = (await f.history()).entries[0];
    assert.equal(entry.lastPlayedAt, past + 55000); assert.equal(entry.watchedSeconds, 55); assert.equal(entry.positionSeconds, 55);
    for (const value of [-1, Infinity, NaN, 'invalid-iso', f.time() + 300001]) {
        await assert.rejects(f.report(first.historyEpoch, [frame('v2', { eventId: 'bad-time', occurredAt: value })]), {
            code: 'INVALID_EVENT_TIME', invalidEventId: 'bad-time'
        });
    }
    const cleared = await f.service.clearWatchHistory({}, f.viewer);
    await assert.rejects(f.report(first.historyEpoch, [frame('v1', { occurredAt: past })]), {
        code: 'HISTORY_EPOCH_STALE', historyEpoch: cleared.historyEpoch
    });
    assert.equal((await f.history()).entries.length, 0);
});

test('out-of-order progress before firstFrame is invisible until the actual frame arrives', async () => {
    const f = await fixture(), first = await f.feed(), start = f.time(); f.advance(60000);
    await f.report(first.historyEpoch, [frame('v0', { type: 'progress', eventId: 'early-progress', occurredAt: start + 50000,
        positionSeconds: 50, watchedSeconds: 50 })]);
    assert.equal((await f.history()).entries.length, 0);
    await f.report(first.historyEpoch, [frame('v0', { occurredAt: start })]);
    const entry = (await f.history()).entries[0];
    assert.equal(entry.positionSeconds, 50); assert.equal(entry.watchedSeconds, 50);
});

test('2x completion uses unique covered media seconds while wall-clock watch time and seek/loop limits stay separate', async () => {
    const f = await fixture(), first = await f.feed(), start = f.time();
    await f.report(first.historyEpoch, [frame('v0', { occurredAt: start, coveredSeconds: 0 })]);
    f.advance(30000);
    await f.report(first.historyEpoch, [frame('v0', { eventId: 'fast-ended', type: 'ended', occurredAt: f.time(),
        positionSeconds: 60, watchedSeconds: 30, coveredSeconds: 60 })]);
    const entry = (await f.history()).entries[0];
    assert.equal(entry.completed, true); assert.equal(entry.watchedSeconds, 30);
    await f.report(first.historyEpoch, [frame('v1', { occurredAt: f.time() })]);
    f.advance(1000);
    await f.report(first.historyEpoch, [frame('v1', { eventId: 'seek-ended', type: 'ended', occurredAt: f.time(),
        positionSeconds: 60, watchedSeconds: 1, coveredSeconds: 60 })]);
    const sought = (await f.history()).entries.find(row => row.video.videoId === 'v1');
    assert.equal(sought.completed, false);
    const playback = (await f.rows(COLLECTIONS.PLAYBACK)).find(row => row.videoId === 'v1');
    assert.equal(playback.coveredSeconds, 4);
});

test('cloud watched and notInterested filter future pages and fresh sessions while replay preserves delivered queue', async () => {
    const f = await fixture(40), first = await f.feed();
    const next = await f.feed({ sessionId: first.sessionId, cursor: first.nextCursor });
    const watched = next.videos[0], disliked = next.videos[1];
    await f.report(first.historyEpoch, [frame(watched.videoId), frame(disliked.videoId, { type: 'notInterested' })]);
    const replay = await f.feed({ sessionId: first.sessionId, cursor: first.nextCursor });
    assert.deepEqual(replay.videos.map(row => row.videoId), next.videos.map(row => row.videoId));
    let page = await f.feed({ requestId: 'after-events' }), ids = [];
    for (;;) {
        ids.push(...page.videos.map(row => row.videoId)); if (!page.hasMore) break;
        page = await f.feed({ sessionId: page.sessionId, cursor: page.nextCursor });
    }
    assert.equal(ids.length, 38); assert.ok(!ids.includes(watched.videoId)); assert.ok(!ids.includes(disliked.videoId));
});

test('history clear changes UUID epoch atomically; delayed old reports and feed cursors cannot resurrect data', async () => {
    const f = await fixture(), first = await f.feed();
    await f.report(first.historyEpoch, [frame('v0')]);
    const cleared = await f.service.clearWatchHistory({}, f.viewer);
    assert.notEqual(cleared.historyEpoch, first.historyEpoch);
    assert.equal((await f.history()).entries.length, 0);
    await assert.rejects(f.report(first.historyEpoch, [frame('v1')]), { code: 'HISTORY_EPOCH_STALE', historyEpoch: cleared.historyEpoch });
    await assert.rejects(f.feed({ sessionId: first.sessionId, cursor: first.nextCursor }), { code: 'HISTORY_EPOCH_STALE' });
    assert.equal((await f.history()).entries.length, 0);
    const fresh = await f.feed(); assert.equal(fresh.historyEpoch, cleared.historyEpoch);
    await f.report(fresh.historyEpoch, [frame('v0')]); assert.equal((await f.history()).entries.length, 1);
});

test('all successful viewer responses expose a nullable unchanged history clear boundary', async () => {
    const f = await fixture(), first = await f.feed();
    assert.equal(first.historyClearedAt, null);
    assert.equal((await f.history()).historyClearedAt, null);
    assert.equal((await f.report(first.historyEpoch, [])).historyClearedAt, null);
    f.advance(10000);
    const cleared = await f.service.clearWatchHistory({}, f.viewer);
    assert.equal(cleared.historyClearedAt, f.time());
    const fresh = await f.feed();
    assert.equal(fresh.historyClearedAt, cleared.historyClearedAt);
    const replay = await f.feed({ sessionId: fresh.sessionId });
    assert.equal(replay.historyClearedAt, cleared.historyClearedAt);
    assert.equal((await f.history()).historyClearedAt, cleared.historyClearedAt);
    assert.equal((await f.report(cleared.historyEpoch, [frame('v0')])).historyClearedAt, cleared.historyClearedAt);
    f.advance(5000);
    assert.equal((await f.report(cleared.historyEpoch, [])).historyClearedAt, cleared.historyClearedAt);
});

test('first unknown-epoch offline playback rebound to a post-clear epoch is durably ignored while new viewing and preferences still work', async () => {
    const f = await fixture(), first = await f.feed({ sessionToken: 'valid-a' }), beforeClear = f.time();
    // A second device clears the account while this client's old offline events still have no known epoch.
    f.advance(10000);
    const cleared = await f.service.clearWatchHistory({}, { sessionToken: 'valid-a' });
    f.advance(1000); const afterClear = f.time(); f.advance(5000);
    const old = [frame('v0', { occurredAt: beforeClear }),
        frame('v0', { eventId: 'old-progress-unknown-epoch', type: 'progress', occurredAt: beforeClear + 5000, watchedSeconds: 5, positionSeconds: 5 }),
        frame('v0', { eventId: 'old-ended-unknown-epoch', type: 'ended', occurredAt: beforeClear + 9000, watchedSeconds: 9, positionSeconds: 60 })];
    const events = [...old,
        frame('v2', { type: 'notInterested', occurredAt: beforeClear }),
        frame('v1', { occurredAt: afterClear }),
        frame('v1', { eventId: 'new-progress-after-clear', type: 'progress', occurredAt: afterClear + 5000, watchedSeconds: 5, positionSeconds: 5 })];
    const result = await f.report(cleared.historyEpoch, events, { sessionToken: 'valid-a' });
    assert.equal(result.success, true); assert.equal(result.ignored, 3); assert.equal(result.accepted, 3);
    const history = await f.history({ sessionToken: 'valid-a' });
    assert.deepEqual(history.entries.map(row => row.video.videoId), ['v1']);
    assert.equal(history.entries[0].watchedSeconds, 5); assert.equal(history.entries[0].lastPlayedAt, afterClear + 5000);
    assert.equal((await f.db.collection('plaza_videos').doc('video-00000').get()).data[0].stats.views, 0);
    assert.equal((await f.rows(COLLECTIONS.PLAYBACK)).some(row => row.videoId === 'v0'), false);
    assert.equal((await f.rows(COLLECTIONS.FEEDBACK)).find(row => row.videoId === 'v2').notInterested, true);
    assert.equal((await f.report(cleared.historyEpoch, old, { sessionToken: 'valid-a' })).duplicates, 3);
    assert.equal((await f.rows(COLLECTIONS.EVENTS)).filter(row => row.ignored).length, 3);
    assert.notEqual(first.historyEpoch, cleared.historyEpoch);
});

test('viewer identity ignores bare userId, validates tokens, maps sessionToken and isolates account sessions', async () => {
    const f = await fixture(), guest = await f.feed({ userId: 'account-a' });
    await f.report(guest.historyEpoch, [frame('v0')], { userId: 'account-a' });
    const user = await f.feed({ sessionToken: 'valid-a', userId: 'account-b' });
    assert.notEqual(user.historyEpoch, guest.historyEpoch);
    assert.equal((await f.history({ sessionToken: 'valid-a' })).entries.length, 0);
    await assert.rejects(f.feed({ sessionToken: 'expired' }), { code: 'SESSION_REQUIRED' });
    await assert.rejects(f.service.getRecommendedFeed({ headers: { Authorization: 'Bearer bad' } }, { ...f.viewer }), { code: 'SESSION_REQUIRED' });
    await assert.rejects(f.feed({ guestId: 'predictable' }), { code: 'VIEWER_ID_REQUIRED' });
    await assert.rejects(f.feed({ sessionToken: 'valid-b', sessionId: user.sessionId }), { code: 'SESSION_UNAVAILABLE' });
    assert.ok(f.db.queries.filter(row => ['plaza_likes', 'plaza_favorites'].includes(row.name)).every(row => row.filter.videoId?.op === 'in'));
});

test('clear cleanup is durable through deletion failures and never purges the new/current epoch', async () => {
    const f = await fixture(), first = await f.feed();
    await f.report(first.historyEpoch, [frame('v0')]);
    await f.report(first.historyEpoch, [frame('v2', { type: 'notInterested' })]);
    f.db.failWriteCollection = COLLECTIONS.HISTORY;
    const cleared = await f.service.clearWatchHistory({}, f.viewer);
    assert.equal(cleared.success, true);
    assert.equal((await f.rows(COLLECTIONS.PURGES))[0].status, 'pending');
    f.db.failWriteCollection = null;
    await f.report(cleared.historyEpoch, [frame('v1')]);
    const cleanup = await f.service.processHistoryPurges();
    assert.equal(cleanup.completed, 1);
    assert.deepEqual((await f.rows(COLLECTIONS.HISTORY)).map(row => row.videoId), ['v1']);
    assert.ok((await f.rows(COLLECTIONS.EVENTS)).every(row => row.historyEpoch === cleared.historyEpoch));
    assert.ok((await f.rows(COLLECTIONS.PLAYBACK)).every(row => row.historyEpoch === cleared.historyEpoch));
    assert.equal((await f.rows(COLLECTIONS.FEEDBACK)).length, 1);
    const state = (await f.rows(COLLECTIONS.STATE))[0];
    await f.db.collection(COLLECTIONS.PURGES).doc('invalid-current-epoch-job').set({ ownerKey: state.ownerKey, historyEpoch: cleared.historyEpoch, status: 'pending' });
    await f.service.processHistoryPurges();
    assert.deepEqual((await f.rows(COLLECTIONS.HISTORY)).map(row => row.videoId), ['v1']);
    assert.equal((await f.db.collection(COLLECTIONS.PURGES).doc('invalid-current-epoch-job').get()).data[0].status, 'blocked');
});

test('expiry cleanup has an explicit temporary-data whitelist, inclusive Date boundary and durable data protection', async () => {
    const f = await fixture(0), cutoff = f.time();
    const temporary = [COLLECTIONS.EVENTS, COLLECTIONS.PLAYBACK, COLLECTIONS.SESSIONS,
        COLLECTIONS.BUILD_CHUNKS, COLLECTIONS.SNAPSHOTS, COLLECTIONS.PAGES, COLLECTIONS.PURGES];
    for (const name of temporary) {
        for (const [id, expiry] of [['before', new Date(cutoff - 1)], ['boundary', new Date(cutoff)],
            ['future', new Date(cutoff + 1)], ['missing', undefined], ['null', null], ['number', 0], ['invalid', new Date(NaN)]]) {
            await f.db.collection(name).doc(id).set({ ...(expiry === undefined ? {} : { expiresAt: expiry }),
                ...(name === COLLECTIONS.PURGES ? { status: 'complete' } : {}), privatePayload: 'never return document contents' });
        }
    }
    for (const status of ['pending', 'blocked']) await f.db.collection(COLLECTIONS.PURGES).doc(status).set({
        status, expiresAt: new Date(cutoff - 1) });
    const durable = [COLLECTIONS.HISTORY, COLLECTIONS.FEEDBACK, COLLECTIONS.STATE, 'plaza_videos', 'plaza_quality_candidates'];
    for (const name of durable) await f.db.collection(name).doc('long-lived').set({ expiresAt: new Date(0) });
    const cleaned = await f.service.processExpiredData();
    assert.equal(cleaned.success, true); assert.equal(cleaned.deleted, temporary.length * 2);
    assert.equal(cleaned.collections.length, temporary.length);
    assert.ok(!JSON.stringify(cleaned).includes('privatePayload'));
    assert.ok(!JSON.stringify(cleaned).includes('never return document contents'));
    for (const name of temporary) {
        const expected = ['future', 'missing', 'null', 'number', 'invalid', ...(name === COLLECTIONS.PURGES ? ['pending', 'blocked'] : [])];
        assert.deepEqual(new Set((await f.rows(name)).map(row => row._id)), new Set(expected));
    }
    for (const name of durable) assert.equal((await f.rows(name)).length, 1);
    f.advance(1);
    assert.equal((await f.service.processExpiredData()).deleted, temporary.length);
    const queries = f.db.queries.filter(row => temporary.includes(row.name) && row.filter.expiresAt);
    assert.ok(queries.every(row => row.filter.expiresAt.op === 'lte' && row.filter.expiresAt.value instanceof Date));
    assert.ok(queries.filter(row => row.name === COLLECTIONS.PURGES).every(row => row.filter.status === 'complete'));
});

test('expiry cleanup is batch bounded, isolates collection/document failures and makes retry progress', async () => {
    const f = await fixture(0), expiry = new Date(f.time() - 1);
    for (let i = 0; i < 31; i++) await f.db.collection(COLLECTIONS.EVENTS).doc(`event-${String(i).padStart(2, '0')}`).set({ expiresAt: expiry });
    await f.db.collection(COLLECTIONS.PLAYBACK).doc('session').set({ expiresAt: expiry });
    await f.db.collection(COLLECTIONS.PAGES).doc('page').set({ expiresAt: expiry });
    const priorQueries = f.db.queries.length;
    const noBudget = await f.service.processExpiredData(0);
    assert.equal(noBudget.scanned, 0); assert.equal(noBudget.deleted, 0); assert.equal(noBudget.hasMorePossible, true);
    assert.ok(noBudget.collections.every(row => row.budgetExhausted));
    assert.equal(f.db.queries.length, priorQueries, 'an exhausted budget must not start database work');
    f.db.failReadCollection = COLLECTIONS.PLAYBACK;
    f.db.failRemoveDocument = { collection: COLLECTIONS.EVENTS, id: 'event-00' };
    const first = await f.service.processExpiredData();
    assert.equal(first.success, false); assert.equal(first.failed, 2); assert.equal(first.hasMorePossible, true);
    const eventPass = first.collections.find(row => row.collection === COLLECTIONS.EVENTS);
    assert.equal(eventPass.scanned, 25); assert.equal(eventPass.deleted, 24); assert.equal(eventPass.failed, 1);
    assert.equal(eventPass.batchLimitReached, true);
    assert.equal((await f.rows(COLLECTIONS.EVENTS)).length, 7);
    assert.equal((await f.rows(COLLECTIONS.PAGES)).length, 0, 'a broken collection must not starve independent collections');
    f.db.failReadCollection = null; f.db.failRemoveDocument = null;
    const retried = await f.service.processExpiredData();
    assert.equal(retried.success, true); assert.equal(retried.deleted, 8); assert.equal(retried.hasMorePossible, false);
    assert.equal((await f.rows(COLLECTIONS.EVENTS)).length, 0); assert.equal((await f.rows(COLLECTIONS.PLAYBACK)).length, 0);
    assert.equal((await f.service.processExpiredData()).deleted, 0);
});

test('expiry cleanup transaction rechecks concurrent renewal, changed job status and overlapping passes', async () => {
    const f = await fixture(0), expiry = new Date(f.time() - 1);
    await f.db.collection(COLLECTIONS.PLAYBACK).doc('renewed').set({ expiresAt: expiry });
    await f.db.collection(COLLECTIONS.PURGES).doc('reopened').set({ status: 'complete', expiresAt: expiry });
    const original = f.db.runTransaction.bind(f.db); let renewal;
    f.db.runTransaction = callback => {
        // Indexed candidate queries already captured the old rows; renew before the
        // first transactional read, as a concurrent progress/report/job retry can do.
        renewal ||= Promise.all([
            f.db.collection(COLLECTIONS.PLAYBACK).doc('renewed').update({ expiresAt: new Date(f.time() + 1000) }),
            f.db.collection(COLLECTIONS.PURGES).doc('reopened').update({ status: 'pending' })
        ]);
        return renewal.then(() => original(callback));
    };
    const renewed = await f.service.processExpiredData();
    assert.equal(renewed.deleted, 0);
    assert.equal(renewed.collections.reduce((sum, row) => sum + row.retained, 0), 2);
    assert.equal((await f.rows(COLLECTIONS.PLAYBACK)).length, 1);
    assert.equal((await f.rows(COLLECTIONS.PURGES))[0].status, 'pending');
    f.db.runTransaction = original;
    await f.db.collection(COLLECTIONS.EVENTS).doc('overlap').set({ expiresAt: expiry });
    const overlap = await Promise.all([f.service.processExpiredData(), f.service.processExpiredData()]);
    assert.equal(overlap.reduce((sum, row) => sum + row.deleted, 0), 1, 'overlapping Timers delete each row once');
    assert.ok(overlap.every(row => row.success));
});

test('maintenance starts expiry cleanup even when the old-epoch job query fails', async () => {
    const f = await fixture(0);
    await f.db.collection(COLLECTIONS.SESSIONS).doc('expired').set({ expiresAt: new Date(f.time()) });
    f.db.failReadCollection = COLLECTIONS.PURGES;
    const cleaned = await f.service.processMaintenance();
    assert.equal(cleaned.success, false); assert.equal(cleaned.historyPurgeFailed, true);
    assert.equal(cleaned.expirationCleanup.deleted, 1);
    assert.equal((await f.rows(COLLECTIONS.SESSIONS)).length, 0);
});

test('maintenance exposes individual purge failures and observed pending work until retry succeeds', async () => {
    const f = await fixture(0), ownerKey = 'maintenance-owner';
    await f.db.collection(COLLECTIONS.STATE).doc(ownerKey).set({ historyEpoch: 'current' });
    await f.db.collection(COLLECTIONS.PURGES).doc('job').set({ ownerKey, historyEpoch: 'old', status: 'pending' });
    await f.db.collection(COLLECTIONS.HISTORY).doc('old-history').set({ ownerKey, historyEpoch: 'old' });
    f.db.failRemoveDocument = { collection: COLLECTIONS.HISTORY, id: 'old-history' };
    const failed = await f.service.processMaintenance();
    assert.equal(failed.success, false); assert.equal(failed.historyPurgeFailed, true);
    assert.equal(failed.failed, 1); assert.equal(failed.pending, 1); assert.equal(failed.blocked, 0);
    assert.equal(failed.completed, 0); assert.equal(failed.hasMorePossible, true);
    assert.equal(failed.expirationCleanup.hasMorePossible, false, 'purge failure is observable independently of expiry backlog');
    assert.equal((await f.rows(COLLECTIONS.PURGES))[0].status, 'pending');
    assert.equal((await f.rows(COLLECTIONS.HISTORY)).length, 1);
    f.db.failRemoveDocument.returnCode = true;
    const resolvedFailure = await f.service.processMaintenance();
    assert.equal(resolvedFailure.success, false); assert.equal(resolvedFailure.historyPurgeFailed, true);
    assert.equal(resolvedFailure.failed, 1); assert.equal(resolvedFailure.pending, 1); assert.equal(resolvedFailure.completed, 0);
    assert.equal((await f.rows(COLLECTIONS.PURGES))[0].status, 'pending', 'a resolved SDK error code cannot mark the job complete');
    assert.equal((await f.rows(COLLECTIONS.HISTORY)).length, 1);
    f.db.failRemoveDocument = null;
    const retried = await f.service.processMaintenance();
    assert.equal(retried.success, true); assert.equal(retried.historyPurgeFailed, false);
    assert.equal(retried.failed, 0); assert.equal(retried.pending, 0); assert.equal(retried.completed, 1);
    assert.equal(retried.hasMorePossible, false);
});

test('purge budget and full deletion batches retain observable pending work for following Timer passes', async () => {
    const f = await fixture(0), ownerKey = 'bounded-maintenance';
    await f.db.collection(COLLECTIONS.STATE).doc(ownerKey).set({ historyEpoch: 'current' });
    await f.db.collection(COLLECTIONS.PURGES).doc('job').set({ ownerKey, historyEpoch: 'old', status: 'pending' });
    for (let i = 0; i < 26; i++) await f.db.collection(COLLECTIONS.HISTORY).doc(`history-${i}`).set({ ownerKey, historyEpoch: 'old' });
    const noBudget = await f.service.processHistoryPurges(undefined, { deadline: 0 });
    assert.equal(noBudget.processed, 0); assert.equal(noBudget.pending, 1); assert.equal(noBudget.hasMorePossible, true);
    assert.equal((await f.rows(COLLECTIONS.HISTORY)).length, 26);
    const full = await f.service.processMaintenance();
    assert.equal(full.success, true); assert.equal(full.pending, 1); assert.equal(full.completed, 0);
    assert.equal(full.hasMorePossible, true); assert.equal((await f.rows(COLLECTIONS.HISTORY)).length, 1);
    assert.equal((await f.rows(COLLECTIONS.PURGES))[0].status, 'pending');
    const tail = await f.service.processMaintenance();
    assert.equal(tail.pending, 0); assert.equal(tail.completed, 1); assert.equal(tail.hasMorePossible, false);
});

test('real contact policy checks HMAC token plus live auth session and rejects forged user identity', async () => {
    const f = await fixture(3), oldSecret = process.env.AUTH_TOKEN_SECRET;
    process.env.AUTH_TOKEN_SECRET = 'feed-test-secret';
    try {
        await f.db.collection('users').doc('real-user').set({ status: 'active' });
        await f.db.collection('auth_sessions').doc('session').set({ userId: 'real-user', expiresAt: new Date(Date.now() + 60000) });
        const body = Buffer.from(JSON.stringify({ ver: 2, sub: 'real-user', sid: 'session', exp: Date.now() / 1000 + 60 })).toString('base64url');
        const token = `${body}.${crypto.createHmac('sha256', process.env.AUTH_TOKEN_SECRET).update(body).digest('base64url')}`;
        const service = createRecommendationService(f.db, createContactPolicy(f.db));
        const feed = await service.getRecommendedFeed({}, { sessionToken: token, userId: 'forged-user' });
        assert.equal(feed.success, true);
        await f.db.collection('auth_sessions').doc('session').update({ revoked: true });
        await assert.rejects(service.getRecommendedFeed({}, { sessionToken: token, ...f.viewer }), { code: 'SESSION_REQUIRED' });
    } finally { if (oldSecret === undefined) delete process.env.AUTH_TOKEN_SECRET; else process.env.AUTH_TOKEN_SECRET = oldSecret; }
});

test('read/write failures never return false exhaustion and retries preserve the same next page', async () => {
    const f = await fixture(), first = await f.feed();
    f.db.failReadCollection = COLLECTIONS.SNAPSHOTS;
    await assert.rejects(f.feed({ sessionId: first.sessionId, cursor: first.nextCursor }), /read unavailable/);
    assert.equal((await f.rows(COLLECTIONS.PAGES)).length, 1);
    f.db.failReadCollection = null; f.db.failWriteCollection = COLLECTIONS.PAGES;
    await assert.rejects(f.feed({ sessionId: first.sessionId, cursor: first.nextCursor }), /write failed/);
    f.db.failWriteCollection = null;
    const next = await f.feed({ sessionId: first.sessionId, cursor: first.nextCursor });
    assert.equal(next.videos.length, 12); assert.equal(next.hasMore, true);
    f.db.failReadCollection = COLLECTIONS.HISTORY;
    await assert.rejects(f.feed(), /read unavailable/);
});

test('large/slow library builds checkpoint and resume instead of restarting or declaring exhausted', async () => {
    let tick = Date.UTC(2026, 10, 20);
    const f = await fixture(237, { now: () => tick++, maxScanMillis: 1 });
    let sessionId, result, resumes = 0;
    for (let attempt = 0; attempt < 10; attempt++) {
        try { result = await f.feed({ requestId: 'slow-scan', ...(sessionId ? { sessionId } : {}) }); break; }
        catch (error) {
            assert.equal(error.code, 'FEED_PREPARING'); assert.equal(error.retryable, true);
            if (sessionId) assert.equal(error.sessionId, sessionId);
            sessionId = error.sessionId; resumes++;
        }
    }
    assert.ok(resumes >= 2); assert.equal(result.videos.length, 12); assert.equal(result.hasMore, true);
    const scans = f.db.queries.filter(row => row.name === 'plaza_videos' && row.filter.isAuthorized === true);
    assert.equal(scans.length, 5); assert.ok(scans.slice(1).every(row => row.filter._id?.op === 'gt'));
});

test('history keyword, visibility and cursor paginate real seen content and reject cross-filter cursors', async () => {
    const f = await fixture(), first = await f.feed();
    for (let i = 0; i < 7; i++) { await f.report(first.historyEpoch, [frame(`v${i}`)]); f.advance(1000); }
    await f.db.collection('plaza_videos').doc('video-00005').update({ qualityStatus: 'hidden' });
    const page = await f.history({ limit: 2 }); assert.equal(page.hasMore, true);
    const next = await f.history({ limit: 2, cursor: page.nextCursor });
    assert.equal(new Set([...page.entries, ...next.entries].map(row => row.video.videoId)).size, 4);
    const filtered = await f.history({ keyword: '教学 1' });
    assert.deepEqual(filtered.entries.map(row => row.video.videoId), ['v1']);
    await assert.rejects(f.history({ cursor: page.nextCursor, keyword: 'different' }), { code: 'INVALID_CURSOR' });
    assert.ok(!page.entries.some(row => row.video.videoId === 'v5'));
});

function loadMain(db) {
    const filename = `${__dirname}/index.js`, realRequire = createRequire(filename), module = { exports: {} };
    const localRequire = name => name === '@cloudbase/node-sdk' ? { init: () => ({ database: () => db }) }
        : name === 'nodemailer' ? { createTransport: () => ({}) } : realRequire(name);
    vm.runInNewContext(fs.readFileSync(filename, 'utf8'), { require: localRequire, module, exports: module.exports,
        process: { env: { PLAZA_ADMIN_KEY: 'test-admin' } }, console: { log() {}, error() {} }, Buffer, Date, URL, URLSearchParams }, { filename });
    return module.exports.main;
}

test('main rejects legacy creation while seeded quality metadata remains visible and action/epoch errors stay compatible', async () => {
    const db = testDB(), main = loadMain(db);
    const request = { action: 'addVideo', adminKey: 'test-admin', videoId: 'imported', title: '高尔夫右曲练习',
        vodURL: 'https://media.example/imported', sourceType: 'discovered', sourceAwemeId: '123456789',
        sourcePublishTime: '2024-01-02T00:00:00Z', qualityStatus: 'premium', qualityReview: { qualityScore: 88, source: 'ai' },
        contentMetadata: { topicIds: ['swing'], problemIds: ['slice'], formats: ['drill'], skillLevels: ['beginner'] } };
    const blocked=await main(request);assert.equal(blocked.code,'WORKBENCH_MEDIA_REQUIRED');
    assert.equal((await db.collection('plaza_videos').where({}).get()).data.length,0);
    const video={...request,...require('./contentMetadata').normalizeContentMetadata(request),isAuthorized:true,publishTime:new Date()};
    delete video.adminKey;delete video.action;await db.collection('plaza_videos').doc('imported').set(video);
    const added={success:true,video};
    assert.equal(added.success, true); assert.equal(added.video.qualityReview.qualityScore, 88);
    assert.equal(added.video.contentId, 'douyin:123456789'); assert.equal(added.video.sourcePublishTime, '2024-01-02T00:00:00.000Z');
    assert.deepEqual(Array.from(added.video.contentMetadata.problemIds), ['slice']);
    await db.collection('plaza_videos').doc('hidden').set({ videoId: 'hidden', title: 'hidden', vodURL: 'x', isAuthorized: true, qualityStatus: 'hidden', publishTime: new Date() });
    const list = await main({ action: 'getPlazaVideos', sortBy: 'latest' });
    assert.deepEqual(Array.from(list.videos, row => row.videoId), ['imported']);
    assert.equal((await main({ action: 'getVideoDetail', videoId: 'hidden' })).code, 'VIDEO_UNAVAILABLE');
    const feed = await main({ action: 'getRecommendedFeed', guestId: 'guest-main-000000001' });
    assert.equal(feed.success, true); assert.equal(feed.videos.length, 1);
    const cleared = await main({ action: 'clearWatchHistory', guestId: 'guest-main-000000001' });
    const stale = await main({ action: 'reportPlaybackEvents', guestId: 'guest-main-000000001', historyEpoch: feed.historyEpoch, events: [frame('imported')] });
    assert.equal(stale.code, 'HISTORY_EPOCH_STALE'); assert.equal(stale.historyEpoch, cleared.historyEpoch);
    const invalid = await main({ action: 'reportPlaybackEvents', guestId: 'guest-main-000000001', historyEpoch: cleared.historyEpoch,
        events: [frame('imported', { eventId: 'bad-main-time', occurredAt: -1 })] });
    assert.equal(invalid.code, 'INVALID_EVENT_TIME'); assert.equal(invalid.invalidEventId, 'bad-main-time');
    const missingViewer = await main({ httpMethod: 'POST', body: JSON.stringify({ action: 'getRecommendedFeed' }) });
    assert.equal(missingViewer.code, 'VIEWER_ID_REQUIRED');
    const expiredToken = await main({ httpMethod: 'POST', body: JSON.stringify({ action: 'getRecommendedFeed',
        guestId: 'guest-main-000000001', sessionToken: 'invalid-token' }) });
    assert.equal(expiredToken.code, 'SESSION_REQUIRED');
    for (const error of [missingViewer, expiredToken, stale, invalid]) {
        // Event functions return business JSON. A reserved statusCode without body
        // makes the real HTTP gateway consume the error as an incomplete envelope.
        assert.equal(error.success, false); assert.equal(typeof error.error, 'string');
        for (const reserved of ['statusCode', 'body', 'isBase64Encoded']) {
            assert.equal(Object.prototype.hasOwnProperty.call(error, reserved), false, 'business error must not resemble an HTTP envelope');
        }
        const gatewayJSON = JSON.parse(JSON.stringify(error));
        assert.equal(gatewayJSON.code, error.code);
        assert.equal(gatewayJSON.historyEpoch, error.historyEpoch);
        assert.equal(gatewayJSON.invalidEventId, error.invalidEventId);
    }
    assert.equal((await main({ action: 'incrementViewCount', videoId: 'imported' })).counted, false);
});

async function curatedMainFixture() {
    const db = testDB(), originalCollection = db.collection.bind(db);
    // Implement query.update in this isolated test adapter, so the real main updateVideo
    // path writes to the same in-memory documents as addVideo and the public read paths.
    db.collection = name => {
        const collection = originalCollection(name), originalWhere = collection.where;
        collection.where = filter => {
            const query = originalWhere(filter);
            query.update = async fields => {
                const rows = (await query.get()).data;
                for (const row of rows) await collection.doc(row._id).update(fields);
                return { updated: rows.length };
            };
            return query;
        };
        return collection;
    };
    await db.collection('plaza_coaches').doc('coach-doc').set({ id: 'coach-1', name: '测试教练', tier: 'curated' });
    await db.collection('plaza_categories').doc('category-doc').set({ id: 'slice', name: '右曲球', parentId: 'common_issues' });
    const main = loadMain(db);
    const seed = async extra => {const input={videoId: 'curated-video',
        title: '高尔夫右曲纠正练习', description: '包含完整示范与说明', sourceType: 'curated',
        coachId: 'coach-1', categoryId: 'slice', vodURL: 'https://media.example/curated.mp4', vodFileId: 'vod-original',
        sourceAwemeId: '987654321', sourcePlatform: 'douyin', sourceVideoId: '987654321',
        sourceURL: 'https://www.douyin.com/video/987654321', sourcePublishTime: '2020-01-02T03:04:05Z',
        qualityStatus: 'premium', qualityReview: { qualityScore: 91, source: 'llm', confidence: 0.8 },
        contentMetadata: { topicIds: ['swing'], problemIds: ['slice'], formats: ['drill'], skillLevels: [], reviewStatus: 'unreviewed' },
        rightsStatus: 'unknown', ...extra };
        const video={...input,...require('./contentMetadata').normalizeContentMetadata(input),parentCategoryId:'common_issues',publishTime:new Date(),isAuthorized:true};
        await db.collection('plaza_videos').doc('curated-video').set(video);return {success:true,video};
    };
    const stored = async () => (await db.collection('plaza_videos').where({ videoId: 'curated-video' }).get()).data[0];
    const update = extra => main({ action: 'updateVideo', adminKey: 'test-admin', videoId: 'curated-video', ...extra });
    return { db, main, seed, stored, update };
}

test('main reads seeded curated provenance and screening metadata after legacy creation is disabled', async () => {
    const f = await curatedMainFixture(), before = Date.now();
    assert.equal((await f.seed({ tags: ['练习', '右曲'] })).success, true);
    const stored = await f.stored();
    assert.equal(stored.coachId, 'coach-1'); assert.equal(stored.categoryId, 'slice');
    assert.equal(stored.parentCategoryId, 'common_issues'); assert.equal(stored.sourceType, 'curated');
    assert.equal(stored.contentId, 'douyin:987654321'); assert.equal(stored.sourceAwemeId, '987654321');
    assert.equal(stored.sourcePlatform, 'douyin'); assert.equal(stored.sourceVideoId, '987654321');
    assert.equal(stored.sourceURL, 'https://www.douyin.com/video/987654321');
    assert.equal(stored.sourcePublishTime, '2020-01-02T03:04:05.000Z');
    assert.ok(Date.parse(stored.firstAvailableAt) >= before); assert.ok(Date.parse(stored.firstAvailableAt) <= Date.now());
    assert.equal(stored.description, '包含完整示范与说明'); assert.equal(stored.qualityStatus, 'premium');
    assert.equal(stored.qualityReview.qualityScore, 91); assert.equal(stored.qualityReview.evidence, 'title_description');
    assert.equal(stored.contentMetadata.reviewStatus, 'unreviewed'); assert.equal(stored.rightsStatus, 'unknown');
    assert.deepEqual(Array.from(stored.contentMetadata.problemIds), ['slice']);
    assert.deepEqual(Array.from(stored.tags), ['练习', '右曲']);
    const detail = await f.main({ action: 'getVideoDetail', videoId: stored.videoId });
    assert.equal(detail.success, true); assert.equal(detail.video.contentId, stored.contentId);
});

test('main updateVideo replaces manual quality evidence when AI scoring changes without borrowing content tag review', async () => {
    const f = await curatedMainFixture();
    assert.equal((await f.seed({ qualityReview: { qualityScore: 90, source: 'manual', reviewedBy: 'quality-coach' },
        contentMetadata: { topicIds: ['swing'], problemIds: ['slice'], reviewStatus: 'reviewed', reviewedBy: 'tag-coach' } })).success, true);
    assert.equal((await f.stored()).qualityReview.evidence, 'manual_review');
    assert.equal((await f.update({ qualityReview: { qualityScore: 85, source: 'llm' } })).success, true);
    let stored = await f.stored();
    assert.equal(stored.qualityReview.source, 'llm'); assert.equal(stored.qualityReview.evidence, 'title_description');
    assert.equal(stored.contentMetadata.reviewStatus, 'reviewed'); assert.equal(stored.contentMetadata.reviewedBy, 'tag-coach');
    assert.equal((await f.update({ contentMetadata: { reviewStatus: 'unreviewed', reviewedBy: '' } })).success, true);
    stored = await f.stored();
    assert.equal(stored.contentMetadata.reviewStatus, 'unreviewed');
    assert.equal(stored.contentMetadata.evidence, 'title_description'); assert.equal(stored.qualityReview.evidence, 'title_description');
});

test('main partial metadata updates preserve source identity, original publication time, availability time and untouched labels', async () => {
    const f = await curatedMainFixture(); await f.seed();
    const before = await f.stored();
    assert.equal((await f.update({ qualityReview: { confidence: 0.4 } })).success, true);
    assert.equal((await f.update({ contentMetadata: { topicIds: ['swing', 'fitness'] } })).success, true);
    const stored = await f.stored();
    for (const field of ['contentId', 'sourceAwemeId', 'sourcePlatform', 'sourceVideoId', 'sourceURL', 'sourcePublishTime', 'firstAvailableAt', 'vodFileId']) {
        assert.equal(stored[field], before[field], `partial edit preserves ${field}`);
    }
    assert.equal(stored.qualityReview.qualityScore, 91); assert.equal(stored.qualityReview.source, 'llm');
    assert.equal(stored.qualityReview.confidence, 0.4); assert.equal(stored.qualityStatus, 'premium');
    assert.deepEqual(Array.from(stored.contentMetadata.problemIds), ['slice']);
    assert.deepEqual(Array.from(stored.contentMetadata.formats), ['drill']);
    assert.deepEqual(Array.from(stored.contentMetadata.topicIds), ['swing', 'fitness']);
});

test('main expired/restricted rights hide a previously visible video from detail, lists, fresh feed and replayed feed pages', async () => {
    const f = await curatedMainFixture(); await f.seed();
    const guestId = 'guest-rights-00000001';
    const before = await f.main({ action: 'getRecommendedFeed', guestId, requestId: 'rights-before' });
    assert.equal(before.videos.length, 1);
    for (const rightsStatus of ['expired', 'restricted']) {
        assert.equal((await f.update({ rightsStatus })).success, true);
        const stored = await f.stored(); assert.equal(stored.rightsStatus, rightsStatus);
        assert.equal((await f.main({ action: 'getVideoDetail', videoId: 'curated-video' })).code, 'VIDEO_UNAVAILABLE');
        const list = await f.main({ action: 'getPlazaVideos', sortBy: 'latest' });
        assert.equal(list.success, true); assert.equal(list.videos.length, 0);
        const fresh = await f.main({ action: 'getRecommendedFeed', guestId, requestId: `rights-${rightsStatus}` });
        assert.equal(fresh.success, true); assert.equal(fresh.videos.length, 0); assert.equal(fresh.hasMore, false);
        const replay = await f.main({ action: 'getRecommendedFeed', guestId, sessionId: before.sessionId });
        assert.equal(replay.success, true); assert.equal(replay.videos.length, 0);
    }
});

test('main addQualityCandidate retry uses one durable hidden candidate and never publishes rejected content', async () => {
    const f = await curatedMainFixture();
    const request = { action: 'addQualityCandidate', adminKey: 'test-admin', awemeId: '123456789',
        title: '待运营复核', coachId: 'coach-1', qualityReview: { qualityScore: 15, source: 'heuristic' } };
    const [a, b] = await Promise.all([f.main(request), f.main(request)]);
    assert.equal(a.success, true); assert.equal(b.success, true); assert.equal(a.candidateId, b.candidateId);
    const candidates = (await f.db.collection('plaza_quality_candidates').where({}).get()).data;
    assert.equal(candidates.length, 1); assert.equal(candidates[0]._id, 'douyin_123456789');
    assert.equal(candidates[0].qualityStatus, 'hidden'); assert.equal(candidates[0].status, 'rejected');
    assert.equal(candidates[0].contentId, 'douyin:123456789'); assert.equal(candidates[0].qualityReview.qualityScore, 15);
    assert.equal((await f.db.collection('plaza_videos').where({}).get()).data.length, 0);
    assert.equal((await f.main({ action: 'getRecommendedFeed', guestId: 'guest-candidate-000001' })).videos.length, 0);
});

test('configured purge Timer routes bounded old-epoch and expiry cleanup without bypassing user authentication', async () => {
    const config = JSON.parse(fs.readFileSync(`${__dirname}/../testSupport/trigger-config.fixture.json`, 'utf8'));
    const triggers = config.functions.find(row => row.name === 'videoPlaza').triggers;
    assert.equal(triggers.find(row => row.name === 'retryPlazaMentions').config, '0 * * * * * *');
    const purge = triggers.find(row => row.name === 'purgePlazaWatchHistory');
    assert.equal(purge.type, 'timer'); assert.equal(purge.config, '0 */5 * * * * *');
    assert.equal(purge.config.trim().split(/\s+/).length, 7);
    const db = testDB(), main = loadMain(db), ownerKey = 'timer-owner';
    await db.collection(COLLECTIONS.STATE).doc(ownerKey).set({ ownerKey, historyEpoch: 'current-epoch', revision: 3 });
    for (const name of [COLLECTIONS.HISTORY, COLLECTIONS.PLAYBACK, COLLECTIONS.EVENTS]) {
        await db.collection(name).doc('old').set({ ownerKey, historyEpoch: 'old-epoch', videoId: 'old-video' });
        await db.collection(name).doc('current').set({ ownerKey, historyEpoch: 'current-epoch', videoId: 'current-video' });
    }
    await db.collection(COLLECTIONS.FEEDBACK).doc('preference').set({ ownerKey, contentId: 'plaza:old-video', notInterested: true });
    await db.collection(COLLECTIONS.PURGES).doc('old-job').set({ ownerKey, historyEpoch: 'old-epoch', status: 'pending', attempts: 0 });
    await db.collection(COLLECTIONS.PURGES).doc('current-job').set({ ownerKey, historyEpoch: 'current-epoch', status: 'pending', attempts: 0 });
    const temporary = [COLLECTIONS.EVENTS, COLLECTIONS.PLAYBACK, COLLECTIONS.SESSIONS,
        COLLECTIONS.BUILD_CHUNKS, COLLECTIONS.SNAPSHOTS, COLLECTIONS.PAGES, COLLECTIONS.PURGES];
    for (const name of temporary) await db.collection(name).doc('ordinary-expired').set({ expiresAt: new Date(0),
        ...(name === COLLECTIONS.PURGES ? { status: 'complete' } : {}) });
    const result = await main({ Type: 'Timer', TriggerName: 'purgePlazaWatchHistory',
        action: 'clearWatchHistory', userId: 'forged-user', historyEpoch: 'current-epoch' });
    assert.equal(result.success, true); assert.equal(result.processed, 2); assert.equal(result.completed, 1);
    assert.equal(result.failed, 0); assert.equal(result.pending, 0); assert.equal(result.blocked, 1);
    assert.equal(result.expirationCleanup.deleted, temporary.length);
    for (const name of [COLLECTIONS.HISTORY, COLLECTIONS.PLAYBACK, COLLECTIONS.EVENTS]) {
        assert.deepEqual((await db.collection(name).where({}).get()).data.map(row => row._id), ['current']);
    }
    const state = (await db.collection(COLLECTIONS.STATE).doc(ownerKey).get()).data[0];
    assert.equal(state.historyEpoch, 'current-epoch'); assert.equal(state.revision, 3);
    assert.equal((await db.collection(COLLECTIONS.FEEDBACK).where({}).get()).data.length, 1);
    assert.equal((await db.collection(COLLECTIONS.PURGES).doc('current-job').get()).data[0].status, 'blocked');
    const http = await main({ Type: 'Timer', TriggerName: 'purgePlazaWatchHistory',
        body: JSON.stringify({ action: 'clearWatchHistory', userId: 'forged-user' }) });
    assert.equal(http.success, false); assert.equal(http.code, 'VIEWER_ID_REQUIRED');
    await db.collection(COLLECTIONS.SESSIONS).doc('http-must-not-clean').set({ expiresAt: new Date(0) });
    for (const envelope of [{ body: '' }, { body: null }, { body: undefined }, { httpMethod: 'GET' },
        { headers: {} }, { requestContext: {} }, { path: '/' }, { rawPath: '/' }, { queryStringParameters: {} }]) {
        const forged = await main({ Type: 'Timer', TriggerName: 'purgePlazaWatchHistory', ...envelope });
        assert.equal(forged.success, false);
        assert.equal((await db.collection(COLLECTIONS.SESSIONS).doc('http-must-not-clean').get()).data.length, 1);
    }
    const bodyTimer = await main({ httpMethod: 'POST', body: JSON.stringify({ Type: 'Timer', TriggerName: 'purgePlazaWatchHistory' }) });
    assert.equal(bodyTimer.success, false);
    assert.equal((await db.collection(COLLECTIONS.SESSIONS).doc('http-must-not-clean').get()).data.length, 1);
    assert.equal((await main({ action: 'processHistoryPurges', userId: 'forged-user' })).success, false);
    assert.equal((await main({ action: 'processMaintenance', userId: 'forged-user' })).success, false);
});
