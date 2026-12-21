const crypto = require('crypto');
const { isPublicVideo } = require('./publicSource');

const STRATEGY_VERSION = 'golf-feed-v1';
const idFor = value => crypto.createHash('sha256').update(String(value)).digest('hex');
const text = value => typeof value === 'string' ? value.trim() : '';
const milliseconds = value => new Date(value || 0).getTime() || 0;

// Compute for legacy rows too: metadata backfill is not a prerequisite for deduplication.
function canonicalContentId(video) {
    const aweme = video.sourceAwemeId == null ? '' : String(video.sourceAwemeId).trim();
    if (aweme) return `douyin:${aweme}`;
    if (text(video.sourcePlatform) && text(video.sourceVideoId)) return `${text(video.sourcePlatform).toLowerCase()}:${text(video.sourceVideoId)}`;
    if (text(video.contentId)) return text(video.contentId);
    if (text(video.vodFileId)) return `vod:${text(video.vodFileId)}`;
    return `plaza:${text(video.videoId) || text(video._id)}`;
}

function isEligible(video) {
    if (!isPublicVideo(video) || ['pending_category', 'pending_subcategory'].includes(video.categoryId) ||
        ['pending_category', 'pending_subcategory'].includes(video.parentCategoryId)) return false;
    const rawQuality = video.qualityReview?.qualityScore;
    if (rawQuality != null && rawQuality !== '' && Number.isFinite(Number(rawQuality)) && Number(rawQuality) < 40) return false;
    return !!text(video.videoId) && !!text(video.vodURL || video.videoURL || video.playURL);
}

const topic = video => (video.contentMetadata?.topicIds || [])[0] || video.parentCategoryId || video.categoryId || '';
const author = video => video.sourceAuthorId || video.coachId || video.sourceAuthorName || '';
function qualityScore(video) {
    const rawQuality = video.qualityReview?.qualityScore;
    const quality = rawQuality == null || rawQuality === '' ? NaN : Number(rawQuality);
    const stats = video.stats || {};
    return (Number.isFinite(quality) ? Math.max(0, Math.min(100, quality)) : 60) +
        Math.min(20, Math.log1p(Math.max(0, Number(stats.favorites) || 0)) * 4) +
        Math.min(10, Math.log1p(Math.max(0, Number(stats.likes) || 0)) * 2) +
        Math.min(5, Math.max(0, Number(video.baseWeight) || 0) / 20);
}

// Seeded ordering makes a reserved session repeatable; three pools use the whole eligible library.
function buildQueue(videos, { seed, excluded = new Set() } = {}) {
    const unique = new Map();
    for (const video of videos) {
        if (!isEligible(video)) continue;
        const contentId = canonicalContentId(video);
        if (excluded.has(contentId) || excluded.has(String(video.videoId))) continue;
        const old = unique.get(contentId);
        if (!old || qualityScore(video) > qualityScore(old) ||
            (qualityScore(video) === qualityScore(old) && String(video._id) < String(old._id))) unique.set(contentId, video);
    }
    const compare = (a, b) => String(a._id).localeCompare(String(b._id));
    const all = [...unique.values()];
    const explorationRank = new Map(all.map(video => [canonicalContentId(video), idFor(`${seed}:${canonicalContentId(video)}`)]));
    const pools = {
        quality: [...all].sort((a, b) => qualityScore(b) - qualityScore(a) || compare(a, b)),
        fresh: [...all].sort((a, b) => milliseconds(b.firstAvailableAt || b.createdAt || b.publishTime) -
            milliseconds(a.firstAvailableAt || a.createdAt || a.publishTime) || compare(a, b)),
        explore: [...all].sort((a, b) => explorationRank.get(canonicalContentId(a)).localeCompare(explorationRank.get(canonicalContentId(b))))
    };
    const used = new Set(), output = [];
    const batchAuthors = new Map();
    const cursors = { quality: 0, fresh: 0, explore: 0 };
    const pattern = ['quality', 'quality', 'fresh', 'quality', 'explore', 'quality', 'fresh', 'quality', 'quality', 'fresh', 'quality', 'explore'];
    for (let index = 0; output.length < all.length; index++) {
        if (output.length % 12 === 0) batchAuthors.clear();
        const poolName = pattern[index % 12], pool = pools[poolName];
        while (cursors[poolName] < pool.length && used.has(canonicalContentId(pool[cursors[poolName]]))) cursors[poolName]++;
        // Bounded look-ahead keeps queue construction linear after sorting even for one-author libraries.
        const candidates = [];
        for (let at = cursors[poolName]; at < pool.length && candidates.length < 40; at++) {
            if (!used.has(canonicalContentId(pool[at]))) candidates.push(pool[at]);
        }
        const previous = output.at(-1), before = output.at(-2);
        const safe = row => (!previous || !author(row) || author(row) !== author(previous)) &&
            (!previous || !before || !topic(row) || topic(row) !== topic(previous) || topic(row) !== topic(before));
        const withinQuota = row => !author(row) || (batchAuthors.get(author(row)) || 0) < 2;
        let quotaCandidates = candidates.filter(withinQuota);
        if (!quotaCandidates.length) {
            // Check the entire remaining pool before relaxing a two-per-batch author quota.
            for (let at = cursors[poolName]; at < pool.length && quotaCandidates.length < 40; at++) {
                if (!used.has(canonicalContentId(pool[at])) && withinQuota(pool[at])) quotaCandidates.push(pool[at]);
            }
        }
        if (!quotaCandidates.length) {
            // An author-concentrated library may be unable to fill 12. Relax only to the
            // lowest available author count, then still prefer nonconsecutive authors.
            let minimum = Infinity;
            for (let at = cursors[poolName]; at < pool.length; at++) {
                const row = pool[at];
                if (used.has(canonicalContentId(row))) continue;
                const count = batchAuthors.get(author(row)) || 0;
                if (count < minimum) { minimum = count; quotaCandidates = [row]; }
                else if (count === minimum && quotaCandidates.length < 40) quotaCandidates.push(row);
            }
        }
        const chosen = quotaCandidates.find(safe) || quotaCandidates.find(row => !previous || !author(row) || author(row) !== author(previous)) || quotaCandidates[0];
        if (!chosen) break;
        used.add(canonicalContentId(chosen)); output.push(chosen);
        if (author(chosen)) batchAuthors.set(author(chosen), (batchAuthors.get(author(chosen)) || 0) + 1);
    }
    return output;
}

function encodeCursor(payload, secret) {
    const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
    return `${body}.${crypto.createHmac('sha256', secret).update(body).digest('base64url')}`;
}
function decodeCursor(cursor, secret) {
    if (typeof cursor !== 'string' || cursor.length > 2048) throw new Error('INVALID_CURSOR');
    const [body, signature, extra] = cursor.split('.');
    if (!body || !signature || extra) throw new Error('INVALID_CURSOR');
    const expected = crypto.createHmac('sha256', secret).update(body).digest('base64url');
    const a = Buffer.from(signature), b = Buffer.from(expected);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) throw new Error('INVALID_CURSOR');
    try { return JSON.parse(Buffer.from(body, 'base64url').toString()); }
    catch (_) { throw new Error('INVALID_CURSOR'); }
}

module.exports = { STRATEGY_VERSION, idFor, canonicalContentId, isEligible, buildQueue, encodeCursor, decodeCursor };
