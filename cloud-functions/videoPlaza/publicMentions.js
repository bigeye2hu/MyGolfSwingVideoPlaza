const crypto = require('crypto');
const { normalizedState, hasUnread } = require('./conversationState');
const { isPublicVideo, isVisibleComment } = require('./publicSource');
const first = result => Array.isArray(result && result.data) ? result.data[0] : result && result.data;
const idFor = value => crypto.createHash('sha256').update(value).digest('hex').slice(0, 32);
const fail = (code, message) => Object.assign(new Error(message), { code });
const members = row => row.relationshipType === 'friend'
    ? [row.memberUserIdA, row.memberUserIdB] : [row.coachUserId, row.studentUserId];

function createPublicMentions(db, policy) {
    const command = db.command;

    async function recipients(userId, requestedIds) {
        const ids = [...new Set((Array.isArray(requestedIds) ? requestedIds : [])
            .map(id => String(id || '').trim()).filter(id => id && id !== userId))].slice(0, 5);
        if (!ids.length) return [];
        const clauses = [
            { coachUserId: userId, studentUserId: command.in(ids), status: 'active' },
            { studentUserId: userId, coachUserId: command.in(ids), status: 'active' },
            { memberUserIdA: userId, memberUserIdB: command.in(ids), relationshipType: 'friend', status: 'active' },
            { memberUserIdB: userId, memberUserIdA: command.in(ids), relationshipType: 'friend', status: 'active' }
        ];
        const results = await Promise.all(clauses.map(filter => db.collection('coach_connections').where(filter).get()));
        const rows = results.flatMap(result => result.data || []).sort((a, b) =>
            Number(a.relationshipType === 'friend') - Number(b.relationshipType === 'friend') || String(a._id).localeCompare(String(b._id)));
        const connected = ids.map(id => ({ userId: id,
            connection: rows.find(row => members(row).includes(userId) && members(row).includes(id))
        })).filter(row => row.connection);
        const allowed = await policy.allowedPeers(userId, connected.map(row => row.userId));
        return connected.filter(row => allowed.has(row.userId));
    }

    async function addComment({ userId, userName, userAvatar, videoId, content, mentionUserIds, clientRequestId }) {
        const text = String(content || '').trim();
        if (!text || text.length > 200) throw fail('INVALID_COMMENT', '公开评论需为 1 到 200 字');
        if (!clientRequestId || String(clientRequestId).length > 128) throw fail('REQUEST_ID_REQUIRED', '缺少发送标识，请重试');
        const commentId = idFor(`public-comment:${userId}:${clientRequestId}`)
            .replace(/(.{8})(.{4})(.{4})(.{4})(.{12})/, '$1-$2-$3-$4-$5');
        const requested = [...new Set((Array.isArray(mentionUserIds) ? mentionUserIds : []).map(String))].slice(0, 5);
        const fingerprint = idFor(JSON.stringify([String(videoId), text, requested]));
        const previous = first(await db.collection('plaza_comments').doc(commentId).get());
        if (previous) {
            if (previous.userId !== userId || previous.requestFingerprint !== fingerprint) {
                throw fail('REQUEST_CONFLICT', '这次评论与已有发送记录冲突');
            }
            await deliverComment(commentId);
            return { success: true, comment: previous, idempotent: true };
        }
        const video = first(await db.collection('plaza_videos').where({ videoId: String(videoId) }).limit(1).get());
        if (!isPublicVideo(video)) throw fail('VIDEO_UNAVAILABLE', '该视频已不可用');
        const targets = await recipients(userId, requested);
        const result = await db.runTransaction(async tx => {
            const commentRef = tx.collection('plaza_comments').doc(commentId);
            const existing = first(await commentRef.get());
            if (existing) {
                if (existing.userId !== userId || existing.requestFingerprint !== fingerprint) throw fail('REQUEST_CONFLICT', '评论发送记录冲突');
                return { comment: existing, created: false };
            }
            const currentVideo = first(await tx.collection('plaza_videos').doc(video._id).get());
            if (!isPublicVideo(currentVideo)) throw fail('VIDEO_UNAVAILABLE', '该视频已不可用');
            const validTargets = [];
            for (const target of targets) {
                const current = first(await tx.collection('coach_connections').doc(target.connection._id).get());
                if (current && current.status === 'active' && members(current).includes(userId) && members(current).includes(target.userId)) {
                    validTargets.push({ ...target, connection: current });
                }
            }
            const now = Date.now();
            const comment = { id: commentId, videoId: String(videoId), userId, userName, userAvatar,
                content: text, mentionUserIds: validTargets.map(row => row.userId), createdAt: now,
                status: 'active', requestFingerprint: fingerprint };
            await commentRef.set(comment);
            for (const target of validTargets) {
                const jobId = idFor(`public-mention:${commentId}:${target.connection._id}`);
                await tx.collection('plaza_mention_outbox').doc(jobId).set({
                    commentId, connectionId: target.connection._id, senderUserId: userId,
                    recipientUserId: target.userId, status: 'pending', attempts: 0,
                    nextAttemptAt: new Date(now), createdAt: new Date(now),
                    source: { commentId, videoId: String(videoId), videoDocumentId: video._id,
                        authorUserId: userId, authorName: userName, quotedText: text, commentCreatedAt: now }
                });
            }
            await tx.collection('plaza_videos').doc(video._id).update({ 'stats.comments': command.inc(1) });
            return { comment, created: true };
        });
        // Publishing succeeded. A later delivery failure is pending work, never a
        // reason for the client to create another public comment.
        await deliverComment(commentId);
        return { success: true, comment: result.comment, idempotent: !result.created };
    }

    async function deliverJob(job) {
        try {
            if (first(await db.collection('coach_workspace_direct_messages').doc(job._id).get())) {
                await db.collection('plaza_mention_outbox').doc(job._id).update({ status: 'delivered' });
                return;
            }
            const allowed = await policy.allowedPeers(job.senderUserId, [job.recipientUserId]);
            if (!allowed.has(job.recipientUserId)) {
                await db.collection('plaza_mention_outbox').doc(job._id).update({ status: 'skipped', reason: 'blocked' });
                return;
            }
            await db.runTransaction(async tx => {
                const jobRef = tx.collection('plaza_mention_outbox').doc(job._id);
                const currentJob = first(await jobRef.get());
                if (!currentJob || currentJob.status !== 'pending') return;
                const messageRef = tx.collection('coach_workspace_direct_messages').doc(job._id);
                const existing = first(await messageRef.get());
                if (existing) { await jobRef.update({ status: 'delivered' }); return; }
                const connection = first(await tx.collection('coach_connections').doc(job.connectionId).get());
                const comment = first(await tx.collection('plaza_comments').doc(job.commentId).get());
                const video = first(await tx.collection('plaza_videos').doc(job.source.videoDocumentId).get());
                if (!connection || connection.status !== 'active' || !members(connection).includes(job.senderUserId) ||
                    !members(connection).includes(job.recipientUserId) || !isVisibleComment(comment) ||
                    comment.userId !== job.senderUserId || comment.videoId !== job.source.videoId || !isPublicVideo(video)) {
                    await jobRef.update({ status: 'skipped', reason: 'source_or_connection_unavailable' });
                    return;
                }
                const stateRef = tx.collection('coach_workspace_direct_state').doc(job.connectionId);
                const state = normalizedState(first(await stateRef.get()) || {}, members(connection));
                const indexRefs = members(connection).map(id => tx.collection('coach_workspace_index_state').doc(id));
                const indexStates = [];
                for (const ref of indexRefs) indexStates.push(first(await ref.get()));
                const now = new Date(Math.max(Date.now(), (new Date(state.latestAt || 0).getTime() || 0) + 1));
                const seq = state.latestSeq + 1;
                state.lastIncomingSeqByUser[job.recipientUserId] = seq;
                const next = { ...state, connectionId: job.connectionId, latestSeq: seq,
                    latestMessageId: job._id, latestType: 'public_comment_mention', latestText: job.source.quotedText,
                    latestSenderUserId: job.senderUserId, latestAt: now, updatedAt: now };
                next.unreadForUserIds = members(connection).filter(id => hasUnread(next, id));
                await messageRef.set({ connectionId: job.connectionId, senderUserId: job.senderUserId,
                    recipientUserId: job.recipientUserId, type: 'public_comment_mention', status: 'active',
                    text: job.source.quotedText, source: job.source, seq, createdAt: now });
                // Independently deployed function: commit the notification with
                // the private card, not with the earlier public comment.
                const eventId = `mention:${job._id}`;
                const notificationId = idFor(JSON.stringify([job.recipientUserId, eventId]));
                await tx.collection('notification_outbox').doc(notificationId).set({
                    ownerId: job.recipientUserId, peerId: job.senderUserId, kind: 'mention',
                    role: connection.relationshipType === 'friend' ? ''
                        : connection.coachUserId === job.recipientUserId ? 'coach' : 'student',
                    connectionId: job.connectionId, itemId: '', eventId, createdAt: now.getTime(),
                    status: 'pending', nextAttemptAt: new Date(), attempts: 0
                });
                await stateRef.set(next);
                await tx.collection('coach_connections').doc(job.connectionId).update({ lastActivityAt: now, updatedAt: now });
                for (let i = 0; i < indexRefs.length; i++) {
                    const revision = `mention-${job._id}`;
                    const update = { dashboardRevision: revision, studentUnreadRevision: revision,
                        dashboardUpdatedAt: now, studentUnreadUpdatedAt: now, updatedAt: now };
                    if (indexStates[i]) await indexRefs[i].update(update);
                    else await indexRefs[i].set({ version: 0, ...update });
                }
                await jobRef.update({ status: 'delivered', deliveredAt: now });
            });
        } catch (error) {
            // Error text is not stored: SDK errors can contain request credentials.
            await db.collection('plaza_mention_outbox').doc(job._id).update({
                attempts: command.inc(1), lastFailureAt: new Date(),
                nextAttemptAt: new Date(Date.now() + Math.min(300000, 5000 * 2 ** Math.min(6, job.attempts || 0)))
            }).catch(() => {});
        }
    }

    async function deliverComment(commentId) {
        try {
            const jobs = await db.collection('plaza_mention_outbox').where({ commentId, status: 'pending' }).limit(5).get();
            await Promise.all((jobs.data || []).map(deliverJob));
        } catch (_) { /* committed pending jobs are retried by the timer */ }
    }

    async function retryPending() {
        const jobs = await db.collection('plaza_mention_outbox').where({ status: 'pending', nextAttemptAt: command.lte(new Date()) })
            .orderBy('nextAttemptAt', 'asc').limit(30).get();
        for (let offset = 0; offset < (jobs.data || []).length; offset += 5) {
            await Promise.all(jobs.data.slice(offset, offset + 5).map(deliverJob));
        }
        return { success: true };
    }
    return { addComment, recipients, deliverJob, deliverComment, retryPending };
}

module.exports = { createPublicMentions, idFor };
