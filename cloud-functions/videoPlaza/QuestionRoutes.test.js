'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const vm = require('vm');
const { createRequire } = require('module');
const { createPlazaTestDatabase } = require('../testSupport/plazaDatabase');

const plain = value => JSON.parse(JSON.stringify(value));
function loadMain(db) {
    const filename = `${__dirname}/index.js`, realRequire = createRequire(filename), module = { exports: {} };
    const localRequire = name => name === '@cloudbase/node-sdk' ? { init: () => ({ database: () => db }) }
        : name === 'nodemailer' ? { createTransport: () => ({}) } : realRequire(name);
    vm.runInNewContext(fs.readFileSync(filename, 'utf8'), { require: localRequire, module, exports: module.exports,
        process: { env: { PLAZA_ADMIN_KEY: 'local-question-admin' } }, console: { log() {}, error() {} },
        Buffer, Date, URL, URLSearchParams }, { filename });
    return async (action, params = {}) => plain(await module.exports.main({ action, ...params }));
}

async function fixture() {
    const db = createPlazaTestDatabase(), api = loadMain(db);
    await db.collection('plaza_questions').doc('q1').set({ questionId: 'q1', title: '当前握杆问题', summary: '规范说明', enabled: true, revision: 1 });
    await db.collection('plaza_questions').doc('q2').set({ questionId: 'q2', title: '已停用问题', summary: '', enabled: false, revision: 1 });
    await db.collection('plaza_coaches').doc('c1').set({ id: 'c1', name: '作者一', tier: 'curated' });
    await db.collection('plaza_coaches').doc('c2').set({ id: 'c2', name: '作者二', tier: 'curated' });
    await db.collection('plaza_categories').doc('parent').set({ id: 'parent', name: '挥杆', parentId: '', sortOrder: 1 });
    await db.collection('plaza_categories').doc('child').set({ id: 'child', name: '握杆', parentId: 'parent', sortOrder: 1 });
    const seed = async (videoId, patch = {}) => db.collection('plaza_videos').doc(videoId).set({
        videoId, title: `教学 ${videoId}`, description: '技术说明', coachId: 'c1', categoryId: 'child', parentCategoryId: 'parent',
        isAuthorized: true, status: 'published', workflowStatus: 'published', deleted: false,
        vodURL: `https://media.example/${videoId}.mp4`, duration: 60, publishTime: 1700000000000, revision: 1,
        tags: [], questions: [{ questionId: 'q1', title: '旧握杆名称' }], searchText: '历史索引 旧握杆名称',
        qualityReview: { qualityScore: 80 }, stats: { views: 12, likes: 2, favorites: 3, comments: 1 }, ...patch
    });
    const admin = (action, params) => api(action, { ...params, adminKey: 'local-question-admin' });
    const rows = async name => (await db.collection(name).where({}).limit(1000).get()).data;
    return { db, api, seed, admin, rows };
}

test('legacy coach edits cannot undo a resolved channel from a stale form', async () => {
    const db = createPlazaTestDatabase(), api = loadMain(db);
    const channelId = 'UCffffffffffffffffffffff';
    const pending = { platform: 'youtube', url: 'https://www.youtube.com/@FixtureCoach' };
    const bound = { ...pending, url: 'https://www.youtube.com/channel/' + channelId };
    const ref = db.collection('plaza_coaches').doc('coach-record');
    await ref.set({ id: 'coach-a', name: 'Before', externalLinks: [pending] });
    const edit = patch => api('updateCoach', { adminKey: 'local-question-admin', coachId: 'coach-a', ...patch });
    assert.equal((await edit({ expectedRevision: 0, name: 'After' })).updated, 1);
    await ref.update({ externalLinks: [bound], revision: 2, youtubeHandleResolution: { channelId } });
    assert.equal((await edit({ expectedRevision: 1, externalLinks: [pending] })).code, 'EDIT_CONFLICT');
    assert.equal((await edit({ externalLinks: [pending] })).code, 'EDIT_CONFLICT');
    assert.equal((await edit({ name: 'New name' })).updated, 1);
    const [current] = (await db.collection('plaza_coaches').where({ id: 'coach-a' }).get()).data;
    assert.deepEqual(plain(current.externalLinks), [bound]);
    assert.equal(current.revision, 3);
    assert.equal((await edit({ expectedRevision: 3, externalLinks: [] })).updated, 1);
});

test('public question catalog hides disabled entries while the authenticated legacy editor can re-enable them', async () => {
    const f = await fixture();
    assert.deepEqual((await f.api('listQuestions', { includeDisabled: true, enabledOnly: false })).questions.map(q => q.questionId), ['q1']);
    assert.equal((await f.admin('listQuestions', {})).questions.length, 2);
    assert.equal((await f.admin('listQuestions', { enabledOnly: true })).questions.length, 1);
    assert.equal((await f.api('adminSaveQuestion', { questionId: 'q2', title: '尝试开启', enabled: true })).success, false);
    assert.equal((await f.api('adminSetVideoQuestions', { videoId: 'v1', questionIds: ['q1'] })).success, false);
    assert.equal((await f.admin('adminSaveQuestion', { questionId: 'q2', title: '重新启用', enabled: true })).success, true);
    assert.equal((await f.api('listQuestions')).questions.length, 2);
});

test('public lists, details and favorites project canonical enabled question names without changing video fields', async () => {
    const f = await fixture();
    await f.seed('v1', { questionIds: ['q2'], questions: [{ questionId: 'q1', title: '旧名称' }, { questionId: 'q2', title: '不应公开' }, { questionId: 'missing', title: '孤立标签' }] });
    await f.db.collection('plaza_favorites').doc('favorite').set({ userId: 'user1', videoId: 'v1', createdAt: new Date() });
    const list = await f.api('getPlazaVideos', { sortBy: 'latest' });
    const detail = await f.api('getVideoDetail', { videoId: 'v1' });
    const favorite = await f.api('getFavoriteVideos', { userId: 'user1' });
    const question = await f.api('getQuestion', { questionId: 'q1' });
    for (const video of [list.videos[0], detail.video, favorite.videos[0], question.videos[0]]) {
        assert.deepEqual(video.questions.map(q => ({ questionId: q.questionId, title: q.title })), [{ questionId: 'q1', title: '当前握杆问题' }]);
        assert.equal(video.vodURL, 'https://media.example/v1.mp4');
        assert.deepEqual(video.stats, { views: 12, likes: 2, favorites: 3, comments: 1 });
        assert.equal(Object.hasOwn(video, 'questionIds'), false);
    }
    assert.equal(favorite.videos[0].isFavoritedByMe, true);
});

test('question author scope and coach counts use current public videos rather than stale link authors or duplicates', async () => {
    const f = await fixture();
    await f.seed('moved', { coachId: 'c2' });
    await f.seed('visible', { questions: [{ questionId: 'q1', title: 'a' }, { questionId: 'q1', title: 'b' }] });
    await f.seed('uncategorized', { categoryId: 'pending_subcategory' });
    await f.seed('offline', { status: 'offline', workflowStatus: 'offline' });
    await f.seed('hidden', { qualityStatus: 'hidden' });
    await f.seed('private', { isAuthorized: false, status: 'unpublished', workflowStatus: 'draft' });
    await f.seed('edge-only');
    const { _id, ...legacy } = (await f.rows('plaza_videos')).find(v => v.videoId === 'edge-only');
    delete legacy.questions;
    await f.db.collection('plaza_videos').doc('edge-only').set(legacy);
    await f.seed('cleared', { questions: [] });
    for (const [id, videoId] of [['stale', 'moved'], ['duplicate1', 'visible'], ['duplicate2', 'visible'], ['offline-edge', 'offline'], ['legacy-edge', 'edge-only'], ['cleared-edge', 'cleared']]) {
        await f.db.collection('plaza_video_questions').doc(id).set({ videoId, questionId: 'q1', title: '缓存旧名', coachId: 'c1' });
    }
    const scoped = await f.api('getQuestion', { questionId: 'q1', coachId: 'c1' });
    assert.equal(scoped.authorScope, 'author');
    assert.deepEqual(scoped.videos.map(v => v.videoId).sort(), ['edge-only', 'uncategorized', 'visible']);
    assert(scoped.videos.every(v => v.coachId === 'c1'));
    const counts = await f.api('getCoachQuestions', { coachId: 'c1' });
    assert.equal(counts.questions.find(q => q.questionId === 'q1').videoCount, 3);
    const coach = await f.api('getCoachProfile', { coachId: 'c1' });
    assert.equal(coach.questions.find(q => q.questionId === 'q1').videoCount, 3);
    assert.equal((await f.api('getVideoDetail', { videoId: 'edge-only' })).video.questions[0].questionId, 'q1');
    assert.deepEqual((await f.api('getVideoDetail', { videoId: 'cleared' })).video.questions, []);
});

test('legacy disable preserves private/public associations and re-enable restores current titles without media or visibility changes', async () => {
    const f = await fixture();
    await f.seed('public');
    await f.seed('private', { workflowStatus: 'draft', status: 'unpublished', isAuthorized: false });
    for (const id of ['public', 'private']) assert.equal((await f.admin('adminSetVideoQuestions', { videoId: id, questionIds: ['q1'] })).success, true);
    await f.admin('adminSaveQuestion', { questionId: 'q1', title: '当前握杆问题', enabled: false });
    assert.equal((await f.api('getVideoDetail', { videoId: 'public' })).video.questions.length, 0);
    assert.equal((await f.api('getQuestion', { questionId: 'q1' })).success, false);
    for (const video of await f.rows('plaza_videos')) assert.equal(video.questions[0].questionId, 'q1');
    await f.admin('adminSaveQuestion', { questionId: 'q1', title: '恢复后的名称', summary: '新的说明', enabled: true });
    const detail = await f.api('getQuestion', { questionId: 'q1' });
    assert.equal(detail.question.summary, '新的说明');
    assert.deepEqual(detail.videos.map(v => v.videoId), ['public']);
    assert.equal((await f.api('getVideoDetail', { videoId: 'public' })).video.questions[0].title, '恢复后的名称');
    const stored = await f.rows('plaza_videos');
    assert.equal(stored.find(v => v.videoId === 'private').isAuthorized, false);
    assert.equal(stored.find(v => v.videoId === 'public').vodURL, 'https://media.example/public.mp4');
});

test('public question details and coach totals cover more than one hundred linked videos', async () => {
    const f = await fixture();
    for (let i = 0; i < 125; i++) await f.seed(`video-${String(i).padStart(3, '0')}`);
    const detail = await f.api('getQuestion', { questionId: 'q1' });
    assert.equal(detail.videos.length, 125);
    assert.equal(new Set(detail.videos.map(v => v.videoId)).size, 125);
    const summary = await f.api('getCoachQuestions', { coachId: 'c1' });
    assert.equal(summary.questions[0].videoCount, 125);
});

test('question keyword search uses current names and enablement with existing filters, ordering and paging', async () => {
    const f = await fixture();
    await f.seed('older', { publishTime: 1000, stats: { favorites: 9 } });
    await f.seed('newer', { publishTime: 2000, stats: { favorites: 1 } });
    await f.seed('other-coach', { coachId: 'c2', publishTime: 3000 });
    const search = extra => f.api('getPlazaVideos', { keyword: '当前握杆问题', sortBy: 'latest', coachId: 'c1', ...extra });
    assert.deepEqual((await search({})).videos.map(v => v.videoId), ['newer', 'older']);
    assert.deepEqual((await search({ offset: 1, limit: 1 })).videos.map(v => v.videoId), ['older']);
    assert.deepEqual((await search({ sortBy: 'mostFavorited' })).videos.map(v => v.videoId), ['older', 'newer']);
    assert.equal((await f.api('getPlazaVideos', { keyword: '旧握杆名称' })).videos.length, 0);
    await f.admin('adminSaveQuestion', { questionId: 'q1', title: '改名后的问题', enabled: true });
    assert.equal((await search({})).videos.length, 0);
    assert.equal((await search({ keyword: '改名后的问题' })).videos.length, 2);
    await f.admin('adminSaveQuestion', { questionId: 'q1', title: '改名后的问题', enabled: false });
    assert.equal((await search({ keyword: '改名后的问题' })).videos.length, 0);
});

test('recommendation replay and watch history re-project enabled questions after canonical updates', async () => {
    const f = await fixture();
    await f.seed('v1');
    const viewer = { guestId: 'question-route-guest-000001' };
    const first = await f.api('getRecommendedFeed', { ...viewer, requestId: 'question-route-page' });
    assert.equal(first.success, true);
    assert.equal(first.videos[0].questions[0].title, '当前握杆问题');
    const recorded = await f.api('reportPlaybackEvents', { ...viewer, historyEpoch: first.historyEpoch,
        events: [{ eventId: 'question-first-frame', playbackSessionId: 'question-playback', videoId: 'v1', type: 'firstFrame', source: 'recommended' }] });
    assert.equal(recorded.success, true);
    await f.db.collection('plaza_questions').doc('q1').update({ enabled: false });
    const replay = await f.api('getRecommendedFeed', { ...viewer, requestId: 'question-route-page' });
    assert.deepEqual(replay.videos.map(v => v.videoId), first.videos.map(v => v.videoId));
    assert.deepEqual(replay.videos[0].questions, []);
    const history = await f.api('getWatchHistory', viewer);
    assert.equal(history.entries.length, 1);
    assert.deepEqual(history.entries[0].video.questions, []);
    await f.db.collection('plaza_questions').doc('q1').update({ enabled: true, title: '即时规范名称' });
    assert.equal((await f.api('getWatchHistory', viewer)).entries[0].video.questions[0].title, '即时规范名称');
});

test('legacy actor identity is constructed server-side and optional CAS conflicts do not overwrite relations', async () => {
    const f = await fixture();
    await f.seed('v1');
    const saved = await f.admin('adminSaveQuestion', { questionId: 'q1', title: '服务端保存', actor: { id: 'forged', role: 'editor' } });
    assert.equal(saved.success, true);
    assert.equal((await f.admin('adminSaveQuestion', { questionId: 'q1', title: '过期输入', expectedRevision: 0 })).success, false);
    assert.equal((await f.api('getQuestion', { questionId: 'q1' })).question.title, '服务端保存');
    assert.equal((await f.admin('adminSetVideoQuestions', { videoId: 'v1', questionIds: [], expectedRevision: 0 })).success, false);
    assert.equal((await f.api('getVideoDetail', { videoId: 'v1' })).video.questions[0].questionId, 'q1');
    const audit = await f.rows('plaza_content_changes');
    assert(audit.length > 0);
    assert(!JSON.stringify(audit).includes('forged'));
    assert(JSON.stringify(audit).includes('legacy-owner'));
});
