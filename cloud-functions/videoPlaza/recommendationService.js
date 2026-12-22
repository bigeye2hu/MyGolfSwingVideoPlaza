const crypto = require('crypto');
const { STRATEGY_VERSION, idFor, canonicalContentId, isEligible, buildQueue, encodeCursor, decodeCursor } = require('./recommendationPolicy');
const { isPublicVideo } = require('./publicSource');

const COLLECTIONS = {
    STATE: 'plaza_viewer_state', HISTORY: 'plaza_watch_history', FEEDBACK: 'plaza_viewer_feedback',
    EVENTS: 'plaza_playback_events', PLAYBACK: 'plaza_playback_sessions',
    SESSIONS: 'plaza_feed_sessions', BUILD_CHUNKS: 'plaza_feed_build_chunks', SNAPSHOTS: 'plaza_feed_snapshots', PAGES: 'plaza_feed_pages',
    PURGES: 'plaza_history_purge_jobs'
};
const first = result => Array.isArray(result?.data) ? result.data[0] : result?.data;
const fail = (code, error, extra = {}) => Object.assign(new Error(error), { code, ...extra });
const bounded = (value, fallback, max) => Math.max(1, Math.min(max, Math.floor(Number(value) || fallback)));
const cleanDocument = row => { if (!row) return row; const { _id, ...fields } = row; return fields; };
const finite = value => Number.isFinite(Number(value)) ? Math.max(0, Number(value)) : 0;
const SESSION_LIFETIME = 24 * 3600 * 1000;
const EVENT_LIFETIME = 30 * 86400 * 1000;
const SNAPSHOT_SIZE = 100;
const EXPIRY_BATCH_SIZE = 25;
const MAINTENANCE_BUDGET_MS = 8000;
// Deliberately exclude durable viewer state/history/preferences and unfinished purge jobs.
const EXPIRING_COLLECTIONS = [COLLECTIONS.EVENTS, COLLECTIONS.PLAYBACK, COLLECTIONS.SESSIONS,
    COLLECTIONS.BUILD_CHUNKS, COLLECTIONS.SNAPSHOTS, COLLECTIONS.PAGES, COLLECTIONS.PURGES];

function createRecommendationService(db, contactPolicy, { now = Date.now, maxScanMillis = 15000 } = {}) {
    const command = db.command;

    async function optional(ref) {
        try { return first(await ref.get()); }
        catch (error) {
            if (['DATABASE_DOCUMENT_NOT_EXIST', 'DOCUMENT_NOT_FOUND'].includes(error.code)) return null;
            throw error;
        }
    }

    async function scan(collection, filter = {}, deadline = now() + maxScanMillis) {
        const result = []; let after = '';
        for (;;) {
            if (now() > deadline) throw fail('RECOMMENDATION_RETRY', '内容加载超时，请重试');
            const response = await db.collection(collection).where({ ...filter, ...(after ? { _id: command.gt(after) } : {}) })
                .orderBy('_id', 'asc').limit(100).get();
            if (!Array.isArray(response?.data)) throw fail('DATABASE_READ_FAILED', '内容读取失败，请重试');
            const rows = response.data;
            result.push(...rows);
            if (rows.length < 100) return result;
            const next = rows.at(-1)?._id;
            if (!next || next === after) throw fail('DATABASE_READ_FAILED', '内容分页读取失败，请重试');
            after = next;
        }
    }

    async function identity(event, params) {
        const headers = event?.headers || {};
        const hasAuthorization = Object.keys(headers).some(key => key.toLowerCase() === 'authorization');
        const token = params.authToken || params.sessionToken;
        const auth = await contactPolicy.authenticate(event, { ...params, authToken: token });
        if (!auth && (token || hasAuthorization)) throw fail('SESSION_REQUIRED', '登录已失效，请重新登录');
        let owner;
        if (auth) owner = `user:${auth.userId}`;
        else {
            if (typeof params.guestId !== 'string' || !/^[A-Za-z0-9_-]{16,128}$/.test(params.guestId)) {
                throw fail('VIEWER_ID_REQUIRED', '缺少本机观看标识');
            }
            owner = `guest:${params.guestId}`;
        }
        const ownerKey = idFor(owner);
        const state = await db.runTransaction(async tx => {
            const ref = tx.collection(COLLECTIONS.STATE).doc(ownerKey);
            const existing = await optional(ref);
            if (existing) return existing;
            const created = { ownerKey, historyEpoch: crypto.randomUUID(), revision: 0, createdAt: now(), updatedAt: now() };
            await ref.set(created); return created;
        });
        return { ownerKey, state, userId: auth?.userId };
    }

    function assertOwner(row, ownerKey) {
        if (!row || row.ownerKey !== ownerKey) throw fail('SESSION_UNAVAILABLE', '推荐会话已失效，请刷新');
        if (new Date(row.expiresAt).getTime() <= now()) throw fail('SESSION_EXPIRED', '推荐会话已过期，请刷新');
    }

    function assertEpoch(state, epoch) {
        if (!epoch || epoch !== state.historyEpoch) throw fail('HISTORY_EPOCH_STALE', '观看记录已更新，请刷新后重试', { historyEpoch: state.historyEpoch });
    }

    async function exclusions(ownerKey, state) {
        const [history, feedback] = await Promise.all([
            scan(COLLECTIONS.HISTORY, { ownerKey, historyEpoch: state.historyEpoch }),
            scan(COLLECTIONS.FEEDBACK, { ownerKey, notInterested: true })
        ]);
        return new Set([...history, ...feedback].map(row => row.contentId));
    }

    async function createSession(ownerKey, params) {
        const requestId = params.requestId;
        if (requestId != null && (typeof requestId !== 'string' || !requestId || requestId.length > 128)) throw fail('INVALID_REQUEST_ID', '请求标识无效');
        const sessionId = params.sessionId || (requestId ? idFor(`feed:${ownerKey}:${requestId}`) : crypto.randomUUID());
        const leaseToken = crypto.randomUUID();
        const pageSize = bounded(params.limit, 12, 24);
        const reserved = await db.runTransaction(async tx => {
            const ref = tx.collection(COLLECTIONS.SESSIONS).doc(sessionId);
            const old = await optional(ref);
            if (old && new Date(old.expiresAt).getTime() <= now()) throw fail('SESSION_EXPIRED', '推荐请求已过期，请重新刷新');
            if (old && new Date(old.expiresAt).getTime() > now()) {
                if (old.ownerKey !== ownerKey || (params.limit != null && old.pageSize !== pageSize)) throw fail('REQUEST_CONFLICT', '推荐请求参数已变化');
                if (old.status === 'ready') return old;
                if (old.status === 'building' && old.buildLeaseUntil > now()) throw fail('FEED_PREPARING', '正在准备推荐，请稍后重试', { sessionId, retryable: true });
                const resumed = { ...cleanDocument(old), status: 'building', leaseToken, buildLeaseUntil: now() + 60000 };
                await ref.set(resumed); return resumed;
            }
            const state = await optional(tx.collection(COLLECTIONS.STATE).doc(ownerKey));
            const created = { ownerKey, sessionId, historyEpoch: state.historyEpoch, pageSize,
                cursorSecret: crypto.randomBytes(32).toString('hex'), status: 'building', buildToken: crypto.randomUUID(), leaseToken,
                buildLeaseUntil: now() + 60000, offset: 0, nextPage: 0,
                scanAfter: '', scanChunkCount: 0, scanComplete: false,
                excludedContentIds: (Array.isArray(params.excludeContentIds) ? params.excludeContentIds : []).slice(0, 5000).map(String),
                createdAt: now(), expiresAt: new Date(now() + SESSION_LIFETIME), strategyVersion: STRATEGY_VERSION };
            await ref.set(created); return created;
        });
        if (reserved.status === 'ready') return reserved;
        try {
            const state = await optional(db.collection(COLLECTIONS.STATE).doc(ownerKey));
            assertEpoch(state, reserved.historyEpoch);
            const deadline = now() + maxScanMillis;
            while (!reserved.scanComplete) {
                const response = await db.collection('plaza_videos').where({ isAuthorized: true,
                    ...(reserved.scanAfter ? { _id: command.gt(reserved.scanAfter) } : {}) }).orderBy('_id', 'asc').limit(50).get();
                if (!Array.isArray(response?.data)) throw fail('DATABASE_READ_FAILED', '内容读取失败，请重试');
                const rows = response.data;
                if (rows.length) {
                    const after = rows.at(-1)._id;
                    if (!after || after === reserved.scanAfter) throw fail('DATABASE_READ_FAILED', '内容分页读取失败');
                    await db.collection(COLLECTIONS.BUILD_CHUNKS).doc(idFor(`${sessionId}:${reserved.buildToken}:${reserved.scanChunkCount}`)).set({
                        ownerKey, sessionId, videos: rows, expiresAt: reserved.expiresAt
                    });
                    reserved.scanChunkCount++; reserved.scanAfter = after;
                }
                reserved.scanComplete = rows.length < 50;
                await db.runTransaction(async tx => {
                    const ref = tx.collection(COLLECTIONS.SESSIONS).doc(sessionId), current = await optional(ref);
                    if (current?.leaseToken !== leaseToken) throw fail('FEED_PREPARING', '推荐会话正在更新', { sessionId, retryable: true });
                    await ref.update({ scanAfter: reserved.scanAfter, scanChunkCount: reserved.scanChunkCount, scanComplete: reserved.scanComplete });
                });
                if (!reserved.scanComplete && now() > deadline) throw fail('FEED_PREPARING', '正在继续整理推荐内容，请重试', { sessionId, retryable: true });
            }
            const videos = [];
            for (let index = 0; index < reserved.scanChunkCount; index++) {
                const chunk = await optional(db.collection(COLLECTIONS.BUILD_CHUNKS).doc(idFor(`${sessionId}:${reserved.buildToken}:${index}`)));
                if (!Array.isArray(chunk?.videos)) throw fail('SNAPSHOT_INCOMPLETE', '推荐候选读取失败，请重试');
                videos.push(...chunk.videos);
            }
            const excluded = await exclusions(ownerKey, state);
            for (const value of reserved.excludedContentIds || []) excluded.add(value);
            const queue = buildQueue(videos, { seed: sessionId, excluded });
            for (let index = 0; index < queue.length; index += SNAPSHOT_SIZE) {
                const refs = queue.slice(index, index + SNAPSHOT_SIZE).map(video => ({ videoDocumentId: video._id,
                    videoId: video.videoId, contentId: canonicalContentId(video) }));
                await db.collection(COLLECTIONS.SNAPSHOTS).doc(idFor(`${sessionId}:${reserved.buildToken}:${index / SNAPSHOT_SIZE}`)).set({
                    ownerKey, sessionId, refs, expiresAt: reserved.expiresAt
                });
            }
            return await db.runTransaction(async tx => {
                const ref = tx.collection(COLLECTIONS.SESSIONS).doc(sessionId);
                const current = await optional(ref);
                if (current?.leaseToken !== leaseToken) throw fail('FEED_PREPARING', '推荐会话正在更新，请重试', { sessionId, retryable: true });
                const next = { ...cleanDocument(current), status: 'ready', candidateCount: queue.length };
                await ref.set(next); return next;
            });
        } catch (error) {
            await db.runTransaction(async tx => {
                const ref = tx.collection(COLLECTIONS.SESSIONS).doc(sessionId), current = await optional(ref);
                if (current?.leaseToken === leaseToken) await ref.update({ status: 'scan_pending', buildLeaseUntil: 0 });
            }).catch(() => {});
            throw error;
        }
    }

    async function currentVideos(refs, userId) {
        const videos = await Promise.all(refs.map(async ref => {
            const video = await optional(db.collection('plaza_videos').doc(ref.videoDocumentId));
            return isEligible(video) ? { ...video, contentId: canonicalContentId(video) } : null;
        }));
        const available = videos.filter(Boolean);
        if (userId && available.length) {
            const ids = [...new Set(available.map(video => video.videoId))];
            const [likes, favorites] = await Promise.all([
                db.collection('plaza_likes').where({ userId, videoId: command.in(ids) }).limit(100).get(),
                db.collection('plaza_favorites').where({ userId, videoId: command.in(ids) }).limit(100).get()
            ]);
            if (!Array.isArray(likes?.data) || !Array.isArray(favorites?.data)) throw fail('DATABASE_READ_FAILED', '互动状态读取失败');
            const liked = new Set(likes.data.map(row => row.videoId)), favorited = new Set(favorites.data.map(row => row.videoId));
            for (const video of available) {
                video.isLikedByMe = liked.has(video.videoId); video.isFavoritedByMe = favorited.has(video.videoId);
            }
        }
        return available;
    }

    function pageResponse(session, page, videos, historyEpoch, historyClearedAt = null) {
        const hasMore = page.nextOffset < session.candidateCount;
        return { success: true, videos, sessionId: session.sessionId,
            nextCursor: hasMore ? encodeCursor({ sessionId: session.sessionId, page: page.page + 1 }, session.cursorSecret) : null,
            hasMore, ...(hasMore ? {} : { endReason: 'unseen_exhausted' }), historyEpoch, historyClearedAt,
            strategyVersion: session.strategyVersion };
    }

    async function getRecommendedFeed(event, params) {
        const { ownerKey, userId } = await identity(event, params);
        let session = params.sessionId ? await optional(db.collection(COLLECTIONS.SESSIONS).doc(String(params.sessionId))) : null;
        if (params.sessionId) assertOwner(session, ownerKey);
        if (!session || session.status !== 'ready') session = await createSession(ownerKey, params);
        assertOwner(session, ownerKey);
        if (session.status !== 'ready') throw fail('FEED_PREPARING', '正在准备推荐，请稍后重试');
        let pageNumber = 0;
        if (params.cursor) {
            let decoded;
            try { decoded = decodeCursor(params.cursor, session.cursorSecret); }
            catch (_) { throw fail('INVALID_CURSOR', '推荐分页标识无效'); }
            if (decoded.sessionId !== session.sessionId || !Number.isSafeInteger(decoded.page) || decoded.page < 0) throw fail('INVALID_CURSOR', '推荐分页标识无效');
            pageNumber = decoded.page;
        }
        const pageId = idFor(`${session.sessionId}:${pageNumber}`);
        for (let attempt = 0; attempt < 5; attempt++) {
            const [state, current, previousPage] = await Promise.all([
                optional(db.collection(COLLECTIONS.STATE).doc(ownerKey)),
                optional(db.collection(COLLECTIONS.SESSIONS).doc(session.sessionId)),
                optional(db.collection(COLLECTIONS.PAGES).doc(pageId))
            ]);
            assertEpoch(state, session.historyEpoch);
            if (previousPage) return pageResponse(session, previousPage, await currentVideos(previousPage.refs, userId), state.historyEpoch, state.historyClearedAt ?? null);
            if (pageNumber !== current.nextPage) throw fail('INVALID_CURSOR', '请按顺序获取下一批推荐');
            const excluded = await exclusions(ownerKey, state);
            for (const value of (Array.isArray(params.excludeContentIds) ? params.excludeContentIds : []).slice(0, 5000)) excluded.add(String(value));
            const refs = []; let offset = current.offset;
            let currentChunk = -1, chunk;
            while (refs.length < session.pageSize && offset < session.candidateCount) {
                const chunkIndex = Math.floor(offset / SNAPSHOT_SIZE);
                if (currentChunk !== chunkIndex) {
                    chunk = await optional(db.collection(COLLECTIONS.SNAPSHOTS).doc(idFor(`${session.sessionId}:${session.buildToken}:${chunkIndex}`)));
                    if (!Array.isArray(chunk?.refs)) throw fail('SNAPSHOT_INCOMPLETE', '推荐内容读取失败，请重试');
                    currentChunk = chunkIndex;
                }
                const candidate = chunk.refs[offset % SNAPSHOT_SIZE];
                if (!candidate) throw fail('SNAPSHOT_INCOMPLETE', '推荐分页内容缺失，请重试');
                offset++;
                if (excluded.has(candidate.contentId) || excluded.has(candidate.videoId)) continue;
                const video = await optional(db.collection('plaza_videos').doc(candidate.videoDocumentId));
                if (isEligible(video)) refs.push(candidate);
            }
            const page = { ownerKey, sessionId: session.sessionId, page: pageNumber, refs, nextOffset: offset, expiresAt: session.expiresAt };
            const saved = await db.runTransaction(async tx => {
                const stateNow = await optional(tx.collection(COLLECTIONS.STATE).doc(ownerKey));
                assertEpoch(stateNow, session.historyEpoch);
                const ref = tx.collection(COLLECTIONS.PAGES).doc(pageId);
                const existing = await optional(ref);
                if (existing) return existing;
                const sessionRef = tx.collection(COLLECTIONS.SESSIONS).doc(session.sessionId), latest = await optional(sessionRef);
                if (stateNow.revision !== state.revision || latest.offset !== current.offset || latest.nextPage !== pageNumber) return null;
                await ref.set(page);
                await sessionRef.update({ offset, nextPage: pageNumber + 1 });
                return page;
            });
            if (saved) return pageResponse(session, saved, await currentVideos(saved.refs, userId), state.historyEpoch, state.historyClearedAt ?? null);
        }
        throw fail('FEED_RETRY', '推荐内容正在更新，请重试');
    }

    function normalizeEvent(event) {
        if (!event || typeof event.eventId !== 'string' || !event.eventId || event.eventId.length > 128 ||
            typeof event.videoId !== 'string' || !event.videoId || event.videoId.length > 256 ||
            !['firstFrame', 'progress', 'ended', 'failure', 'notInterested'].includes(event.type)) throw fail('INVALID_EVENT', '播放事件格式无效');
        if (event.type !== 'notInterested' && (typeof event.playbackSessionId !== 'string' || !event.playbackSessionId || event.playbackSessionId.length > 128)) throw fail('INVALID_EVENT', '缺少播放会话标识');
        if (['preload', 'prefetch', 'prepare', 'warmup'].includes(event.source)) throw fail('INVALID_EVENT', '预加载不能上报为实际播放');
        let occurredAt;
        if (event.occurredAt != null) {
            occurredAt = typeof event.occurredAt === 'number' ? event.occurredAt : Date.parse(event.occurredAt);
            // Retention TTL is not an upload deadline: a long-offline viewer may
            // still submit real historical playback. Epoch validation prevents revival after clear.
            if (!Number.isFinite(occurredAt) || occurredAt < 0 || occurredAt > now() + 300000) {
                throw fail('INVALID_EVENT_TIME', '播放事件时间无效', { invalidEventId: event.eventId });
            }
        }
        return { eventId: event.eventId, playbackSessionId: event.playbackSessionId || '', videoId: event.videoId,
            type: event.type, positionSeconds: finite(event.positionSeconds), durationSeconds: Math.min(21600, finite(event.durationSeconds)),
            watchedSeconds: Math.min(21600, finite(event.watchedSeconds)), source: String(event.source || '').slice(0, 64),
            ...(typeof event.coveredSeconds === 'number' && Number.isFinite(event.coveredSeconds) && event.coveredSeconds >= 0
                ? { coveredSeconds: Math.min(21600, event.coveredSeconds) } : {}),
            ...(occurredAt === undefined ? {} : { occurredAt }),
            ...(typeof event.startupMilliseconds === 'number' && Number.isFinite(event.startupMilliseconds) && event.startupMilliseconds >= 0
                ? { startupMilliseconds: Math.min(600000, event.startupMilliseconds) } : {}),
            ...(typeof event.stallSeconds === 'number' && Number.isFinite(event.stallSeconds) && event.stallSeconds >= 0
                ? { stallSeconds: Math.min(21600, event.stallSeconds) } : {}),
            ...(typeof event.prewarmed === 'boolean' ? { prewarmed: event.prewarmed } : {}) };
    }

    async function reportPlaybackEvents(event, params) {
        const { ownerKey } = await identity(event, params);
        if (!Array.isArray(params.events) || params.events.length > 50) throw fail('INVALID_EVENTS', '每批最多上报50个播放事件');
        const events = params.events.map(normalizeEvent);
        // Resolve IDs before the transaction, then re-read each document inside it so hidden videos cannot gain views.
        const videoMap = new Map();
        for (const videoId of new Set(events.map(row => row.videoId))) {
            const result = await db.collection('plaza_videos').where({ videoId }).orderBy('_id', 'asc').limit(1).get();
            if (!Array.isArray(result?.data)) throw fail('DATABASE_READ_FAILED', '视频读取失败');
            videoMap.set(videoId, result.data[0] || null);
        }
        return db.runTransaction(async tx => {
            const stateRef = tx.collection(COLLECTIONS.STATE).doc(ownerKey), state = await optional(stateRef);
            assertEpoch(state, params.historyEpoch);
            let accepted = 0, duplicates = 0, ignored = 0;
            for (const item of events) {
                const eventRef = tx.collection(COLLECTIONS.EVENTS).doc(idFor(`${ownerKey}:${state.historyEpoch}:${item.eventId}`));
                const fingerprint = idFor(JSON.stringify(item)), existingEvent = await optional(eventRef);
                if (existingEvent) {
                    if (existingEvent.fingerprint !== fingerprint) throw fail('EVENT_CONFLICT', '播放事件标识重复使用');
                    duplicates++; continue;
                }
                const resolved = videoMap.get(item.videoId);
                const video = resolved ? await optional(tx.collection('plaza_videos').doc(resolved._id)) : null;
                const expiresAt = new Date(now() + EVENT_LIFETIME);
                const saveEvent = async ignored => eventRef.set({ ownerKey, historyEpoch: state.historyEpoch,
                    eventId: item.eventId, type: item.type, source: item.source, videoId: item.videoId, playbackSessionId: item.playbackSessionId,
                    contentId: video ? canonicalContentId(video) : '', fingerprint, ignored, createdAt: now(), expiresAt,
                    ...(item.coveredSeconds === undefined ? {} : { coveredSeconds: item.coveredSeconds }),
                    ...(item.occurredAt === undefined ? {} : { occurredAt: item.occurredAt }),
                    ...(item.startupMilliseconds !== undefined ? { startupMilliseconds: item.startupMilliseconds } : {}),
                    ...(item.stallSeconds !== undefined ? { stallSeconds: item.stallSeconds } : {}),
                    ...(item.prewarmed !== undefined ? { prewarmed: item.prewarmed } : {}) });
                // A newly upgraded/offline client may not have known its first epoch
                // when it recorded playback. Do not let later adoption of the current
                // epoch revive events from before an explicit history clear.
                if (['firstFrame', 'progress', 'ended'].includes(item.type) && item.occurredAt !== undefined &&
                    state.historyClearedAt != null && item.occurredAt < state.historyClearedAt) {
                    await saveEvent(true); ignored++; continue;
                }
                if (!isPublicVideo(video)) { await saveEvent(true); ignored++; continue; }
                const contentId = canonicalContentId(video);
                if (item.type === 'notInterested') {
                    await tx.collection(COLLECTIONS.FEEDBACK).doc(idFor(`${ownerKey}:${contentId}`)).set({
                        ownerKey, contentId, videoId: video.videoId, notInterested: true, updatedAt: now()
                    });
                    await saveEvent(false); accepted++; continue;
                }
                if (item.type === 'failure') { await saveEvent(false); accepted++; continue; }
                const playbackRef = tx.collection(COLLECTIONS.PLAYBACK).doc(idFor(`${ownerKey}:${state.historyEpoch}:${item.playbackSessionId}`));
                const previous = await optional(playbackRef);
                if (previous && previous.contentId !== contentId) throw fail('PLAYBACK_CONFLICT', '播放会话不能用于不同视频');
                const eventAt = Math.min(now(), item.occurredAt ?? now());
                const isLatestPlaybackEvent = !previous || eventAt >= (previous.latestEventAt || 0);
                const playback = { ...cleanDocument(previous), ownerKey, historyEpoch: state.historyEpoch,
                    contentId, videoId: video.videoId, playbackSessionId: item.playbackSessionId,
                    startedAt: previous?.startedAt ?? (item.type === 'firstFrame' ? eventAt : null),
                    latestEventAt: Math.max(previous?.latestEventAt || 0, eventAt), expiresAt };
                const mediaDuration = finite(video.duration);
                const duration = mediaDuration || previous?.durationSeconds || item.durationSeconds;
                const elapsed = playback.startedAt != null ? Math.max(0, (playback.latestEventAt - playback.startedAt) / 1000) + 2 : 0;
                playback.durationSeconds = duration;
                playback.positionSeconds = isLatestPlaybackEvent ? Math.min(duration || 21600, item.positionSeconds) : previous.positionSeconds;
                playback.reportedWatchedSeconds = Math.max(previous?.reportedWatchedSeconds || 0, item.watchedSeconds);
                playback.watchedSeconds = Math.max(previous?.watchedSeconds || 0, Math.min(playback.reportedWatchedSeconds, elapsed, duration || 21600));
                playback.reportedCoveredSeconds = Math.max(previous?.reportedCoveredSeconds || 0, item.coveredSeconds ?? item.watchedSeconds);
                playback.coveredSeconds = Math.max(previous?.coveredSeconds || 0,
                    Math.min(playback.reportedCoveredSeconds, duration || 21600, playback.watchedSeconds * 2 + 2));
                playback.historyAppliedSeconds = previous?.historyAppliedSeconds || 0;
                playback.endedAt = item.type === 'ended' ? eventAt : previous?.endedAt ?? null;
                playback.completed = !!previous?.completed || (playback.endedAt != null && playback.startedAt != null &&
                    duration > 0 && playback.coveredSeconds >= duration * 0.8);
                if (playback.startedAt != null) {
                    const historyRef = tx.collection(COLLECTIONS.HISTORY).doc(idFor(`${ownerKey}:${state.historyEpoch}:${contentId}`));
                    const history = await optional(historyRef);
                    const delta = Math.max(0, playback.watchedSeconds - playback.historyAppliedSeconds);
                    const latestSession = !history || playback.latestEventAt > history.lastPlayedAt ||
                        (playback.latestEventAt === history.lastPlayedAt && item.playbackSessionId >= (history.lastPlaybackSessionId || ''));
                    const next = { ...cleanDocument(history), ownerKey, historyEpoch: state.historyEpoch, contentId,
                        ...(latestSession ? { videoId: video.videoId, videoDocumentId: video._id, title: video.title || '',
                            lastPlayedAt: playback.latestEventAt, lastPlaybackSessionId: item.playbackSessionId,
                            positionSeconds: playback.positionSeconds, completed: playback.completed } : {}),
                        watchedSeconds: Math.min(duration || 21600, (history?.watchedSeconds || 0) + delta),
                    };
                    await historyRef.set(next);
                    playback.historyAppliedSeconds = playback.watchedSeconds;
                    // One content view per viewer/epoch; auto-loop and retransmissions cannot inflate counts.
                    if (!history) await tx.collection('plaza_videos').doc(video._id).update({ 'stats.views': command.inc(1) });
                }
                await playbackRef.set(playback); await saveEvent(false); accepted++;
            }
            if (accepted) await stateRef.update({ revision: (state.revision || 0) + 1, updatedAt: now() });
            return { success: true, historyEpoch: state.historyEpoch, historyClearedAt: state.historyClearedAt ?? null, accepted, duplicates, ignored };
        });
    }

    async function getWatchHistory(event, params) {
        const { ownerKey, state } = await identity(event, params);
        // Cleanup is best effort; epoch isolation already makes the old history inaccessible.
        await processHistoryPurges(ownerKey).catch(() => {});
        const limit = bounded(params.limit, 20, 50), keyword = String(params.keyword || '').trim().toLowerCase().slice(0, 100);
        let boundary;
        if (params.cursor) {
            try { boundary = decodeCursor(params.cursor, state.historyEpoch); }
            catch (_) { throw fail('INVALID_CURSOR', '观看记录分页已失效，请刷新'); }
            if (boundary.ownerKey !== ownerKey || boundary.historyEpoch !== state.historyEpoch || boundary.keyword !== keyword) throw fail('INVALID_CURSOR', '观看记录分页已失效，请刷新');
        }
        const history = await scan(COLLECTIONS.HISTORY, { ownerKey, historyEpoch: state.historyEpoch });
        history.sort((a, b) => b.lastPlayedAt - a.lastPlayedAt || String(b._id).localeCompare(String(a._id)));
        const entries = []; let last, hasMore = false;
        for (const row of history) {
            if (boundary && !(row.lastPlayedAt < boundary.at || (row.lastPlayedAt === boundary.at && String(row._id) < boundary.id))) continue;
            const video = await optional(db.collection('plaza_videos').doc(row.videoDocumentId));
            if (!isPublicVideo(video)) continue;
            if (keyword && ![video.title, video.description, ...(video.tags || [])].join(' ').toLowerCase().includes(keyword)) continue;
            if (entries.length >= limit) { hasMore = true; break; }
            entries.push({ video: { ...video, contentId: canonicalContentId(video) }, lastPlayedAt: row.lastPlayedAt,
                positionSeconds: row.positionSeconds || 0, watchedSeconds: row.watchedSeconds || 0, completed: !!row.completed });
            last = row;
        }
        const current = await optional(db.collection(COLLECTIONS.STATE).doc(ownerKey));
        assertEpoch(current, state.historyEpoch);
        return { success: true, entries, historyEpoch: state.historyEpoch, historyClearedAt: state.historyClearedAt ?? null, hasMore,
            nextCursor: hasMore ? encodeCursor({ ownerKey, historyEpoch: state.historyEpoch, keyword, at: last.lastPlayedAt, id: last._id }, state.historyEpoch) : null };
    }

    async function clearWatchHistory(event, params) {
        const { ownerKey } = await identity(event, params);
        const result = await db.runTransaction(async tx => {
            const ref = tx.collection(COLLECTIONS.STATE).doc(ownerKey), state = await optional(ref);
            const historyEpoch = crypto.randomUUID();
            const historyClearedAt = now();
            await tx.collection(COLLECTIONS.PURGES).doc(idFor(`${ownerKey}:${state.historyEpoch}`)).set({
                ownerKey, historyEpoch: state.historyEpoch, status: 'pending', createdAt: now(), attempts: 0
            });
            await ref.update({ historyEpoch, revision: (state.revision || 0) + 1, updatedAt: historyClearedAt, historyClearedAt });
            return { success: true, historyEpoch, historyClearedAt };
        });
        await processHistoryPurges(ownerKey).catch(() => {});
        return result;
    }

    async function processHistoryPurges(ownerKey, { maxJobs = ownerKey ? 1 : 10, deleteBatchSize = 100, deadline = Infinity } = {}) {
        const jobLimit = bounded(maxJobs, 1, 10), rowLimit = bounded(deleteBatchSize, 100, 100);
        const response = await db.collection(COLLECTIONS.PURGES).where({ status: 'pending', ...(ownerKey ? { ownerKey } : {}) })
            .orderBy('_id', 'asc').limit(jobLimit).get();
        if (!Array.isArray(response?.data)) throw fail('DATABASE_READ_FAILED', '清理任务读取失败');
        let completed = 0, processed = 0, failed = 0, pending = 0, blocked = 0;
        for (const job of response.data) {
            if (Date.now() >= deadline) { pending += response.data.length - processed; break; }
            processed++;
            let remaining = false;
            try {
                const state = await optional(db.collection(COLLECTIONS.STATE).doc(job.ownerKey));
                if (!state || state.historyEpoch === job.historyEpoch) {
                    await db.collection(COLLECTIONS.PURGES).doc(job._id).update({ status: 'blocked', reason: 'active_or_unknown_epoch', updatedAt: now() });
                    blocked++;
                    continue;
                }
                for (const name of [COLLECTIONS.HISTORY, COLLECTIONS.PLAYBACK, COLLECTIONS.EVENTS]) {
                    if (Date.now() >= deadline) { remaining = true; break; }
                    const rows = await db.collection(name).where({ ownerKey: job.ownerKey, historyEpoch: job.historyEpoch })
                        .orderBy('_id', 'asc').limit(rowLimit).get();
                    if (!Array.isArray(rows?.data)) throw fail('DATABASE_READ_FAILED', '旧观看数据读取失败');
                    for (let index = 0; index < rows.data.length; index += 10) {
                        if (Date.now() >= deadline) { remaining = true; break; }
                        await Promise.all(rows.data.slice(index, index + 10).map(async row => {
                            const removed = await db.collection(name).doc(row._id).remove();
                            if (removed?.code) throw fail('DATABASE_DELETE_FAILED', '旧观看数据删除失败');
                        }));
                    }
                    if (rows.data.length === rowLimit) remaining = true;
                }
                await db.collection(COLLECTIONS.PURGES).doc(job._id).update({ status: remaining ? 'pending' : 'complete',
                    attempts: (job.attempts || 0) + 1, updatedAt: now(), ...(remaining ? {} : { expiresAt: new Date(now() + EVENT_LIFETIME) }) });
                if (remaining) pending++; else completed++;
            } catch (_) {
                failed++; pending++;
                await db.collection(COLLECTIONS.PURGES).doc(job._id).update({ attempts: (job.attempts || 0) + 1, updatedAt: now() }).catch(() => {});
            }
        }
        return { success: failed === 0, processed, completed, failed, pending, blocked,
            hasMorePossible: pending > 0 || response.data.length === jobLimit };
    }

    async function processExpiredData(deadline = Date.now() + MAINTENANCE_BUDGET_MS) {
        // Use one server cutoff for the entire pass. Date-typed indexed queries select a
        // bounded candidate batch; the transaction rechecks the live expiry/status so a
        // playback renewal, retried job or overlapping Timer cannot cause a stale delete.
        const cutoff = now();
        const collections = await Promise.all(EXPIRING_COLLECTIONS.map(async name => {
            const result = { collection: name, scanned: 0, deleted: 0, retained: 0, failed: 0,
                queryFailed: false, batchLimitReached: false, budgetExhausted: false };
            try {
                if (Date.now() >= deadline) { result.budgetExhausted = true; return result; }
                const response = await db.collection(name).where({ expiresAt: command.lte(new Date(cutoff)),
                    ...(name === COLLECTIONS.PURGES ? { status: 'complete' } : {}) })
                    .orderBy('expiresAt', 'asc').orderBy('_id', 'asc').limit(EXPIRY_BATCH_SIZE).get();
                if (!Array.isArray(response?.data)) throw fail('DATABASE_READ_FAILED', '过期数据读取失败');
                result.scanned = response.data.length;
                result.batchLimitReached = response.data.length === EXPIRY_BATCH_SIZE;
                for (const row of response.data) {
                    if (Date.now() >= deadline) { result.budgetExhausted = true; break; }
                    try {
                        const outcome = await db.runTransaction(async tx => {
                            if (Date.now() >= deadline) return 'budget';
                            const ref = tx.collection(name).doc(row._id), current = await optional(ref);
                            const expiry = current?.expiresAt;
                            if (!(expiry instanceof Date) || !Number.isFinite(expiry.getTime()) || expiry.getTime() > cutoff ||
                                (name === COLLECTIONS.PURGES && current.status !== 'complete')) return 'retained';
                            if (Date.now() >= deadline) return 'budget';
                            const removed = await ref.remove();
                            if (removed?.code) throw fail('DATABASE_DELETE_FAILED', '过期数据删除失败');
                            return removed?.deleted === 1 ? 'deleted' : 'retained';
                        }, 1);
                        if (outcome === 'budget') { result.budgetExhausted = true; break; }
                        if (outcome === 'deleted') result.deleted++; else result.retained++;
                    } catch (_) { result.failed++; }
                }
            } catch (_) { result.queryFailed = true; }
            return result;
        }));
        return { success: collections.every(row => !row.queryFailed && !row.failed),
            scanned: collections.reduce((sum, row) => sum + row.scanned, 0),
            deleted: collections.reduce((sum, row) => sum + row.deleted, 0),
            failed: collections.reduce((sum, row) => sum + row.failed + Number(row.queryFailed), 0),
            hasMorePossible: collections.some(row => row.queryFailed || row.failed || row.batchLimitReached || row.budgetExhausted),
            collections };
    }

    async function processMaintenance() {
        const deadline = Date.now() + MAINTENANCE_BUDGET_MS;
        // Neither a large old-epoch backlog nor one broken expiry index may prevent the
        // other cleanup work from starting. In-flight SDK requests have their own timeout.
        const [purges, expiry] = await Promise.allSettled([
            processHistoryPurges(undefined, { maxJobs: 2, deleteBatchSize: EXPIRY_BATCH_SIZE, deadline }),
            processExpiredData(deadline)
        ]);
        const historyCleanup = purges.status === 'fulfilled' ? purges.value :
            { success: false, processed: 0, completed: 0, failed: 1, pending: 0, blocked: 0, hasMorePossible: true };
        const expirationCleanup = expiry.status === 'fulfilled' ? expiry.value : { success: false, failed: 1, hasMorePossible: true };
        return { success: historyCleanup.success && expirationCleanup.success,
            processed: historyCleanup.processed, completed: historyCleanup.completed,
            failed: historyCleanup.failed, pending: historyCleanup.pending, blocked: historyCleanup.blocked,
            hasMorePossible: historyCleanup.hasMorePossible || expirationCleanup.hasMorePossible,
            historyPurgeFailed: !historyCleanup.success, expirationCleanup };
    }

    return { getRecommendedFeed, reportPlaybackEvents, getWatchHistory, clearWatchHistory,
        processHistoryPurges, processExpiredData, processMaintenance };
}

module.exports = { createRecommendationService, COLLECTIONS };
