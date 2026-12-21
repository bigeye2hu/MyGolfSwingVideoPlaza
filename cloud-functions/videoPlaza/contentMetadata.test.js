'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { normalizeContentMetadata, contentIdentity, sourceDate } = require('./contentMetadata');
const now = new Date('2026-11-20T08:00:00Z');

test('the same source remains the same content when VOD and database IDs change', () => {
    assert.equal(contentIdentity({ sourceAwemeId: '123456', vodFileId: 'a', videoId: 'a' }).contentId,
        contentIdentity({ sourceAwemeId: '123456', vodFileId: 'b', videoId: 'b' }).contentId);
    assert.equal(contentIdentity({ sourcePlatform: 'youtube', sourceVideoId: 'abc' }).contentId, 'youtube:abc');
    assert.equal(contentIdentity({ vodFileId: 'file' }).contentId, 'vod:file');
});

test('source publication time and availability time stay separate', () => {
    const metadata = normalizeContentMetadata({ sourcePublishTime: '2020-01-01T00:00:00Z' }, now);
    assert.equal(metadata.sourcePublishTime, '2020-01-01T00:00:00.000Z');
    assert.equal(metadata.firstAvailableAt, now.toISOString());
    assert.equal(normalizeContentMetadata({}, now).sourcePublishTime, null);
    assert.equal(normalizeContentMetadata({ sourcePublishTime: '2030-01-01' }, now).sourcePublishTime, null);
    assert.equal(sourceDate('not a date'), null);
    assert.equal(sourceDate(1577836800), '2020-01-01T00:00:00.000Z');
});

test('missing quality is unknown rather than a fabricated score, and automation is unreviewed', () => {
    const metadata = normalizeContentMetadata({ qualityStatus: 'premium', contentMetadata: { reviewStatus: 'reviewed' } }, now);
    assert.equal(metadata.qualityReview.qualityScore, undefined);
    assert.equal(metadata.qualityStatus, 'standard');
    assert.equal(metadata.contentMetadata.reviewStatus, 'unreviewed');
    assert.equal(metadata.rightsStatus, 'unknown');
});

test('low quality or explicit hidden status cannot receive a premium boost', () => {
    assert.equal(normalizeContentMetadata({ qualityStatus: 'premium', qualityReview: { qualityScore: 10 } }, now).qualityStatus, 'hidden');
    assert.equal(normalizeContentMetadata({ qualityStatus: 'hidden', qualityReview: { qualityScore: 99 } }, now).qualityStatus, 'hidden');
    const good = normalizeContentMetadata({ qualityStatus: 'premium', qualityReview: { qualityScore: 80, confidence: 5 } }, now);
    assert.equal(good.qualityReview.qualityScore, 80);
    assert.equal(good.qualityReview.confidence, 1);
    assert.equal(good.qualityStatus, 'premium');
    assert.equal(good.qualityReview.evidence, 'title_description');
});

test('metadata vocabulary is controlled and professional review requires an explicit reviewer', () => {
    const metadata = normalizeContentMetadata({
        contentMetadata: { topicIds: ['putting', 'putting', 'invented'], skillLevels: ['beginner', 'made_up'],
            formats: ['drill'], problemIds: ['slice'], reviewStatus: 'reviewed', reviewedBy: 'coach-1' },
        rightsStatus: 'restricted',
    }, now);
    assert.deepEqual(metadata.contentMetadata.topicIds, ['putting']);
    assert.deepEqual(metadata.contentMetadata.skillLevels, ['beginner']);
    assert.equal(metadata.contentMetadata.reviewStatus, 'reviewed');
    assert.equal(metadata.rightsStatus, 'restricted');
});

test('reviewing content labels cannot turn an automatic quality score into expert evidence', () => {
    const data = { qualityReview: { source: 'llm', qualityScore: 90 },
        contentMetadata: { reviewStatus: 'reviewed', reviewedBy: 'coach-label-reviewer' } };
    assert.equal(normalizeContentMetadata(data, now).qualityReview.evidence, 'title_description');
    data.qualityReview = { source: 'manual', qualityScore: 80, reviewedBy: 'coach-quality-reviewer' };
    assert.equal(normalizeContentMetadata(data, now).qualityReview.evidence, 'manual_review');
    data.qualityReview = { source: 'llm', qualityScore: 90, reviewedBy: 'coach-quality-reviewer', evidence: 'manual_review' };
    assert.equal(normalizeContentMetadata(data, now).qualityReview.evidence, 'title_description');
});
