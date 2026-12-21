// Shared source visibility contract; keep both function copies identical.
const first = result => Array.isArray(result && result.data) ? result.data[0] : result && result.data;
function isVisibleDocument(row) {
    return !!row && row.deleted !== true && row.blocked !== true && row.isBlocked !== true &&
        !['deleted', 'blocked', 'hidden', 'removed', 'rejected', 'offline', 'unpublished'].includes(row.status) &&
        !['blocked', 'rejected'].includes(row.moderationStatus);
}
const isPublicVideo = row => isVisibleDocument(row) && row.isAuthorized === true && !row.youtubeImport?.privateReviewOnly &&
    !['restricted', 'expired'].includes(row.rightsStatus) &&
    !['hidden', 'rejected', 'blocked', 'removed'].includes(row.qualityStatus) &&
    !['hidden', 'rejected', 'blocked', 'removed'].includes(row.qualityReview?.status) &&
    !['hidden', 'rejected', 'blocked', 'removed'].includes(row.contentMetadata?.reviewStatus);
const isVisibleComment = isVisibleDocument;

async function publicSource(db, source) {
    const safe = { commentId: source.commentId, videoId: source.videoId, authorName: source.authorName,
        commentCreatedAt: source.commentCreatedAt, available: false, quotedText: '' };
    try {
        const [commentResult, videoResult] = await Promise.all([
            db.collection('plaza_comments').doc(source.commentId).get(),
            db.collection('plaza_videos').doc(source.videoDocumentId).get()
        ]);
        const comment = first(commentResult), video = first(videoResult);
        if (isVisibleComment(comment) && isPublicVideo(video) && comment.videoId === source.videoId &&
            video.videoId === source.videoId && comment.userId === source.authorUserId) {
            return { ...safe, available: true, quotedText: source.quotedText };
        }
    } catch (_) { /* fail closed, including temporary read failures */ }
    return safe;
}

async function hydrateMessages(db, records) {
    return Promise.all(records.map(async record => {
        if (record.type !== 'public_comment_mention' || !record.source) return record;
        const source = await publicSource(db, record.source);
        return { ...record, source, text: source.available ? source.quotedText : '' };
    }));
}
module.exports = { isPublicVideo, isVisibleComment, publicSource, hydrateMessages };
