'use strict';

// Metadata from automation is a screening suggestion, never a professional certification.
const TOPICS = new Set(['swing', 'short_game', 'putting', 'course_strategy', 'rules', 'equipment', 'tour', 'lifestyle', 'fitness']);
const PROBLEMS = new Set(['slice', 'hook', 'fat_shot', 'thin_shot', 'distance', 'putting_distance', 'putting_direction', 'bunker_escape', 'rhythm']);
const FORMATS = new Set(['explanation', 'demonstration', 'drill', 'analysis', 'highlights', 'review']);
const LEVELS = new Set(['beginner', 'intermediate', 'advanced', 'all']);
const text = (value, max = 200) => typeof value === 'string' ? value.trim().slice(0, max) : '';
const ids = (value, allowed) => Array.isArray(value)
    ? [...new Set(value.filter(item => typeof item === 'string' && allowed.has(item)))].slice(0, 12) : [];

function sourceDate(value) {
    if (value === undefined || value === null || value === '') return null;
    const input = typeof value === 'number' && value < 100000000000 ? value * 1000 : value;
    const date = new Date(input);
    return Number.isFinite(date.getTime()) && date.getTime() >= 0 ? date.toISOString() : null;
}

function contentIdentity(data) {
    const aweme = text(String(data.sourceAwemeId || ''), 150);
    const platform = aweme ? 'douyin' : text(data.sourcePlatform, 40).toLowerCase();
    const sourceVideoId = aweme || text(String(data.sourceVideoId || ''), 150);
    if (platform && sourceVideoId) return { sourcePlatform: platform, sourceVideoId, contentId: `${platform}:${sourceVideoId}` };
    if (data.vodFileId) return { sourcePlatform: platform, sourceVideoId, contentId: `vod:${text(String(data.vodFileId), 150)}` };
    return { sourcePlatform: platform, sourceVideoId, contentId: `plaza:${text(String(data.videoId || ''), 150)}` };
}

function normalizeContentMetadata(data, now = new Date()) {
    const review = data.qualityReview && typeof data.qualityReview === 'object' && !Array.isArray(data.qualityReview)
        ? data.qualityReview : {};
    const scoreValue = review.qualityScore;
    const score = scoreValue !== undefined && scoreValue !== null && scoreValue !== '' && Number.isFinite(Number(scoreValue))
        ? Math.max(0, Math.min(100, Number(scoreValue))) : null;
    const suppliedStatus = ['premium', 'standard', 'hidden'].includes(data.qualityStatus) ? data.qualityStatus : 'standard';
    const qualityStatus = suppliedStatus === 'hidden' || (score !== null && score < 40) ? 'hidden'
        : suppliedStatus === 'premium' && score !== null && score >= 75 ? 'premium' : 'standard';
    const metadata = data.contentMetadata && typeof data.contentMetadata === 'object' ? data.contentMetadata : {};
    const reviewedBy = text(metadata.reviewedBy, 100);
    const reviewed = metadata.reviewStatus === 'reviewed' && !!reviewedBy;
    const qualityReviewedBy = text(review.reviewedBy, 100);
    const qualityReviewed = ['manual', 'manual_review'].includes(review.source) && !!qualityReviewedBy;
    const sourcePublishTime = sourceDate(data.sourcePublishTime);
    // Future source timestamps are unavailable evidence, not an opportunity for freshness boosting.
    const validSourceTime = sourcePublishTime && Date.parse(sourcePublishTime) <= now.getTime() + 86400000 ? sourcePublishTime : null;
    const rightsStatus = ['unknown', 'authorized', 'owned', 'restricted', 'expired'].includes(data.rightsStatus)
        ? data.rightsStatus : 'unknown';
    return {
        ...contentIdentity(data),
        sourcePublishTime: validSourceTime,
        firstAvailableAt: now.toISOString(),
        qualityStatus,
        qualityReview: {
            ...(score === null ? {} : { qualityScore: score }),
            confidence: Math.max(0, Math.min(1, Number(review.confidence) || 0)),
            reason: text(review.reason, 500),
            source: text(review.source, 40) || 'unspecified',
            evidence: qualityReviewed ? 'manual_review' : 'title_description',
            reviewedBy: qualityReviewedBy,
            reviewedAt: sourceDate(review.reviewedAt),
        },
        contentMetadata: {
            schemaVersion: 1,
            topicIds: ids(metadata.topicIds, TOPICS),
            problemIds: ids(metadata.problemIds, PROBLEMS),
            formats: ids(metadata.formats, FORMATS),
            skillLevels: ids(metadata.skillLevels, LEVELS),
            reviewStatus: reviewed ? 'reviewed' : 'unreviewed',
            reviewedBy,
            evidence: reviewed ? 'manual_review' : 'title_description',
        },
        rightsStatus,
        rightsEvidence: text(data.rightsEvidence, 2000),
    };
}

module.exports = { normalizeContentMetadata, contentIdentity, sourceDate };
