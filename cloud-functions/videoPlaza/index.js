/**
 * videoPlaza 云函数
 *
 * 视频广场功能服务
 * - 获取/管理公共授权教学视频
 * - 分类筛选和排序
 * - 点赞/收藏/评论
 * - 教练信息管理
 * - 播放计数
 */

const cloudbase = require('@cloudbase/node-sdk');
const crypto = require('crypto');
const https = require('https');
const nodemailer = require('nodemailer');

const productionEnv = process.env.PLAZA_PRODUCTION_ENV || '';
const databaseEnv = process.env.TCB_ENV || productionEnv;
const app = cloudbase.init(databaseEnv ? {env:databaseEnv} : {});

const db = app.database();
const _ = db.command;
const contactPolicy = require('./contactPolicy').createContactPolicy(db);
const publicMentions = require('./publicMentions').createPublicMentions(db, contactPolicy);
const publicVisibility = require('./publicSource');
const contentQuestions = require('./contentQuestions').createContentQuestions(db);
const contentMetadata = require('./contentMetadata');
const recommendation = require('./recommendationService').createRecommendationService(db, contactPolicy);
const RECOMMENDATION_COLLECTIONS = require('./recommendationService').COLLECTIONS;

const ADMIN_EMAIL = process.env.PLAZA_ADMIN_EMAIL || '';
const mailTransporter = process.env.MAIL_USER && process.env.MAIL_PASS && ADMIN_EMAIL ? nodemailer.createTransport({
    host: process.env.MAIL_HOST || 'smtp.163.com',
    port: 465, secure: true,
    auth: {user: process.env.MAIL_USER, pass: process.env.MAIL_PASS}
}) : null;

const COLLECTIONS = {
    VIDEOS: 'plaza_videos',
    COACHES: 'plaza_coaches',
    CATEGORIES: 'plaza_categories',
    LIKES: 'plaza_likes',
    FAVORITES: 'plaza_favorites',
    COMMENTS: 'plaza_comments',
    REPORTS: 'plaza_reports',
    CLIENT_ERRORS: 'plaza_client_errors',
    CLAIMS: 'plaza_claims',
    AUTO_FILL: 'plaza_auto_fill',
    TRACK_STYLE_CONFIG: 'plaza_track_style_config',
    APP_UPDATE_CONFIG: 'plaza_app_update_config',
    QUALITY_CANDIDATES: 'plaza_quality_candidates',
    QUESTIONS: 'plaza_questions',
    VIDEO_QUESTIONS: 'plaza_video_questions',
};

const AUTO_FILL_DOC_ID = 'config';
const AUTO_FILL_DEFAULTS = {
    publishIntervalHours: 4,
    videosPerRound: 1,
};

const CATEGORY_RANKING_DOC_ID = 'category_ranking_config';
const CATEGORY_RANKING_DEFAULTS = {
    manualWeightPct: 60,        // 人工权重占比 0..100（视频数量占比 = 100 - manualWeightPct）
    videoCountSaturation: 30,   // 视频数量对数饱和基准 K（达到 K 条时视频数量分达到 100）
    topParentLimit: 8,          // 找视频横滑栏最多展示前 N 个一级分类（0 表示不限）
    topSubcategoryLimit: 10,    // 教练主页横滑栏最多展示前 N 个二级分类（0 表示不限）
    minVideoCount: 1,           // 公开视频数低于该门槛不进入横滑栏排名
    minScore: 0,                // 综合得分低于该门槛不进入横滑栏排名
};

const TRACK_STYLE_CONFIG_DOC_ID = 'config';
const TRACK_STYLE_CONFIG_DEFAULTS = {
    version: '1.0.0',
    lastUpdated: '2026-06-18',
    defaultPresetName: '青蓝薄荷',
    defaultColorHex: '#55F3D8',
    defaultOpacity: 0.75,
    styleDefaults: {
        widthPct: 70,
        tailHalfLife: 70,
        speedLevel: 0.45,
        showDistance: false,
        totalDistance: 150,
        distanceUnit: 'yards',
    },
    renderTuning: {
        showOuterGlow: false,
        showBodyBand: true,
        showHighlightCore: true,
        bandAlphaMultiplier: 1.0,
        bodyAlphaBase: 0.10,
        bodyAlphaScale: 0.98,
        glowBlurMultiplier: 0.82,
        outerGlowMultiplier: 0.62,
        fillGlowMultiplier: 0.22,
        highlightWidthRatio: 0.50,
        highlightAlphaMax: 0.90,
        highlightWhiteLiftBase: 0.00,
        highlightWhiteLiftScale: 0.00,
        highlightStart: 0.00,
        highlightEnd: 0.96,
        highlightPeak: 0.35,
        highlightStrength: 1.6,
        widthTaperPower: 1.36,
        apexThinStrength: 0.60,
        apexThinRadius: 0.20,
        highlightFalloffPower: 0.82,
    },
    presets: [
        { name: '玫瑰荧光', gradientColors: ['#FF3F91', '#FF5FA8', '#FF8EC3'], glowBlur: 28, glowAlpha: 0.68, bandAlpha: 1.00 },
        { name: '杏橙荧光', gradientColors: ['#FF9C24', '#FFB742', '#FFD36B'], glowBlur: 28, glowAlpha: 0.66, bandAlpha: 1.00 },
        { name: '青蓝薄荷', gradientColors: ['#35DFC7', '#55F3D8', '#8FFFF0'], glowBlur: 30, glowAlpha: 0.70, bandAlpha: 1.00 },
        { name: '炭黑雾光', gradientColors: ['#404744', '#656E69', '#9AA39E'], glowBlur: 22, glowAlpha: 0.36, bandAlpha: 0.84 },
        { name: '热粉光束', gradientColors: ['#E54D91', '#FF63A3', '#FF8FC0'], glowBlur: 28, glowAlpha: 0.60, bandAlpha: 0.94 },
        { name: '荧光青柠', gradientColors: ['#A8DC32', '#C4F94C', '#E2FF83'], glowBlur: 28, glowAlpha: 0.60, bandAlpha: 0.94 },
        { name: '珍珠白', gradientColors: ['#C3CCC8', '#F0F6F3', '#FFFFFF'], glowBlur: 24, glowAlpha: 0.46, bandAlpha: 0.88 },
        { name: '薄荷绿光', gradientColors: ['#43E691', '#63F7AE', '#9AFFD0'], glowBlur: 30, glowAlpha: 0.68, bandAlpha: 1.00 },
        { name: '紫莓荧光', gradientColors: ['#A855F7', '#C084FC', '#F0ABFC'], glowBlur: 30, glowAlpha: 0.68, bandAlpha: 1.00 },
        { name: '湖蓝荧光', gradientColors: ['#21B7FF', '#4FD2FF', '#96ECFF'], glowBlur: 30, glowAlpha: 0.68, bandAlpha: 1.00 },
        { name: '珊瑚蜜桃', gradientColors: ['#FF5E72', '#FF7F6E', '#FFB083'], glowBlur: 28, glowAlpha: 0.64, bandAlpha: 1.00 },
        { name: '金柠荧光', gradientColors: ['#FFE143', '#DFFF4E', '#B9FF5A'], glowBlur: 30, glowAlpha: 0.66, bandAlpha: 1.00 },
    ],
};

const APP_UPDATE_CONFIG_DOC_IDS = { ios: 'ios', android: 'android' };
const APP_UPDATE_POLICY_DEFAULTS = {
    ios: {
        enabled: true,
        platform: 'ios',
        latestVersion: '2.6',
        minimumSupportedVersion: '2.5',
        title: '发现新版本',
        message: '更新后可获得更稳定的登录、Memo 同步和视频体验。',
        releaseNotes: '性能与稳定性优化',
        storeURL: 'https://apps.apple.com/cn/app/id6754036372',
        remindIntervalHours: 24,
        rolloutPercentage: 100,
        forceAfter: '',
        allowLocalAccess: true,
        lastUpdated: '2026-09-06T00:00:00.000Z',
    },
    android: {
        // 管理员明确启用前保持静默，避免默认值阻塞尚未进入 Play 正式轨道的安装包。
        enabled: false,
        platform: 'android',
        latestVersion: '2.5',
        minimumSupportedVersion: '2.5',
        title: '发现新版本',
        message: '更新后可获得更稳定的登录、Memo 同步和挥呗空间体验。',
        releaseNotes: '性能与稳定性优化',
        storeURL: 'https://play.google.com/store/apps/details?id=com.mygolfswing.app',
        remindIntervalHours: 24,
        rolloutPercentage: 100,
        forceAfter: '',
        allowLocalAccess: false,
        lastUpdated: '2026-09-24T00:00:00.000Z',
    },
};

// 管理员密钥只从云函数环境变量读取，避免被打包进代码或客户端。
const ADMIN_KEY = process.env.PLAZA_ADMIN_KEY || process.env.VIDEO_PLAZA_ADMIN_KEY || '';
const contentStaff = require('./contentStaff').createContentStaffService(db, { ownerSecret: ADMIN_KEY, authSecret:process.env.AUTH_TOKEN_SECRET || '' });
const contentWorkbench = require('./contentWorkbench').createContentWorkbench(db, contentStaff, {
    // Staff/VOD are deployment-wide: the trusted environment binds one tenant.
    youtubeOrgId: !!productionEnv && databaseEnv===productionEnv ? productionEnv :
        databaseEnv===process.env.PLAZA_YOUTUBE_STAGING_ENV ? process.env.PLAZA_YOUTUBE_ORG_ID : '',
    requireManagedYouTube:!!productionEnv && databaseEnv===productionEnv,
    automaticCatalogDiscovery:!!productionEnv && databaseEnv===productionEnv,
    independentImmediateRun:!!productionEnv && databaseEnv===productionEnv,
    linuxDiscoveryKey:process.env.PLAZA_DISCOVERY_OWNER==='linux' ? process.env.PLAZA_LINUX_DISCOVERY_KEY : '',
    workerKey: process.env.CONTENT_WORKBENCH_WORKER_KEY || ADMIN_KEY,
    uploadSignature: getVodUploadSignature,
    mediaInfo: ({fileId})=>getVodMediaInfo({fileId,preferOriginal:true}),
    uploadRecovery: require('./youtubeUploadRecovery').createUploadRecovery(vodRequest,{subAppId:process.env.VOD_SUB_APP_ID}),
    requestYoutubeCover,
    sendShortfall: sendDailyShortfall,
    uploadAvatar: require('./youtubeAvatar').createAvatarUploader(app,databaseEnv),
});

// 腾讯云 VOD API 凭证（在 CloudBase 控制台 -> 云函数 -> 环境变量中配置）
const VOD_SECRET_ID = process.env.VOD_SECRET_ID || '';
const VOD_SECRET_KEY = process.env.VOD_SECRET_KEY || '';

/**
 * 云函数入口
 */
exports.main = async (event, context) => {
    const nativeTimer = event && event.Type === 'Timer' &&
        !['body', 'headers', 'httpMethod', 'requestContext', 'path', 'rawPath', 'queryStringParameters']
            .some(key => Object.prototype.hasOwnProperty.call(event, key));
    if (nativeTimer && event.TriggerName === 'purgePlazaWatchHistory') {
        return recommendation.processMaintenance();
    }
    if (nativeTimer && event.TriggerName === 'retryPlazaMentions') {
        const [mentions,plan]=await Promise.allSettled([publicMentions.retryPending(),contentWorkbench.dailyTick()]);
        if(plan.status==='rejected')console.error('[DailyPlan] tick failed');
        if(mentions.status==='rejected')throw mentions.reason;
        return mentions.value;
    }
    let params;
    if (typeof event.body === 'string') {
        try {
            params = JSON.parse(event.body);
        } catch {
            params = event;
        }
    } else {
        params = event;
    }

    const { action, ...restParams } = params;
    console.log('[VideoPlaza] action=' + action);

    try {
        if (typeof action === 'string' && action.startsWith('contentWorkbench')) {
            if (action === 'contentWorkbenchAppSession') {
                await contentWorkbench.ensureCollections();
                return await contentStaff.issueAppSession({ event, authToken:restParams.authToken, sessionToken:restParams.sessionToken });
            }
            if (action === 'contentWorkbenchOwnerSession') {
                if (!ADMIN_KEY || restParams.adminKey !== ADMIN_KEY) {
                    return { success: false, code: 'STAFF_FORBIDDEN', error: '请先登录负责人管理后台' };
                }
                await contentWorkbench.ensureCollections();
                return await contentStaff.issueOwnerSession({ ownerSecret: ADMIN_KEY });
            }
            const headers = event.headers || {};
            const authHeader = Object.entries(headers).find(([key]) => key.toLowerCase() === 'authorization')?.[1] || '';
            const token = String(authHeader).replace(/^Bearer\s+/i, '') || restParams.contentToken;
            return await contentWorkbench.handle(action.slice('contentWorkbench'.length), restParams, token);
        }
        switch (action) {
            case 'initDatabase':
                return await initDatabase();
            case 'getPlazaVideos':
                return await projectPublicQuestionVideos(await getPlazaVideos(restParams));
            case 'getRecommendedFeed':
                return await projectPublicQuestionVideos(await recommendation.getRecommendedFeed(event, restParams));
            case 'reportPlaybackEvents':
                return await recommendation.reportPlaybackEvents(event, restParams);
            case 'getWatchHistory':
                return await projectPublicQuestionVideos(await recommendation.getWatchHistory(event, restParams));
            case 'clearWatchHistory':
                return await recommendation.clearWatchHistory(event, restParams);
            case 'getVideoDetail':
                return await projectPublicQuestionVideos(await getVideoDetail(restParams));
            case 'reportClientError':
                return await reportClientError(restParams);
            case 'listClientErrors':
                return await requireAdmin(restParams, listClientErrors);
            case 'getCoachProfile':
                return await getCoachProfile(restParams);
            case 'listQuestions':
                return await listQuestions(restParams);
            case 'getQuestion':
                return await getQuestion(restParams);
            case 'getCoachQuestions':
                return await getCoachQuestions(restParams);
            case 'adminSaveQuestion':
                return await requireAdmin(restParams, adminSaveQuestion);
            case 'adminSetVideoQuestions':
                return await requireAdmin(restParams, adminSetVideoQuestions);
            case 'likeVideo':
                return await likeVideo(restParams);
            case 'unlikeVideo':
                return await unlikeVideo(restParams);
            case 'favoriteVideo':
                return await favoriteVideo(restParams);
            case 'unfavoriteVideo':
                return await unfavoriteVideo(restParams);
            case 'getFavoriteVideos':
                return await projectPublicQuestionVideos(await getFavoriteVideos(restParams));
            case 'getComments':
                return await getComments(restParams);
            case 'getComment':
                return await getPublicComment(restParams);
            case 'addComment': {
                const auth = await contactPolicy.authenticate(event, params);
                if (!auth) return { success: false, code: 'SESSION_REQUIRED', error: '请登录后发表评论' };
                const result = await publicMentions.addComment({ ...restParams, userId: auth.userId,
                    userName: auth.user.nickname || '用户', userAvatar: auth.user.avatar || '' });
                if (!result.idempotent) await updateScore(restParams.videoId).catch(() => {});
                return result;
            }
            case 'reportComment':
                return await reportComment(restParams);
            case 'reportVideo':
                return await reportVideo(restParams);
            case 'claimVideo':
                return await claimVideo(restParams);
            case 'getCategories':
                return await getCategories();
            case 'getCategoryRankingConfig':
                return await getCategoryRankingConfig();
            case 'setCategoryRankingConfig':
                return await requireAdmin(restParams, setCategoryRankingConfig);
            case 'getCoaches':
                return await getCoaches();
            case 'getAutoFillConfig':
                return await getAutoFillConfig();
            case 'setAutoFillConfig':
                return await requireAdmin(restParams, setAutoFillConfig);
            case 'getTrackStyleConfig':
                return await getTrackStyleConfig();
            case 'setTrackStyleConfig':
                return await requireAdmin(restParams, setTrackStyleConfig);
            case 'getAppUpdatePolicy':
                return await getAppUpdatePolicy(restParams);
            case 'setAppUpdatePolicy':
                return await requireAdmin(restParams, setAppUpdatePolicy);
            case 'incrementViewCount':
                return await incrementViewCount(restParams);
            case 'adminAddVideo':
            case 'addVideo':
                return await requireAdmin(restParams, addVideo);
            case 'addQualityCandidate':
                return await requireAdmin(restParams, addQualityCandidate);
            case 'getVodUploadSignature':
                return await requireAdmin(restParams, () => getVodUploadSignature());
            case 'uploadVideo':
                return await requireAdmin(restParams, uploadVideo);
            case 'testApplyUpload':
                return await requireAdmin(restParams, testApplyUpload);
            case 'addCoach':
                return await requireAdmin(restParams, addCoach);
            case 'getCoachesByCategory':
                return await getCoachesByCategory(restParams);

            // ===== VOD 元数据查询 =====
            case 'getVodMediaInfo':
                return await requireAdmin(restParams, getVodMediaInfo);

            // ===== 管理后台接口（需要 adminKey） =====
            case 'adminAuth':
                return adminAuth(restParams);
            case 'adminListVideos':
                return await requireAdmin(restParams, adminListVideos);
            case 'adminUpdateVideo':
            case 'updateVideo':
                return await requireAdmin(restParams, updateVideo);
            case 'deleteVideo':
                return await requireAdmin(restParams, deleteVideo);
            case 'adminListCoaches':
                return await requireAdmin(restParams, adminListCoaches);
            case 'updateCoach':
                return await requireAdmin(restParams, updateCoach);
            case 'deleteCoach':
                return await requireAdmin(restParams, deleteCoach);
            case 'uploadCoachImage':
                return await requireAdmin(restParams, uploadCoachImage);
            case 'rebuildSearchIndex':
                return await requireAdmin(restParams, rebuildSearchIndex);
            case 'addCategory':
                return await requireAdmin(restParams, addCategory);
            case 'updateCategory':
                return await requireAdmin(restParams, updateCategory);
            case 'deleteCategory':
                return await requireAdmin(restParams, deleteCategory);
            case 'migrateAddNewFields':
                return await requireAdmin(restParams, migrateAddNewFields);
            case 'migrateBackfillVodFileIds':
                return await requireAdmin(restParams, migrateBackfillVodFileIds);
            case 'batchDeleteVideos':
                return await requireAdmin(restParams, batchDeleteVideos);
            case 'batchFillCovers':
                return await requireAdmin(restParams, batchFillCovers);
            case 'getDataHealthReport':
                return await requireAdmin(restParams, getDataHealthReport);
            default:
                return { success: false, error: 'Unknown action: ' + action };
        }
    } catch (error) {
        console.error('[VideoPlaza] Error:', error);
        return {
            success: false,
            code: error.code || 'INTERNAL_ERROR',
            error: error.message || '服务器内部错误',
            ...(error.historyEpoch ? { historyEpoch: error.historyEpoch } : {}),
            ...(error.invalidEventId ? { invalidEventId: error.invalidEventId } : {}),
            ...(error.sessionId ? { sessionId: error.sessionId } : {}),
            ...(error.retryable ? { retryable: true } : {})
        };
    }
};

// Public video paths share one canonical question projection, including retained
// recommendation/history pages. Never expose disabled or orphaned cached labels.
async function projectPublicQuestionVideos(result) {
    if (!result || result.success === false) return result;
    const projected = { ...result };
    if (Array.isArray(result.videos)) projected.videos = await contentQuestions.projectPublicVideos(result.videos);
    if (result.video && typeof result.video === 'object') {
        [projected.video] = await contentQuestions.projectPublicVideos([result.video]);
    }
    if (Array.isArray(result.entries)) {
        const sources = result.entries.filter(entry => entry && entry.video).map(entry => entry.video);
        const videos = await contentQuestions.projectPublicVideos(sources);
        let index = 0;
        projected.entries = result.entries.map(entry => entry && entry.video ? { ...entry, video: videos[index++] } : entry);
    }
    return projected;
}

// ============================================================
// 数据库初始化
// ============================================================

async function initDatabase() {
    const collections = [...new Set([...Object.values(COLLECTIONS), ...Object.values(RECOMMENDATION_COLLECTIONS)])];
    const results = [];

    for (const name of collections) {
        try {
            await db.createCollection(name);
            results.push({ collection: name, status: 'created' });
        } catch (e) {
            if (e.code === 'DATABASE_COLLECTION_EXIST') {
                results.push({ collection: name, status: 'already_exists' });
            } else {
                results.push({ collection: name, status: 'error', error: e.message });
            }
        }
    }

    return { success: true, results };
}

// ============================================================
// 视频列表
// ============================================================

function roundScore(value) {
    return Math.round(value * 10) / 10;
}

function getVideoCategoryRank(video, categoryMap = {}) {
    const ranks = [video.categoryId, video.parentCategoryId]
        .map(id => Number(categoryMap[id]?.sortOrder))
        .filter(rank => Number.isFinite(rank) && rank > 0);
    return ranks.length ? Math.min(...ranks) : 99;
}

function categoryImportanceBoost(video, categoryMap = {}) {
    const rank = getVideoCategoryRank(video, categoryMap);
    if (rank <= 1) return 36;
    if (rank <= 2) return 32;
    if (rank <= 3) return 28;
    if (rank <= 5) return 22;
    if (rank <= 10) return 14;
    if (rank <= 20) return 8;
    return 0;
}

function qualityBoost(video) {
    const qualityScore = Number(video.qualityReview?.qualityScore);
    if (!Number.isFinite(qualityScore)) return 0;
    return Math.min(30, Math.max(0, (qualityScore - 60) * 0.85));
}

function freshnessBoost(video) {
    const originalTime = video.sourcePublishTime || video.publishTime;
    const publishMs = originalTime ? new Date(originalTime).getTime() : 0;
    const ageDays = publishMs ? Math.max(0, (Date.now() - publishMs) / 86400000) : 30;
    return Math.max(0, 18 - Math.min(ageDays, 30) * 0.6);
}

function feedbackBoost(video) {
    const stats = video.stats || {};
    const likes = Math.max(0, Number(stats.likes || 0));
    const favorites = Math.max(0, Number(stats.favorites || 0));
    const comments = Math.max(0, Number(stats.comments || 0));
    const views = Math.max(0, Math.min(Number(stats.views || 0), 1000));
    const raw =
        Math.log1p(likes) * 4 +
        Math.log1p(favorites) * 10 +
        Math.log1p(comments) * 8 +
        Math.log1p(views) * 1.2;
    return Math.min(65, raw);
}

function computeRankingScore(video, categoryMap = {}) {
    const sourceTrust = Math.min(60, Math.max(0, Number(video.baseWeight ?? 10)) * 0.45);
    const categoryBoost = categoryImportanceBoost(video, categoryMap);
    const quality = qualityBoost(video);
    const freshness = freshnessBoost(video);
    const feedback = feedbackBoost(video);
    const relevance = contentRelevanceAdjustment(video);
    const score = sourceTrust + categoryBoost + quality + freshness + feedback + relevance;
    const categoryRank = getVideoCategoryRank(video, categoryMap);
    return {
        score: roundScore(score),
        breakdown: {
            sourceTrust: roundScore(sourceTrust),
            categoryBoost: roundScore(categoryBoost),
            categoryRank,
            qualityBoost: roundScore(quality),
            freshnessBoost: roundScore(freshness),
            feedbackBoost: roundScore(feedback),
            relevanceAdjustment: roundScore(relevance)
        }
    };
}

function computeColdStartScore(video, categoryMap = {}) {
    return computeRankingScore(video, categoryMap).score;
}

function contentRelevanceAdjustment(video) {
    const blob = [
        video.title || '',
        video.description || '',
        ...(video.tags || []),
        video.categoryId || '',
        video.parentCategoryId || ''
    ].join(' ').toLowerCase();
    const golfTerms = [
        '高尔夫', '挥杆', '小白球', '球杆', '一号木', '铁杆', '推杆', '短杆', '切杆', '沙坑',
        '下杆', '上杆', '站位', '握杆', '杆面', '杆头', '球场', 'golf', 'puregolf', 'swing',
        'putt', 'driver', 'iron', 'wedge', 'bunker', 'open'
    ];
    const hasGolfSignal = golfTerms.some(term => blob.includes(term));
    const isPending = video.categoryId === 'pending_subcategory' || video.parentCategoryId === 'pending_category';
    if (!hasGolfSignal) return isPending ? -70 : -45;
    return isPending ? -25 : 0;
}

async function fetchVideoPool(whereClause, maxCount = 500) {
    const pageSize = 100;
    const pool = [];
    for (let skip = 0; skip < maxCount; skip += pageSize) {
        const { data } = await db.collection(COLLECTIONS.VIDEOS)
            .where(whereClause)
            .orderBy('publishTime', 'desc')
            .skip(skip)
            .limit(Math.min(pageSize, maxCount - skip))
            .get();
        pool.push(...data);
        if (data.length < pageSize) break;
    }
    return pool;
}

async function fetchCategoryMap() {
    const { data: categories } = await db.collection(COLLECTIONS.CATEGORIES)
        .limit(1000)
        .get();
    const map = {};
    for (const category of categories) {
        map[category.id] = category;
    }
    return map;
}

async function getPlazaVideos({ categoryId, parentCategoryId, coachId, keyword, sortBy = 'popular', limit = 20, offset = 0, userId }) {
    const whereClause = { isAuthorized: true, deleted: _.neq(true) };

    if (parentCategoryId) {
        whereClause.parentCategoryId = parentCategoryId;
    } else if (categoryId) {
        whereClause.categoryId = categoryId;
    }
    if (coachId) {
        whereClause.coachId = coachId;
    }
    let query = db.collection(COLLECTIONS.VIDEOS).where(whereClause);
    let videos;

    if (keyword && keyword.trim()) {
        // Question names and enablement are canonical and may have changed since
        // the video's searchText cache was last written. Search the live projection.
        const found = await contentQuestions.publicSearchVideos({ keyword, categoryId, parentCategoryId, coachId });
        const pool = found.videos || [];
        if (sortBy === 'popular') {
            const categoryMap = await fetchCategoryMap();
            for (const video of pool) {
                const ranking = computeRankingScore(video, categoryMap);
                video.rankingScore = ranking.score;
                video.rankingBreakdown = ranking.breakdown;
            }
            pool.sort((a, b) => b.rankingScore - a.rankingScore || new Date(b.publishTime || 0) - new Date(a.publishTime || 0));
        } else if (sortBy === 'mostFavorited') {
            pool.sort((a, b) => Number(b.stats?.favorites || 0) - Number(a.stats?.favorites || 0) || new Date(b.publishTime || 0) - new Date(a.publishTime || 0));
        } else {
            pool.sort((a, b) => new Date(b.publishTime || 0) - new Date(a.publishTime || 0));
        }
        const start = Math.max(0, Number(offset) || 0), count = Math.max(1, Math.min(100, Number(limit) || 20));
        videos = pool.slice(start, start + count);
    } else if (sortBy === 'popular') {
        const poolSize = Math.max(100, Math.min(500, Number(offset) + Number(limit) + 80));
        const [pool, categoryMap] = await Promise.all([
            fetchVideoPool(whereClause, poolSize),
            fetchCategoryMap()
        ]);
        for (const video of pool) {
            const ranking = computeRankingScore(video, categoryMap);
            video.rankingScore = ranking.score;
            video.rankingBreakdown = ranking.breakdown;
        }
        videos = pool.filter(publicVisibility.isPublicVideo)
            .sort((a, b) => {
                const scoreDiff = b.rankingScore - a.rankingScore;
                if (scoreDiff !== 0) return scoreDiff;
                return new Date(b.publishTime || 0) - new Date(a.publishTime || 0);
            })
            .slice(Number(offset), Number(offset) + Number(limit));
    } else {
        let orderField = 'publishTime';
        let orderDir = 'desc';
        if (sortBy === 'mostFavorited') {
            orderField = 'stats.favorites';
        }
        // Apply visibility before public offsets; hidden rows must neither leak nor create short pages.
        const visible = [], target = Math.max(0, Number(offset) || 0) + Math.max(1, Math.min(100, Number(limit) || 20));
        for (let rawOffset = 0; visible.length < target; rawOffset += 100) {
            const { data } = await query.orderBy(orderField, orderDir).skip(rawOffset).limit(100).get();
            if (!Array.isArray(data)) throw new Error('视频列表读取失败');
            visible.push(...data.filter(publicVisibility.isPublicVideo));
            if (data.length < 100) break;
        }
        videos = visible.slice(Math.max(0, Number(offset) || 0), target);
    }

    // 如果用户已登录，附加点赞/收藏状态
    if (userId) {
        for (const video of videos) {
            const { data: likeData } = await db.collection(COLLECTIONS.LIKES)
                .where({ videoId: video.videoId, userId })
                .limit(1)
                .get();
            video.isLikedByMe = likeData.length > 0;

            const { data: favData } = await db.collection(COLLECTIONS.FAVORITES)
                .where({ videoId: video.videoId, userId })
                .limit(1)
                .get();
            video.isFavoritedByMe = favData.length > 0;
        }
    }

    return { success: true, videos };
}

// ============================================================
// 视频详情
// ============================================================

async function getVideoDetail({ videoId, userId }) {
    const { data } = await db.collection(COLLECTIONS.VIDEOS)
        .where({ videoId, deleted: _.neq(true) })
        .limit(1)
        .get();

    if (data.length === 0) {
        return { success: false, error: '视频不存在' };
    }

    const video = data[0];
    if (!publicVisibility.isPublicVideo(video)) {
        return { success: false, code: 'VIDEO_UNAVAILABLE', error: '该视频已不可用' };
    }

    if (userId) {
        const { data: likeData } = await db.collection(COLLECTIONS.LIKES)
            .where({ videoId, userId })
            .limit(1)
            .get();
        video.isLikedByMe = likeData.length > 0;

        const { data: favData } = await db.collection(COLLECTIONS.FAVORITES)
            .where({ videoId, userId })
            .limit(1)
            .get();
        video.isFavoritedByMe = favData.length > 0;
    }

    return { success: true, video };
}

function clipClientText(value, max) {
    const text = String(value || '').replace(/\s+/g, ' ').trim();
    return text.length > max ? text.slice(0, max) : text;
}

async function reportClientError(params) {
    const message = clipClientText(params.message, 300);
    if (!message) return { success: false, error: '缺少报错内容' };
    const doc = {
        createdAt: new Date(),
        screen: clipClientText(params.screen || 'feed', 40),
        message,
        detail: clipClientText(params.detail, 800),
        videoId: clipClientText(params.videoId, 80),
        title: clipClientText(params.title, 160),
        coachId: clipClientText(params.coachId, 80),
        url: clipClientText(params.url, 400),
        appVersion: clipClientText(params.appVersion, 40),
        systemVersion: clipClientText(params.systemVersion, 40),
        device: clipClientText(params.device, 80),
        userId: clipClientText(params.userId, 80),
        source: clipClientText(params.source, 40)
    };
    try {
        await db.collection(COLLECTIONS.CLIENT_ERRORS).add(doc);
    } catch (error) {
        const reason = String(error && (error.message || error));
        if (!/not exist|DATABASE_COLLECTION_NOT_EXIST|ResourceNotFound/i.test(reason)) throw error;
        await db.createCollection(COLLECTIONS.CLIENT_ERRORS);
        await db.collection(COLLECTIONS.CLIENT_ERRORS).add(doc);
    }
    return { success: true };
}

async function listClientErrors({ limit = 80 }) {
    const safeLimit = Math.min(200, Math.max(1, parseInt(limit, 10) || 80));
    let data = [];
    try {
        const result = await db.collection(COLLECTIONS.CLIENT_ERRORS)
            .orderBy('createdAt', 'desc')
            .limit(safeLimit)
            .get();
        data = result.data || [];
    } catch (error) {
        const message = String(error && (error.message || error));
        if (/not exist|DATABASE_COLLECTION_NOT_EXIST|ResourceNotFound/i.test(message)) {
            return { success: true, errors: [] };
        }
        const result = await db.collection(COLLECTIONS.CLIENT_ERRORS).limit(200).get();
        data = (result.data || [])
            .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt))
            .slice(0, safeLimit);
    }
    return {
        success: true,
        errors: data.map(item => ({
            ...item,
            createdAt: item.createdAt instanceof Date ? item.createdAt.toISOString() : item.createdAt
        }))
    };
}

// ============================================================
// 教练信息
// ============================================================

async function getCoachProfile({ coachId }) {
    // 先精确匹配
    let { data } = await db.collection(COLLECTIONS.COACHES)
        .where({ id: coachId })
        .limit(1)
        .get();

    // 精确匹配失败时，尝试忽略大小写匹配
    if (data.length === 0) {
        const result = await db.collection(COLLECTIONS.COACHES)
            .where({ id: db.RegExp({ regexp: `^${escapeRegExp(coachId)}$`, options: 'i' }) })
            .limit(1)
            .get();
        data = result.data;
    }

    if (data.length === 0) {
        return { success: false, error: '教练不存在' };
    }

    return { success: true, coach: data[0], questions: await coachQuestionSummary(data[0].id) };
}

// Legacy entry points intentionally delegate to the same canonical relation
// service as the content workbench. requireAdmin remains the caller's fence.
function legacyQuestionActor() {
    return { id: 'legacy-owner', role: 'owner', displayName: '负责人' };
}

async function listQuestions(params = {}) {
    const includeDisabled = !!ADMIN_KEY && params.adminKey === ADMIN_KEY && params.enabledOnly !== true;
    return contentQuestions.publicListQuestions({ includeDisabled });
}

async function adminSaveQuestion(params) {
    return contentQuestions.legacySaveQuestion(params, { actor: legacyQuestionActor() });
}

async function adminSetVideoQuestions(params) {
    return contentQuestions.legacySetVideoQuestions(params, { actor: legacyQuestionActor() });
}

async function coachQuestionSummary(coachId) {
    const result = await contentQuestions.publicCoachQuestions({ coachId });
    return result.questions || [];
}

async function getCoachQuestions(params) {
    return contentQuestions.publicCoachQuestions(params);
}

async function getQuestion(params) {
    return contentQuestions.publicGetQuestion(params);
}

// ============================================================
// 点赞
// ============================================================

async function likeVideo({ videoId, userId }) {
    const { data: existing } = await db.collection(COLLECTIONS.LIKES)
        .where({ videoId, userId })
        .limit(1)
        .get();

    if (existing.length > 0) {
        return { success: true, message: '已点赞' };
    }

    await db.collection(COLLECTIONS.LIKES).add({
        videoId,
        userId,
        createdAt: new Date()
    });

    await db.collection(COLLECTIONS.VIDEOS)
        .where({ videoId })
        .update({ 'stats.likes': _.inc(1) });

    await updateScore(videoId);
    return { success: true };
}

async function unlikeVideo({ videoId, userId }) {
    const { data: existing } = await db.collection(COLLECTIONS.LIKES)
        .where({ videoId, userId })
        .limit(1)
        .get();

    if (existing.length === 0) {
        return { success: true, message: '未点赞，无需取消' };
    }

    await db.collection(COLLECTIONS.LIKES)
        .where({ videoId, userId })
        .remove();

    await db.collection(COLLECTIONS.VIDEOS)
        .where({ videoId })
        .update({ 'stats.likes': _.inc(-1) });

    await updateScore(videoId);
    return { success: true };
}

// ============================================================
// 收藏
// ============================================================

async function favoriteVideo({ videoId, userId }) {
    const { data: existing } = await db.collection(COLLECTIONS.FAVORITES)
        .where({ videoId, userId })
        .limit(1)
        .get();

    if (existing.length > 0) {
        return { success: true, message: '已收藏' };
    }

    await db.collection(COLLECTIONS.FAVORITES).add({
        videoId,
        userId,
        createdAt: new Date()
    });

    await db.collection(COLLECTIONS.VIDEOS)
        .where({ videoId })
        .update({ 'stats.favorites': _.inc(1) });

    await updateScore(videoId);
    return { success: true };
}

async function unfavoriteVideo({ videoId, userId }) {
    const { data: existing } = await db.collection(COLLECTIONS.FAVORITES)
        .where({ videoId, userId })
        .limit(1)
        .get();

    if (existing.length === 0) {
        return { success: true, message: '未收藏，无需取消' };
    }

    await db.collection(COLLECTIONS.FAVORITES)
        .where({ videoId, userId })
        .remove();

    await db.collection(COLLECTIONS.VIDEOS)
        .where({ videoId })
        .update({ 'stats.favorites': _.inc(-1) });

    await updateScore(videoId);
    return { success: true };
}

async function getFavoriteVideos({ userId, limit = 20, offset = 0 }) {
    if (!userId) {
        return { success: false, error: '未登录' };
    }

    const safeLimit = Math.max(1, Math.min(Number(limit) || 20, 50));
    const safeOffset = Math.max(0, Number(offset) || 0);
    const { data: favorites } = await db.collection(COLLECTIONS.FAVORITES)
        .where({ userId })
        .orderBy('createdAt', 'desc')
        .skip(safeOffset)
        .limit(safeLimit)
        .get();

    const videoIds = favorites.map(item => item.videoId).filter(Boolean);
    if (videoIds.length === 0) {
        return { success: true, videos: [] };
    }

    const { data } = await db.collection(COLLECTIONS.VIDEOS)
        .where({
            videoId: _.in(videoIds),
            isAuthorized: true,
            deleted: _.neq(true)
        })
        .limit(videoIds.length)
        .get();

    const orderMap = new Map(videoIds.map((id, index) => [id, index]));
    const videos = data.filter(publicVisibility.isPublicVideo)
        .sort((a, b) => (orderMap.get(a.videoId) ?? 0) - (orderMap.get(b.videoId) ?? 0))
        .map(video => ({
            ...video,
            isFavoritedByMe: true
        }));

    for (const video of videos) {
        const { data: likeData } = await db.collection(COLLECTIONS.LIKES)
            .where({ videoId: video.videoId, userId })
            .limit(1)
            .get();
        video.isLikedByMe = likeData.length > 0;
    }

    return { success: true, videos };
}

// ============================================================
// 评论
// ============================================================

async function getPublicComment({ commentId, videoId }) {
    const result = await db.collection(COLLECTIONS.COMMENTS).where({ id: String(commentId), videoId: String(videoId) }).limit(1).get();
    const comment = (result.data || [])[0];
    const videoResult = await db.collection(COLLECTIONS.VIDEOS).where({ videoId: String(videoId) }).limit(1).get();
    if (!publicVisibility.isVisibleComment(comment) || !publicVisibility.isPublicVideo((videoResult.data || [])[0])) {
        return { success: false, code: 'SOURCE_UNAVAILABLE', error: '公开原文已不可用' };
    }
    return { success: true, comment };
}

async function getComments({ videoId, limit = 20, offset = 0 }) {
    const videoResult = await db.collection(COLLECTIONS.VIDEOS).where({ videoId: String(videoId) }).limit(1).get();
    if (!publicVisibility.isPublicVideo((videoResult.data || [])[0])) {
        return { success: false, code: 'VIDEO_UNAVAILABLE', error: '该视频已不可用' };
    }
    const { data: comments } = await db.collection(COLLECTIONS.COMMENTS)
        .where({ videoId, deleted: _.neq(true), status: _.nin(['deleted', 'blocked', 'hidden', 'removed', 'rejected']) })
        .orderBy('createdAt', 'desc')
        .skip(Math.max(0, Number(offset) || 0))
        .limit(Math.min(80, Math.max(1, Number(limit) || 20)))
        .get();
    return { success: true, comments: comments.filter(publicVisibility.isVisibleComment) };
}

// ============================================================
// 举报
// ============================================================

async function reportComment({ commentId, videoId, userId, reason }) {
    if (!commentId || !videoId || !userId) {
        return { success: false, error: '缺少必要参数' };
    }

    const { data: existing } = await db.collection(COLLECTIONS.REPORTS)
        .where({ commentId, userId })
        .limit(1)
        .get();

    if (existing.length > 0) {
        return { success: true, message: '已举报，请勿重复提交' };
    }

    await db.collection(COLLECTIONS.REPORTS).add({
        reportId: generateUUID(),
        commentId,
        videoId,
        userId,
        reason: reason || '用户举报',
        status: 'pending',
        createdAt: new Date()
    });

    return { success: true, message: '举报已提交' };
}

async function reportVideo({ videoId, userId, reason, reasonText, detail, priority }) {
    if (!videoId || !userId || !reason) {
        return { success: false, error: '缺少必要参数' };
    }

    try {
        const { data: existing } = await db.collection(COLLECTIONS.REPORTS)
            .where({ videoId: videoId, userId: userId })
            .limit(1)
            .get();

        if (existing.length > 0 && existing[0].type === 'video') {
            return { success: true, message: '已举报，请勿重复提交' };
        }

        await db.collection(COLLECTIONS.REPORTS).add({
            reportId: generateUUID(),
            type: 'video',
            videoId: videoId,
            userId: userId,
            reason: reason,
            reasonText: reasonText || '',
            detail: detail || '',
            priority: priority || 1,
            status: 'pending',
            createdAt: new Date()
        });

        let emailResult = null;
        try {
            emailResult = await sendReportNotification({ videoId, userId, reason, reasonText, detail, priority });
        } catch (mailErr) {
            emailResult = { sent: false, error: mailErr.message };
        }

        return { success: true, message: '举报已提交', _debug_email: emailResult };
    } catch (e) {
        console.error('reportVideo error:', e);
        return { success: false, error: e.message || '举报失败' };
    }
}

// ============================================================
// 内容认领
// ============================================================

async function claimVideo({ videoId, userId, claimType, contactInfo, platformLink, detail }) {
    if (!videoId || !userId || !claimType || !contactInfo) {
        return { success: false, error: '缺少必要参数' };
    }

    try {
        const { data: existing } = await db.collection(COLLECTIONS.CLAIMS)
            .where({ videoId, userId })
            .limit(1)
            .get();

        if (existing.length > 0) {
            return { success: true, message: '您已提交过认领申请，请耐心等待处理' };
        }

        await db.collection(COLLECTIONS.CLAIMS).add({
            claimId: generateUUID(),
            videoId,
            userId,
            claimType,
            contactInfo,
            platformLink: platformLink || '',
            detail: detail || '',
            status: 'pending',
            createdAt: new Date()
        });

        let emailResult = null;
        try {
            emailResult = await sendClaimNotification({ videoId, userId, claimType, contactInfo, platformLink, detail });
        } catch (mailErr) {
            emailResult = { sent: false, error: mailErr.message };
        }

        return { success: true, message: '认领申请已提交', _debug_email: emailResult };
    } catch (e) {
        console.error('claimVideo error:', e);
        return { success: false, error: e.message || '认领失败' };
    }
}

async function sendClaimNotification({ videoId, userId, claimType, contactInfo, platformLink, detail }) {
    const claimTypeMap = {
        'creator': '视频创作者',
        'copyright_owner': '版权方',
        'coach_self': '教练本人'
    };

    const user = await getUserInfo(userId);
    const nickname = user?.nickname || user?.username || '未知';
    const phone = user?.phone || '未绑定';

    const time = new Date().toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' });
    const subject = `[挥杯App] 内容认领申请 - ${claimTypeMap[claimType] || claimType}`;
    const html = `
        <div style="font-family: -apple-system, sans-serif; max-width: 600px; margin: 0 auto; padding: 20px;">
            <h2 style="color: #3b82f6; border-bottom: 2px solid #3b82f6; padding-bottom: 10px;">新内容认领申请</h2>
            <table style="width: 100%; border-collapse: collapse; margin-top: 15px;">
                <tr><td style="padding: 8px; font-weight: bold; color: #555; width: 100px;">认领身份</td><td style="padding: 8px; color: #3b82f6; font-weight: bold;">${claimTypeMap[claimType] || claimType}</td></tr>
                <tr style="background: #f9f9f9;"><td style="padding: 8px; font-weight: bold; color: #555;">联系方式</td><td style="padding: 8px; font-weight: bold; color: #e67e22;">${contactInfo}</td></tr>
                <tr><td style="padding: 8px; font-weight: bold; color: #555;">平台链接</td><td style="padding: 8px;">${platformLink || '-'}</td></tr>
                <tr style="background: #f9f9f9;"><td style="padding: 8px; font-weight: bold; color: #555;">补充说明</td><td style="padding: 8px;">${detail || '-'}</td></tr>
                <tr><td style="padding: 8px; font-weight: bold; color: #555;">视频ID</td><td style="padding: 8px; font-size: 12px;">${videoId}</td></tr>
            </table>
            <h3 style="color: #333; margin-top: 20px; border-bottom: 1px solid #ddd; padding-bottom: 8px;">申请用户信息</h3>
            <table style="width: 100%; border-collapse: collapse;">
                <tr><td style="padding: 8px; font-weight: bold; color: #555; width: 100px;">昵称</td><td style="padding: 8px;">${nickname}</td></tr>
                <tr style="background: #f9f9f9;"><td style="padding: 8px; font-weight: bold; color: #555;">手机号</td><td style="padding: 8px;">${phone}</td></tr>
                <tr><td style="padding: 8px; font-weight: bold; color: #555;">用户ID</td><td style="padding: 8px; font-size: 12px;">${userId}</td></tr>
            </table>
            <p style="color: #999; font-size: 12px; margin-top: 20px;">此邮件由挥杯App系统自动发送 · ${time}</p>
        </div>
    `;
    return await sendAdminNotification(subject, html);
}

// ============================================================
// 分类
// ============================================================

function dedupeCategoriesById(categories) {
    const seen = new Set();
    const unique = [];
    for (const category of categories || []) {
        const id = category && typeof category.id === 'string' ? category.id.trim() : '';
        if (!id || seen.has(id)) continue;
        seen.add(id);
        unique.push(category);
    }
    return unique;
}

function clampCategoryRankingConfig(raw = {}) {
    const num = (v, fallback, min, max) => {
        const n = Number(v);
        if (!Number.isFinite(n)) return fallback;
        return Math.min(max, Math.max(min, n));
    };
    return {
        manualWeightPct: Math.round(num(raw.manualWeightPct, CATEGORY_RANKING_DEFAULTS.manualWeightPct, 0, 100)),
        videoCountSaturation: Math.round(num(raw.videoCountSaturation, CATEGORY_RANKING_DEFAULTS.videoCountSaturation, 3, 500)),
        topParentLimit: Math.round(num(raw.topParentLimit, CATEGORY_RANKING_DEFAULTS.topParentLimit, 0, 100)),
        topSubcategoryLimit: Math.round(num(raw.topSubcategoryLimit, CATEGORY_RANKING_DEFAULTS.topSubcategoryLimit, 0, 100)),
        minVideoCount: Math.round(num(raw.minVideoCount, CATEGORY_RANKING_DEFAULTS.minVideoCount, 0, 500)),
        minScore: Math.round(num(raw.minScore, CATEGORY_RANKING_DEFAULTS.minScore, 0, 100) * 10) / 10,
    };
}

async function readCategoryRankingConfig() {
    try {
        const { data } = await db.collection(COLLECTIONS.AUTO_FILL).doc(CATEGORY_RANKING_DOC_ID).get();
        const doc = Array.isArray(data) && data.length ? data[0] : null;
        return clampCategoryRankingConfig({ ...CATEGORY_RANKING_DEFAULTS, ...(doc || {}) });
    } catch (e) {
        return clampCategoryRankingConfig(CATEGORY_RANKING_DEFAULTS);
    }
}

async function getCategoryRankingConfig() {
    return { success: true, config: await readCategoryRankingConfig() };
}

async function setCategoryRankingConfig(params) {
    const existing = await readCategoryRankingConfig();
    const next = clampCategoryRankingConfig({ ...existing, ...params });
    await db.collection(COLLECTIONS.AUTO_FILL).doc(CATEGORY_RANKING_DOC_ID).set({
        ...next,
        updatedAt: new Date(),
    });
    return { success: true, config: next };
}

function categoryManualWeightScore(sortOrder) {
    const rank = Number(sortOrder);
    if (!Number.isFinite(rank) || rank <= 0) return 0;
    if (rank <= 1) return 100;
    if (rank <= 2) return 88;
    if (rank <= 3) return 76;
    if (rank <= 5) return 62;
    if (rank <= 10) return 42;
    if (rank <= 20) return 24;
    if (rank <= 50) return 10;
    return 0;
}

function categoryVideoCountScore(videoCount, saturation) {
    const count = Math.max(0, Number(videoCount) || 0);
    if (count <= 0) return 0;
    const k = Math.max(1, Number(saturation) || 30);
    return Math.min(100, (Math.log1p(count) / Math.log1p(k)) * 100);
}

function scoreCategoryEntry(category, videoCount, config) {
    const manualScore = roundScore(categoryManualWeightScore(category.sortOrder));
    const videoCountScore = roundScore(categoryVideoCountScore(videoCount, config.videoCountSaturation));
    const manualRatio = config.manualWeightPct / 100;
    const videoRatio = 1 - manualRatio;
    const rankingScore = roundScore(manualScore * manualRatio + videoCountScore * videoRatio);
    return { manualScore, videoCountScore, rankingScore };
}

async function fetchAllCategoryDocs() {
    const all = [];
    const pageSize = 100;
    for (let offset = 0; offset < 1000; offset += pageSize) {
        const { data } = await db.collection(COLLECTIONS.CATEGORIES)
            .orderBy('sortOrder', 'asc')
            .skip(offset)
            .limit(pageSize)
            .get();
        if (!Array.isArray(data) || data.length === 0) break;
        all.push(...data);
        if (data.length < pageSize) break;
    }
    return dedupeCategoriesById(all);
}

async function fetchPublicVideoCountsByCategory(categories) {
    const parentOf = new Map();
    for (const c of categories) {
        if (c && c.id && c.parentId) parentOf.set(c.id, c.parentId);
    }
    const counts = new Map();
    const bump = (id) => {
        if (!id) return;
        counts.set(id, (counts.get(id) || 0) + 1);
    };
    const pageSize = 500;
    for (let offset = 0; offset < 10000; offset += pageSize) {
        let query = db.collection(COLLECTIONS.VIDEOS)
            .where({ isAuthorized: true, deleted: _.neq(true) });
        if (typeof query.field === 'function') {
            query = query.field({
                categoryId: true,
                parentCategoryId: true,
                isAuthorized: true,
                deleted: true,
                blocked: true,
                isBlocked: true,
                status: true,
                moderationStatus: true,
                rightsStatus: true,
                qualityStatus: true,
                qualityReview: true,
                contentMetadata: true,
            });
        }
        const { data } = await query
            .skip(offset)
            .limit(pageSize)
            .get();
        if (!Array.isArray(data) || data.length === 0) break;
        for (const video of data) {
            if (!publicVisibility.isPublicVideo(video)) continue;
            const childId = typeof video.categoryId === 'string' ? video.categoryId.trim() : '';
            const explicitParentId = typeof video.parentCategoryId === 'string' ? video.parentCategoryId.trim() : '';
            const resolvedParentId = explicitParentId || (childId ? (parentOf.get(childId) || '') : '');
            if (childId) bump(childId);
            if (resolvedParentId && resolvedParentId !== childId) bump(resolvedParentId);
        }
        if (data.length < pageSize) break;
    }
    return counts;
}

function rankCategoryGroup(items, topLimit, config) {
    const visible = items.filter(c => !c.hiddenInApp);
    const ranked = visible
        .filter(c => !c.excludeFromRanking && c.videoCount >= config.minVideoCount && c.rankingScore >= config.minScore)
        .sort((a, b) =>
            (b.rankingScore - a.rankingScore) ||
            (b.videoCount - a.videoCount) ||
            ((a.sortOrder || 99) - (b.sortOrder || 99)) ||
            String(a.name || '').localeCompare(String(b.name || ''), 'zh-CN')
        );
    ranked.forEach((item, idx) => {
        item.displayRank = idx + 1;
        item.inTopStrip = topLimit === 0 || idx < topLimit;
    });
    const rankedIds = new Set(ranked.map(x => x.id));
    for (const item of items) {
        if (!rankedIds.has(item.id)) {
            item.displayRank = null;
            item.inTopStrip = false;
        }
    }
}

async function getCategories() {
    const [rawCategories, rankingConfig] = await Promise.all([
        fetchAllCategoryDocs(),
        readCategoryRankingConfig(),
    ]);
    let counts = new Map();
    try {
        counts = await fetchPublicVideoCountsByCategory(rawCategories);
    } catch (e) {
        console.warn('[VideoPlaza] getCategories video count fallback:', e.message);
    }

    const enriched = rawCategories.map(cat => {
        const videoCount = counts.get(cat.id) || 0;
        const hiddenInApp = Boolean(cat.hiddenInApp);
        const excludeFromRanking = Boolean(cat.excludeFromRanking);
        const scores = scoreCategoryEntry(cat, videoCount, rankingConfig);
        return {
            ...cat,
            hiddenInApp,
            excludeFromRanking,
            videoCount,
            manualScore: scores.manualScore,
            videoCountScore: scores.videoCountScore,
            rankingScore: scores.rankingScore,
            displayRank: null,
            inTopStrip: false,
        };
    });

    const parents = enriched.filter(c => !c.parentId || c.parentId === '');
    const children = enriched.filter(c => c.parentId && c.parentId !== '');
    rankCategoryGroup(parents, rankingConfig.topParentLimit, rankingConfig);
    rankCategoryGroup(children, rankingConfig.topSubcategoryLimit, rankingConfig);

    return { success: true, categories: enriched, rankingConfig };
}

async function getCoaches() {
    const { data: coaches } = await db.collection(COLLECTIONS.COACHES)
        .field({
            id: true,
            name: true,
            douyinId: true,
            tier: true,
            avatarURL: true,
            badges: true,
            externalLinks: true,
            autoFillEnabled: true,
        })
        .limit(200)
        .get();

    return { success: true, coaches };
}

// ============================================================
// 自动抓取脚本配置（单文档 plaza_auto_fill / config）
// ============================================================

function clampAutoFillConfig(raw) {
    const h = Number(raw && raw.publishIntervalHours);
    const v = Number(raw && raw.videosPerRound);
    return {
        publishIntervalHours: Math.min(168, Math.max(1, Number.isFinite(h) ? h : AUTO_FILL_DEFAULTS.publishIntervalHours)),
        videosPerRound: Math.min(20, Math.max(1, Number.isFinite(v) ? v : AUTO_FILL_DEFAULTS.videosPerRound)),
    };
}

async function getAutoFillConfig() {
    try {
        const { data } = await db.collection(COLLECTIONS.AUTO_FILL).doc(AUTO_FILL_DOC_ID).get();
        const doc = Array.isArray(data) && data.length ? data[0] : null;
        const merged = { ...AUTO_FILL_DEFAULTS, ...(doc || {}) };
        return { success: true, config: clampAutoFillConfig(merged) };
    } catch (e) {
        console.warn('[VideoPlaza] getAutoFillConfig fallback:', e.message);
        return { success: true, config: clampAutoFillConfig(AUTO_FILL_DEFAULTS) };
    }
}

async function setAutoFillConfig(params) {
    const { publishIntervalHours, videosPerRound } = params;
    if (publishIntervalHours === undefined && videosPerRound === undefined) {
        return { success: false, error: '请提供 publishIntervalHours 或 videosPerRound' };
    }

    let existing = {};
    try {
        const { data } = await db.collection(COLLECTIONS.AUTO_FILL).doc(AUTO_FILL_DOC_ID).get();
        if (Array.isArray(data) && data.length) {
            existing = data[0];
        }
    } catch (e) {
        /* empty */
    }

    const next = clampAutoFillConfig({ ...AUTO_FILL_DEFAULTS, ...existing });
    if (publishIntervalHours !== undefined) {
        const h = parseInt(publishIntervalHours, 10);
        if (Number.isFinite(h)) {
            next.publishIntervalHours = Math.min(168, Math.max(1, h));
        }
    }
    if (videosPerRound !== undefined) {
        const v = parseInt(videosPerRound, 10);
        if (Number.isFinite(v)) {
            next.videosPerRound = Math.min(20, Math.max(1, v));
        }
    }

    await db.collection(COLLECTIONS.AUTO_FILL).doc(AUTO_FILL_DOC_ID).set({
        ...next,
        updatedAt: new Date(),
    });

    return { success: true, config: next };
}

// ============================================================
// GolfCam 轨迹颜色/参数云端配置
// ============================================================

function clampNumber(value, min, max, fallback) {
    const n = Number(value);
    if (!Number.isFinite(n)) return fallback;
    return Math.min(max, Math.max(min, n));
}

function normalizeHexColor(value, fallback = '#55F3D8') {
    const raw = String(value || '').trim();
    if (/^#[0-9a-fA-F]{6}$/.test(raw)) return raw.toUpperCase();
    if (/^[0-9a-fA-F]{6}$/.test(raw)) return ('#' + raw).toUpperCase();
    return fallback;
}

function sanitizeTrackPreset(raw, fallbackIndex) {
    const fallback = TRACK_STYLE_CONFIG_DEFAULTS.presets[fallbackIndex % TRACK_STYLE_CONFIG_DEFAULTS.presets.length];
    const source = raw || fallback;
    const colors = Array.isArray(source.gradientColors) && source.gradientColors.length
        ? source.gradientColors
        : fallback.gradientColors;
    return {
        name: String(source.name || fallback.name || `颜色 ${fallbackIndex + 1}`).trim(),
        gradientColors: colors.slice(0, 5).map((c, idx) => normalizeHexColor(c, fallback.gradientColors[idx % fallback.gradientColors.length])),
        glowBlur: clampNumber(source.glowBlur, 0, 80, fallback.glowBlur),
        glowAlpha: clampNumber(source.glowAlpha, 0, 1, fallback.glowAlpha),
        bandAlpha: clampNumber(source.bandAlpha, 0, 1, fallback.bandAlpha),
    };
}

function sanitizeTrackStyleConfig(raw) {
    const source = raw || {};
    const defaults = TRACK_STYLE_CONFIG_DEFAULTS;
    const styleSource = source.styleDefaults || {};
    const tuningSource = source.renderTuning || {};
    const presetsSource = Array.isArray(source.presets) && source.presets.length ? source.presets : defaults.presets;

    const config = {
        version: String(source.version || defaults.version),
        lastUpdated: source.lastUpdated || new Date().toISOString(),
        defaultPresetName: String(source.defaultPresetName || defaults.defaultPresetName),
        defaultColorHex: normalizeHexColor(source.defaultColorHex, defaults.defaultColorHex),
        defaultOpacity: clampNumber(source.defaultOpacity, 0, 1, defaults.defaultOpacity),
        styleDefaults: {
            widthPct: clampNumber(styleSource.widthPct, 5, 160, defaults.styleDefaults.widthPct),
            tailHalfLife: clampNumber(styleSource.tailHalfLife, 5, 100, defaults.styleDefaults.tailHalfLife),
            speedLevel: clampNumber(styleSource.speedLevel, 0.15, 0.75, defaults.styleDefaults.speedLevel),
            showDistance: Boolean(styleSource.showDistance ?? defaults.styleDefaults.showDistance),
            totalDistance: clampNumber(styleSource.totalDistance, 0, 1000, defaults.styleDefaults.totalDistance),
            distanceUnit: styleSource.distanceUnit === 'meters' ? 'meters' : 'yards',
        },
        renderTuning: {
            showOuterGlow: Boolean(tuningSource.showOuterGlow ?? defaults.renderTuning.showOuterGlow),
            showBodyBand: Boolean(tuningSource.showBodyBand ?? defaults.renderTuning.showBodyBand),
            showHighlightCore: Boolean(tuningSource.showHighlightCore ?? defaults.renderTuning.showHighlightCore),
            bandAlphaMultiplier: clampNumber(tuningSource.bandAlphaMultiplier, 0, 1.4, defaults.renderTuning.bandAlphaMultiplier),
            bodyAlphaBase: clampNumber(tuningSource.bodyAlphaBase, 0, 0.16, defaults.renderTuning.bodyAlphaBase),
            bodyAlphaScale: clampNumber(tuningSource.bodyAlphaScale, 0.5, 1.2, defaults.renderTuning.bodyAlphaScale),
            glowBlurMultiplier: clampNumber(tuningSource.glowBlurMultiplier, 0.25, 1.2, defaults.renderTuning.glowBlurMultiplier),
            outerGlowMultiplier: clampNumber(tuningSource.outerGlowMultiplier, 0.2, 1.0, defaults.renderTuning.outerGlowMultiplier),
            fillGlowMultiplier: clampNumber(tuningSource.fillGlowMultiplier, 0.08, 0.45, defaults.renderTuning.fillGlowMultiplier),
            highlightWidthRatio: clampNumber(tuningSource.highlightWidthRatio, 0.3, 0.85, defaults.renderTuning.highlightWidthRatio),
            highlightAlphaMax: clampNumber(tuningSource.highlightAlphaMax, 0, 0.9, defaults.renderTuning.highlightAlphaMax),
            highlightWhiteLiftBase: 0,
            highlightWhiteLiftScale: 0,
            highlightStart: clampNumber(tuningSource.highlightStart, 0, 0.9, defaults.renderTuning.highlightStart),
            highlightEnd: clampNumber(tuningSource.highlightEnd, 0.05, 1, defaults.renderTuning.highlightEnd),
            highlightPeak: clampNumber(tuningSource.highlightPeak, 0, 1, defaults.renderTuning.highlightPeak),
            highlightStrength: clampNumber(tuningSource.highlightStrength, 0, 1.6, defaults.renderTuning.highlightStrength),
            widthTaperPower: clampNumber(tuningSource.widthTaperPower, 0.7, 2.2, defaults.renderTuning.widthTaperPower),
            apexThinStrength: clampNumber(tuningSource.apexThinStrength, 0, 0.85, defaults.renderTuning.apexThinStrength),
            apexThinRadius: clampNumber(tuningSource.apexThinRadius, 0.04, 0.35, defaults.renderTuning.apexThinRadius),
            highlightFalloffPower: clampNumber(tuningSource.highlightFalloffPower, 0.45, 1.8, defaults.renderTuning.highlightFalloffPower),
        },
        presets: presetsSource.slice(0, 24).map((preset, index) => sanitizeTrackPreset(preset, index)),
    };

    if (config.renderTuning.highlightEnd <= config.renderTuning.highlightStart + 0.05) {
        config.renderTuning.highlightEnd = Math.min(1, config.renderTuning.highlightStart + 0.05);
    }
    config.renderTuning.highlightPeak = clampNumber(
        config.renderTuning.highlightPeak,
        config.renderTuning.highlightStart,
        config.renderTuning.highlightEnd,
        defaults.renderTuning.highlightPeak
    );

    if (!config.presets.some(preset => preset.name === config.defaultPresetName)) {
        config.defaultPresetName = config.presets[0]?.name || defaults.defaultPresetName;
    }

    return config;
}

async function getTrackStyleConfig() {
    try {
        const { data } = await db.collection(COLLECTIONS.TRACK_STYLE_CONFIG).doc(TRACK_STYLE_CONFIG_DOC_ID).get();
        const doc = Array.isArray(data) && data.length ? data[0] : null;
        return { success: true, config: sanitizeTrackStyleConfig({ ...TRACK_STYLE_CONFIG_DEFAULTS, ...(doc || {}) }) };
    } catch (e) {
        console.warn('[VideoPlaza] getTrackStyleConfig fallback:', e.message);
        return { success: true, config: sanitizeTrackStyleConfig(TRACK_STYLE_CONFIG_DEFAULTS) };
    }
}

async function setTrackStyleConfig(params) {
    const configPayload = params.config || params;
    const config = sanitizeTrackStyleConfig({
        ...TRACK_STYLE_CONFIG_DEFAULTS,
        ...configPayload,
        version: configPayload.version || String(Date.now()),
        lastUpdated: new Date().toISOString(),
    });

    await db.collection(COLLECTIONS.TRACK_STYLE_CONFIG).doc(TRACK_STYLE_CONFIG_DOC_ID).set({
        ...config,
        updatedAt: new Date(),
    });

    return { success: true, config };
}

// ============================================================
// App 版本更新策略（plaza_app_update_config / ios 与 android）
// ============================================================

function normalizeAppUpdatePlatform(value) {
    return String(value || '').trim().toLowerCase() === 'android' ? 'android' : 'ios';
}

function normalizeAppVersion(value, fallback) {
    const raw = String(value || '').trim();
    return /^\d+(?:\.\d+){0,3}$/.test(raw) ? raw : fallback;
}

function compareAppVersions(left, right) {
    const a = String(left || '').split('.').map(part => parseInt(part, 10) || 0);
    const b = String(right || '').split('.').map(part => parseInt(part, 10) || 0);
    const length = Math.max(a.length, b.length);
    for (let index = 0; index < length; index += 1) {
        const delta = (a[index] || 0) - (b[index] || 0);
        if (delta !== 0) return delta < 0 ? -1 : 1;
    }
    return 0;
}

function normalizeAppStoreURL(value, defaults) {
    const raw = String(value || '').trim();
    if (!raw) return defaults.storeURL;
    try {
        const parsed = new URL(raw);
        if (parsed.protocol === 'https:' || parsed.protocol === 'itms-apps:') {
            return raw.slice(0, 500);
        }
    } catch (e) {
        /* fall through */
    }
    return defaults.storeURL;
}

function normalizeOptionalISODate(value) {
    const raw = String(value || '').trim();
    if (!raw) return '';
    const parsed = new Date(raw);
    return Number.isNaN(parsed.getTime()) ? '' : parsed.toISOString();
}

function sanitizeAppUpdatePolicy(raw, requestedPlatform) {
    const source = raw || {};
    const platform = normalizeAppUpdatePlatform(requestedPlatform || source.platform);
    const defaults = APP_UPDATE_POLICY_DEFAULTS[platform];
    const latestVersion = normalizeAppVersion(source.latestVersion, defaults.latestVersion);
    let minimumSupportedVersion = normalizeAppVersion(source.minimumSupportedVersion, defaults.minimumSupportedVersion);
    if (compareAppVersions(minimumSupportedVersion, latestVersion) > 0) {
        minimumSupportedVersion = latestVersion;
    }

    return {
        enabled: Boolean(source.enabled ?? defaults.enabled),
        platform,
        latestVersion,
        minimumSupportedVersion,
        title: String(source.title || defaults.title).trim().slice(0, 50),
        message: String(source.message || defaults.message).trim().slice(0, 300),
        releaseNotes: String(source.releaseNotes || defaults.releaseNotes).trim().slice(0, 1000),
        storeURL: normalizeAppStoreURL(source.storeURL, defaults),
        remindIntervalHours: Math.round(clampNumber(source.remindIntervalHours, 1, 720, defaults.remindIntervalHours)),
        rolloutPercentage: Math.round(clampNumber(source.rolloutPercentage, 0, 100, defaults.rolloutPercentage)),
        forceAfter: normalizeOptionalISODate(source.forceAfter),
        allowLocalAccess: platform === 'android'
          ? false
          : Boolean(source.allowLocalAccess ?? defaults.allowLocalAccess),
        lastUpdated: normalizeOptionalISODate(source.lastUpdated) || defaults.lastUpdated,
    };
}

async function getAppUpdatePolicy(params = {}) {
    const platform = normalizeAppUpdatePlatform(params.platform);
    const defaults = APP_UPDATE_POLICY_DEFAULTS[platform];
    try {
        const { data } = await db.collection(COLLECTIONS.APP_UPDATE_CONFIG)
            .doc(APP_UPDATE_CONFIG_DOC_IDS[platform]).get();
        const doc = Array.isArray(data) && data.length ? data[0] : null;
        return {
            success: true,
            policy: sanitizeAppUpdatePolicy({ ...defaults, ...(doc || {}) }, platform),
        };
    } catch (e) {
        // 配置集合未创建或暂时不可用时，客户端拿到安全默认值，不阻塞启动。
        console.warn('[VideoPlaza] getAppUpdatePolicy fallback:', e.message);
        return { success: true, policy: sanitizeAppUpdatePolicy(defaults, platform) };
    }
}

async function setAppUpdatePolicy(params) {
    const policyPayload = params.policy || params;
    const platform = normalizeAppUpdatePlatform(params.platform || policyPayload.platform);
    const defaults = APP_UPDATE_POLICY_DEFAULTS[platform];
    const requestedLatest = normalizeAppVersion(policyPayload.latestVersion, '');
    const requestedMinimum = normalizeAppVersion(policyPayload.minimumSupportedVersion, '');
    if (!requestedLatest || !requestedMinimum) {
        return { success: false, error: '版本号格式应为 2.6 或 2.6.1' };
    }
    if (compareAppVersions(requestedMinimum, requestedLatest) > 0) {
        return { success: false, error: '最低支持版本不能高于最新版本' };
    }
    if (String(policyPayload.forceAfter || '').trim() && !normalizeOptionalISODate(policyPayload.forceAfter)) {
        return { success: false, error: '强制升级时间格式无效' };
    }

    const policy = sanitizeAppUpdatePolicy({
        ...defaults,
        ...policyPayload,
        lastUpdated: new Date().toISOString(),
    }, platform);

    await db.collection(COLLECTIONS.APP_UPDATE_CONFIG).doc(APP_UPDATE_CONFIG_DOC_IDS[platform]).set({
        ...policy,
        updatedAt: new Date(),
    });

    return { success: true, policy };
}

// ============================================================
// 播放计数
// ============================================================

async function incrementViewCount({ videoId }) {
    // Legacy calls contain no proof of a displayed frame. Keep the endpoint compatible;
    // the authenticated/idempotent firstFrame path owns all new view increments.
    return { success: true, counted: false, reason: 'first_frame_event_required' };
}

// ============================================================
// 管理接口：添加视频（你手动调用）
// ============================================================

function workbenchMediaRequired() {
    return {success:false,code:'WORKBENCH_MEDIA_REQUIRED',error:'请通过内容工作台上传、检查素材后发布'};
}

async function addVideo() {
    return workbenchMediaRequired();
}

async function addQualityCandidate(params) {
    const awemeId = String(params.awemeId || '').trim();
    if (!/^\d{5,40}$/.test(awemeId)) {
        return { success: false, code: 'INVALID_SOURCE_ID', error: '缺少有效的来源视频标识' };
    }
    const normalized = contentMetadata.normalizeContentMetadata({
        sourceAwemeId: awemeId,
        qualityStatus: 'hidden',
        qualityReview: params.qualityReview,
    });
    // A stable document ID makes the automation retry safe without publishing the candidate.
    await db.collection(COLLECTIONS.QUALITY_CANDIDATES).doc(`douyin_${awemeId}`).set({
        awemeId,
        contentId: normalized.contentId,
        coachId: String(params.coachId || '').slice(0, 150),
        coachName: String(params.coachName || '').slice(0, 150),
        title: String(params.title || '').slice(0, 500),
        coverURL: String(params.coverURL || '').slice(0, 2000),
        sourceURL: String(params.sourceURL || `https://www.douyin.com/video/${awemeId}`).slice(0, 2000),
        qualityReview: normalized.qualityReview,
        qualityStatus: 'hidden',
        status: 'rejected',
        updatedAt: new Date(),
    });
    return { success: true, candidateId: `douyin_${awemeId}` };
}

async function addCoach(coachData) {
    const tier = coachData.tier || 'curated';
    const badges = coachData.badges || [];
    if (tier === 'official_partner' && !badges.includes('official')) {
        badges.push('official');
    } else if (tier !== 'official_partner') {
        const idx = badges.indexOf('official');
        if (idx !== -1) badges.splice(idx, 1);
    }

    const coach = {
        id: coachData.id,
        name: coachData.name,
        avatarURL: coachData.avatarURL || '',
        certification: coachData.certification || '',
        bio: coachData.bio || '',
        externalLinks: coachData.externalLinks || [],
        bannerURL: coachData.bannerURL || '',
        badges,
        region: coachData.region || '',
        tier,
        douyinId: coachData.douyinId || '',
        autoFillEnabled: coachData.autoFillEnabled === false ? false : true,
    };

    if(coachData.youtubeEnrollment!==undefined){
        const {prepareYouTubeEnrollment,writeYouTubeEnrollment}=require('./youtubeChannels');
        const enrollment=prepareYouTubeEnrollment(coachData.youtubeEnrollment,coach.externalLinks,{role:'owner',accountId:'owner'});
        const orgId=!!productionEnv&&databaseEnv===productionEnv?productionEnv:databaseEnv===process.env.PLAZA_YOUTUBE_STAGING_ENV?process.env.PLAZA_YOUTUBE_ORG_ID:'';
        await contentWorkbench.ensureCollections();
        return db.runTransaction(async tx=>{
            const collection=tx.collection(COLLECTIONS.COACHES);
            if((await collection.where({id:coach.id}).limit(1).get()).data.length)return {success:false,error:'教练 ID 已存在，请编辑原教练'};
            const docId=crypto.randomUUID().replace(/-/g,'');
            await collection.doc(docId).set(coach);
            await writeYouTubeEnrollment(tx,orgId,coach.id,docId,enrollment);
            return {success:true,coach};
        });
    }

    await db.collection(COLLECTIONS.COACHES).add(coach);
    return { success: true, coach };
}

// ============================================================
// 根据分类获取教练列表
// ============================================================

async function getCoachesByCategory({ categoryId }) {
    if (!categoryId) {
        return { success: false, error: '缺少 categoryId' };
    }

    const { data: videos } = await db.collection(COLLECTIONS.VIDEOS)
        .where({ categoryId, isAuthorized: true })
        .field({ coachId: true })
        .limit(200)
        .get();

    const coachIds = [...new Set(videos.map(v => v.coachId).filter(Boolean))];

    if (coachIds.length === 0) {
        return { success: true, coaches: [] };
    }

    const { data: coaches } = await db.collection(COLLECTIONS.COACHES)
        .where({ id: _.in(coachIds) })
        .field({ id: true, name: true, avatarURL: true, tier: true })
        .get();

    return { success: true, coaches };
}

// ============================================================
// VOD 客户端直传签名
// ============================================================

async function getVodUploadSignature({sourceContext} = {}) {
    if (!VOD_SECRET_ID || !VOD_SECRET_KEY) {
        return { success: false, error: '未配置 VOD_SECRET_ID / VOD_SECRET_KEY 环境变量，请在 CloudBase 控制台 -> 云函数 -> 环境变量中设置' };
    }

    const currentTimeStamp = Math.floor(Date.now() / 1000);
    const expireTime = currentTimeStamp + 3600;
    const random = Math.floor(Math.random() * 1000000000);
    const plainText = [
        `secretId=${VOD_SECRET_ID}`,
        `currentTimeStamp=${currentTimeStamp}`,
        `expireTime=${expireTime}`,
        `random=${random}`,
        ...(sourceContext ? [`sourceContext=${encodeURIComponent(sourceContext)}`,'oneTimeValid=1'] : []),
        ...(process.env.VOD_SUB_APP_ID ? [`vodSubAppId=${encodeURIComponent(process.env.VOD_SUB_APP_ID)}`] : []),
    ].join('&');

    const signature = crypto.createHmac('sha1', VOD_SECRET_KEY)
        .update(Buffer.from(plainText, 'utf8'))
        .digest();
    const uploadSignature = Buffer.concat([signature, Buffer.from(plainText, 'utf8')]).toString('base64');

    return {
        success: true,
        signature: uploadSignature,
        expireTime,
    };
}

// ============================================================
// 工具函数
// ============================================================

// ============================================================
// 搜索索引
// ============================================================

function buildSearchText(videoData, coachName) {
    const questionTitles = (videoData.questions || []).map(item => item && item.title).filter(Boolean);
    const parts = [
        videoData.title || '',
        videoData.description || '',
        ...(videoData.tags || []),
        ...questionTitles,
        coachName || ''
    ];
    return parts.filter(Boolean).join(' ').toLowerCase();
}

async function lookupCoachName(coachId) {
    if (!coachId) return '';
    try {
        let { data } = await db.collection(COLLECTIONS.COACHES)
            .where({ id: coachId })
            .limit(1)
            .get();
        if (data.length === 0) {
            const result = await db.collection(COLLECTIONS.COACHES)
                .where({ id: db.RegExp({ regexp: `^${escapeRegExp(coachId)}$`, options: 'i' }) })
                .limit(1)
                .get();
            data = result.data;
        }
        return data.length > 0 ? (data[0].name || '') : '';
    } catch {
        return '';
    }
}

function escapeRegExp(str) {
    return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

async function uploadCoachImage({ coachId, imageBase64, imageType, fileExt = 'jpg' }) {
    if (!coachId || !imageBase64 || !imageType) {
        return { success: false, error: '缺少必要参数: coachId, imageBase64, imageType' };
    }
    if (!['avatar', 'banner'].includes(imageType)) {
        return { success: false, error: 'imageType 必须为 avatar 或 banner' };
    }

    const imageBuffer = Buffer.from(imageBase64, 'base64');

    const maxSize = imageType === 'avatar' ? 2 * 1024 * 1024 : 5 * 1024 * 1024;
    if (imageBuffer.length > maxSize) {
        const limitMB = imageType === 'avatar' ? '2MB' : '5MB';
        return { success: false, error: `图片大小不能超过 ${limitMB}` };
    }

    const timestamp = Date.now();
    const cloudPath = `coaches/${coachId}/${imageType}_${timestamp}.${fileExt}`;

    const uploadResult = await app.uploadFile({
        cloudPath: cloudPath,
        fileContent: imageBuffer
    });

    if (!uploadResult.fileID) {
        return { success: false, error: '上传失败，未获取到 fileID' };
    }

    let imageUrl = '';
    try {
        const urlResult = await app.getTempFileURL({ fileList: [uploadResult.fileID] });
        if (urlResult.fileList && urlResult.fileList.length > 0 && urlResult.fileList[0].tempFileURL) {
            imageUrl = urlResult.fileList[0].tempFileURL;
        }
    } catch (e) {
        console.warn('getTempFileURL failed, using fallback URL:', e.message);
    }

    if (!imageUrl) {
        const base = process.env.PLAZA_STORAGE_PUBLIC_BASE_URL;
        if (!base || !/^https:\/\//i.test(base)) return {success:false, error:'云存储未返回可用图片地址，请检查静态资源域名配置'};
        imageUrl = new URL(cloudPath, base.replace(/\/?$/, '/')).href;
    }

    const updateField = imageType === 'avatar' ? 'avatarURL' : 'bannerURL';
    await db.collection(COLLECTIONS.COACHES)
        .where({ id: coachId })
        .update({ [updateField]: imageUrl });

    return {
        success: true,
        imageUrl,
        fileID: uploadResult.fileID,
        field: updateField
    };
}

async function rebuildSearchIndex() {
    const { data: allVids } = await db.collection(COLLECTIONS.VIDEOS)
        .limit(1000)
        .get();

    const { data: coaches } = await db.collection(COLLECTIONS.COACHES)
        .limit(100)
        .get();

    const coachMap = {};
    coaches.forEach(c => { coachMap[c.id] = c.name || ''; });

    let updated = 0;
    for (const video of allVids) {
        const coachName = coachMap[video.coachId] || '';
        const searchText = buildSearchText(video, coachName);
        await db.collection(COLLECTIONS.VIDEOS)
            .where({ videoId: video.videoId })
            .update({ searchText });
        updated++;
    }

    return { success: true, message: `已重建 ${updated} 条视频的搜索索引` };
}

// ============================================================
// 工具函数
// ============================================================

// finalScore = baseWeight + engagement(likes*1 + favorites*3 + comments*2)
async function updateScore(videoId) {
    const { data } = await db.collection(COLLECTIONS.VIDEOS)
        .where({ videoId })
        .limit(1)
        .get();

    if (data.length > 0) {
        const stats = data[0].stats || {};
        const baseWeight = data[0].baseWeight || 10;
        const engagement = (stats.likes || 0) * 1 + (stats.favorites || 0) * 3 + (stats.comments || 0) * 2;
        const score = baseWeight + engagement;
        await db.collection(COLLECTIONS.VIDEOS)
            .where({ videoId })
            .update({ 'stats.score': score });
    }
}

async function sendDailyShortfall(day) {
    const subject='挥呗视频广场 '+day.date+' 采集缺额 '+day.shortfall+' 条';
    const publicTarget=day.completionPolicy==='published_total';
    const done=publicTarget?day.targetCompleted:day.completed;
    const text=[day.date+' 北京时间 22:00 结算','每日目标 '+(day.goal.douyin+day.goal.youtube)+' 条',
        (publicTarget?'App 已公开':'已完成')+'：抖音 '+done.douyin+' 条，YouTube '+done.youtube+' 条',
        '处理中：抖音 '+day.inFlight.douyin+' 条，YouTube '+day.inFlight.youtube+' 条',
        '缺额 '+day.shortfall+' 条。次日按原定目标执行。'].join('\n');
    const result=await sendAdminNotification(subject,undefined,{text,messageId:'<plaza-daily-'+day.date+'@mygolfai.com.cn>'});
    if(result.sent&&result.accepted)return;
    const error=new Error('管理通知邮箱未确认接收结算邮件');
    error.ambiguous=result.ambiguous===true;
    throw error;
}

async function sendAdminNotification(subject, htmlContent, textMessage) {
    if (!mailTransporter) return {sent:false, error:'管理通知邮箱未配置', ambiguous:false};
    try {
        const info = await mailTransporter.sendMail({
            from: `"挥杯App通知" <${process.env.MAIL_USER}>`,
            to: ADMIN_EMAIL,
            subject: subject,
            ...(textMessage ? {text:textMessage.text,messageId:textMessage.messageId} : {html:htmlContent})
        });
        console.log('邮件通知已发送:', subject, 'messageId:', info.messageId);
        return { sent: true, messageId: info.messageId, ...(textMessage?{accepted:!!info.accepted?.length}:{}) };
    } catch (e) {
        console.error('邮件发送失败:', e.message, e.code, e.responseCode);
        const rejected=Number(e.responseCode)>=400||['EAUTH','EENVELOPE','EDNS','ENOTFOUND','ECONNREFUSED'].includes(e.code);
        return { sent: false, error: e.message, code: e.code, responseCode: e.responseCode, ...(textMessage?{ambiguous:!rejected}:{}) };
    }
}

async function getUserInfo(userId) {
    try {
        const methods = [
            () => db.collection('users').doc(userId).get(),
            () => db.collection('users').where({ objectId: userId }).get(),
            () => db.collection('users').where({ imUserId: userId }).get(),
            () => db.collection('users').where({ username: userId }).get()
        ];
        for (const method of methods) {
            try {
                const result = await method();
                const data = result.data;
                const user = Array.isArray(data) ? data[0] : data;
                if (user) return user;
            } catch (e) { /* try next */ }
        }
    } catch (e) {
        console.error('getUserInfo error:', e.message);
    }
    return null;
}

async function sendReportNotification({ videoId, userId, reason, reasonText, detail, priority }) {
    const reasonMap = {
        'copyright': '侵权/虚假信息',
        'pornography': '色情低俗',
        'violence': '暴力恐怖',
        'harassment': '骚扰辱骂',
        'childAbuse': '危害未成年人',
        'spam': '垃圾广告',
        'other': '其他'
    };

    const user = await getUserInfo(userId);
    const nickname = user?.nickname || user?.username || '未知';
    const gender = user?.gender === 'male' ? '男' : user?.gender === 'female' ? '女' : (user?.gender || '未设置');
    const phone = user?.phone || '未绑定';
    const age = user?.birthday ? Math.floor((Date.now() - new Date(user.birthday).getTime()) / (365.25 * 24 * 60 * 60 * 1000)) + '岁' : (user?.age ? user.age + '岁' : '未设置');

    const time = new Date().toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' });
    const subject = `[挥杯App] 视频举报 - ${reasonMap[reason] || reason}`;
    const html = `
        <div style="font-family: -apple-system, sans-serif; max-width: 600px; margin: 0 auto; padding: 20px;">
            <h2 style="color: #e74c3c; border-bottom: 2px solid #e74c3c; padding-bottom: 10px;">新视频举报通知</h2>
            <table style="width: 100%; border-collapse: collapse; margin-top: 15px;">
                <tr><td style="padding: 8px; font-weight: bold; color: #555; width: 100px;">举报原因</td><td style="padding: 8px; color: #e74c3c; font-weight: bold;">${reasonMap[reason] || reason}</td></tr>
                <tr style="background: #f9f9f9;"><td style="padding: 8px; font-weight: bold; color: #555;">原因说明</td><td style="padding: 8px;">${reasonText || '-'}</td></tr>
                <tr><td style="padding: 8px; font-weight: bold; color: #555;">补充详情</td><td style="padding: 8px;">${detail || '-'}</td></tr>
                <tr style="background: #f9f9f9;"><td style="padding: 8px; font-weight: bold; color: #555;">视频ID</td><td style="padding: 8px; font-size: 12px;">${videoId}</td></tr>
                <tr><td style="padding: 8px; font-weight: bold; color: #555;">优先级</td><td style="padding: 8px;">${priority || 1}</td></tr>
            </table>
            <h3 style="color: #333; margin-top: 20px; border-bottom: 1px solid #ddd; padding-bottom: 8px;">举报用户信息</h3>
            <table style="width: 100%; border-collapse: collapse;">
                <tr><td style="padding: 8px; font-weight: bold; color: #555; width: 100px;">昵称</td><td style="padding: 8px;">${nickname}</td></tr>
                <tr style="background: #f9f9f9;"><td style="padding: 8px; font-weight: bold; color: #555;">性别</td><td style="padding: 8px;">${gender}</td></tr>
                <tr><td style="padding: 8px; font-weight: bold; color: #555;">年龄</td><td style="padding: 8px;">${age}</td></tr>
                <tr style="background: #f9f9f9;"><td style="padding: 8px; font-weight: bold; color: #555;">手机号</td><td style="padding: 8px;">${phone}</td></tr>
                <tr><td style="padding: 8px; font-weight: bold; color: #555;">用户ID</td><td style="padding: 8px; font-size: 12px;">${userId}</td></tr>
            </table>
            <p style="color: #999; font-size: 12px; margin-top: 20px;">此邮件由挥杯App系统自动发送 · ${time}</p>
        </div>
    `;
    return await sendAdminNotification(subject, html);
}

function generateUUID() {
    return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, function(c) {
        const r = Math.random() * 16 | 0;
        const v = c === 'x' ? r : (r & 0x3 | 0x8);
        return v.toString(16);
    });
}

// ============================================================
// 管理后台：权限验证
// ============================================================

function adminAuth({ adminKey }) {
    if (ADMIN_KEY && adminKey === ADMIN_KEY) {
        return { success: true, message: '验证通过' };
    }
    return { success: false, error: '管理密码错误' };
}

async function requireAdmin(params, fn) {
    if (!ADMIN_KEY || params.adminKey !== ADMIN_KEY) {
        return { success: false, error: '未授权：管理密码错误' };
    }
    const { adminKey, ...rest } = params;
    return await fn(rest);
}

// ============================================================
// 管理后台：视频 CRUD
// ============================================================

async function adminListVideos({ limit = 100, offset = 0, sortBy = 'publishTime' }) {
    const safeLimit = Math.min(500, Math.max(1, parseInt(limit, 10) || 100));
    const safeOffset = Math.max(0, parseInt(offset, 10) || 0);
    const whereClause = { deleted: _.neq(true) };
    const { total } = await db.collection(COLLECTIONS.VIDEOS).where(whereClause).count();
    const applyRanking = async (videos) => {
        const categoryMap = await fetchCategoryMap();
        for (const video of videos) {
            const ranking = computeRankingScore(video, categoryMap);
            video.rankingScore = ranking.score;
            video.rankingBreakdown = ranking.breakdown;
        }
        return videos;
    };

    if (['score', 'baseWeight', 'qualityScore'].includes(sortBy)) {
        const { data: allVideos } = await db.collection(COLLECTIONS.VIDEOS)
            .where(whereClause)
            .limit(1000)
            .get();
        await applyRanking(allVideos);
        const scoreOf = (video) => {
            if (sortBy === 'qualityScore') return Number(video.qualityReview?.qualityScore ?? -1);
            if (sortBy === 'baseWeight') return Number(video.baseWeight ?? 0);
            return Number(video.rankingScore ?? video.stats?.score ?? video.baseWeight ?? 0);
        };
        const rankingOf = (video) => Number(video.rankingScore ?? video.stats?.score ?? video.baseWeight ?? 0);
        const timeOf = (video) => new Date(video.publishTime || video.addedAt || 0).getTime() || 0;
        const videos = allVideos
            .sort((a, b) => {
                const scoreDiff = scoreOf(b) - scoreOf(a);
                if (scoreDiff !== 0) return scoreDiff;
                const rankingDiff = rankingOf(b) - rankingOf(a);
                if (rankingDiff !== 0) return rankingDiff;
                return timeOf(b) - timeOf(a);
            })
            .slice(safeOffset, safeOffset + safeLimit);
        return { success: true, videos, total, sortBy };
    }

    // The management grid reads every row and sorts its own pages. A private
    // draft has an _id as soon as it is created and may have no publishTime.
    const scanById = sortBy === 'documentId';
    const { data: videos } = await db.collection(COLLECTIONS.VIDEOS)
        .where(whereClause)
        .orderBy(scanById ? '_id' : 'publishTime', scanById ? 'asc' : 'desc')
        .skip(safeOffset)
        .limit(safeLimit)
        .get();

    await applyRanking(videos);
    return { success: true, videos, total, sortBy: scanById ? 'documentId' : 'publishTime' };
}

async function updateVideo(params) {
    const { videoId, ...updates } = params;
    if (!videoId) {
        return { success: false, error: '缺少 videoId' };
    }
    const {data:guardRows}=await db.collection(COLLECTIONS.VIDEOS).where({videoId}).limit(1).get();
    if(!guardRows.length)return {success:false,error:'视频不存在'};
    const original=guardRows[0];
    const changesMedia=current=>['vodFileId','vodURL','videoURL','playURL'].some(field=>updates[field]!==undefined&&String(updates[field]||'')!==String(current[field]||''));
    if(changesMedia(original)||!publicVisibility.isPublicVideo(original)&&updates.isAuthorized===true)return workbenchMediaRequired();

    const allowedFields = [
        'title', 'description', 'categoryId', 'coachId',
        'tags', 'coverURL', 'vodURL', 'vodFileId', 'duration',
        'resolution', 'isAuthorized', 'publishTime',
        'sourceType', 'sourceURL', 'baseWeight',
        'priorityTier', 'featuredUntil', 'addedBy',
        'qualityStatus', 'qualityReview', 'contentMetadata',
        'sourcePublishTime', 'rightsStatus', 'rightsEvidence'
    ];
    const updateData = {};
    for (const field of allowedFields) {
        if (updates[field] !== undefined) {
            updateData[field] = updates[field];
        }
    }

    if (updateData.tags) {
        const RESERVED_TAGS = ['官方合作', '官方', '精选', '精选教练', '官方合作教练'];
        updateData.tags = (Array.isArray(updateData.tags) ? updateData.tags : [])
            .filter(t => typeof t === 'string' && !RESERVED_TAGS.includes(t)).slice(0, 20);
    }

    if (Object.keys(updateData).length === 0) {
        return { success: false, error: '没有可更新的字段' };
    }

    const metadataFields = ['qualityStatus', 'qualityReview', 'contentMetadata', 'sourcePublishTime', 'rightsStatus', 'rightsEvidence'];
    if (metadataFields.some(field => updates[field] !== undefined)) {
        const { data: currentRows } = await db.collection(COLLECTIONS.VIDEOS).where({ videoId }).limit(1).get();
        if (!currentRows.length) return { success: false, error: '视频不存在' };
        const current = currentRows[0];
        const normalized = contentMetadata.normalizeContentMetadata({
            ...current, ...updateData,
            qualityReview: updates.qualityReview === undefined ? current.qualityReview
                : updates.qualityReview == null ? {} : { ...current.qualityReview, ...updates.qualityReview },
            contentMetadata: updates.contentMetadata === undefined ? current.contentMetadata
                : updates.contentMetadata == null ? {} : { ...current.contentMetadata, ...updates.contentMetadata },
        });
        for (const field of metadataFields) if (updates[field] !== undefined) updateData[field] = normalized[field];
        if (updates.qualityReview !== undefined || updates.qualityStatus !== undefined) {
            updateData.qualityReview = normalized.qualityReview;
            updateData.qualityStatus = normalized.qualityStatus;
        }
    }

    if (updateData.categoryId) {
        const { data: catCheck } = await db.collection(COLLECTIONS.CATEGORIES)
            .where({ id: updateData.categoryId }).limit(1).get();
        if (catCheck.length === 0) {
            return { success: false, error: `分类 "${updateData.categoryId}" 不存在，请从分类管理中选择` };
        }
        const cat = catCheck[0];
        if (!cat.parentId || cat.parentId === '') {
            return { success: false, error: '请选择二级分类，不能直接使用一级分类' };
        }
        updateData.parentCategoryId = cat.parentId;
    } else if (updateData.categoryId === '') {
        updateData.parentCategoryId = '';
    }

    if (updateData.coachId) {
        const { data: coachCheck } = await db.collection(COLLECTIONS.COACHES)
            .where({ id: updateData.coachId }).limit(1).get();
        if (coachCheck.length === 0) {
            return { success: false, error: `教练 "${updateData.coachId}" 不存在，请从教练管理中选择` };
        }
    }

    const searchAffectingFields = ['title', 'description', 'tags', 'coachId'];
    if (searchAffectingFields.some(f => updateData[f] !== undefined)) {
        const { data: currentVideo } = await db.collection(COLLECTIONS.VIDEOS)
            .where({ videoId })
            .limit(1)
            .get();

        if (currentVideo.length > 0) {
            const merged = { ...currentVideo[0], ...updateData };
            const coachName = await lookupCoachName(merged.coachId);
            updateData.searchText = buildSearchText(merged, coachName);
        }
    }

    if (updateData.baseWeight !== undefined) {
        updateData.baseWeight = clampNumber(updateData.baseWeight, 0, 150, 10);
        const { data: currentVideo } = await db.collection(COLLECTIONS.VIDEOS)
            .where({ videoId })
            .limit(1)
            .get();
        const stats = currentVideo[0]?.stats || {};
        const engagement = (stats.likes || 0) * 1 + (stats.favorites || 0) * 3 + (stats.comments || 0) * 2;
        updateData['stats.score'] = updateData.baseWeight + engagement;
    }

    return db.runTransaction(async tx=>{
        const ref=tx.collection(COLLECTIONS.VIDEOS).doc(original._id),response=await ref.get();
        const current=Array.isArray(response.data)?response.data[0]:response.data;
        if(!current)return {success:false,error:'视频不存在'};
        if(changesMedia(current)||!publicVisibility.isPublicVideo(current)&&
            (updates.isAuthorized===true||publicVisibility.isPublicVideo({...current,...updateData})))return workbenchMediaRequired();
        if(current.youtubeClassificationStatus && (updateData.categoryId!==undefined && updateData.categoryId!==current.categoryId ||
            updates.contentMetadata?.reviewStatus==='reviewed'))
            updateData.youtubeClassificationStatus='manual';
        const result=await ref.update({...updateData,revision:(Number(current.revision)||0)+1,updatedAt:new Date()});
        return {success:true,updated:result?.updated??1};
    });
}

async function deleteVideo({ videoId }) {
    if (!videoId) {
        return { success: false, error: '缺少 videoId' };
    }

    await db.collection(COLLECTIONS.VIDEOS).where({ videoId })
        .update({ deleted: true, deletedAt: new Date() });
    await db.collection(COLLECTIONS.LIKES).where({ videoId }).remove();
    await db.collection(COLLECTIONS.FAVORITES).where({ videoId }).remove();
    await db.collection(COLLECTIONS.COMMENTS).where({ videoId }).remove();

    return { success: true, message: '视频已标记删除，元数据已保留用于去重' };
}

// ============================================================
// 管理后台：教练 CRUD
// ============================================================

async function adminListCoaches({ limit = 100, offset = 0 }) {
    const { data: coaches } = await db.collection(COLLECTIONS.COACHES)
        .skip(offset)
        .limit(limit)
        .get();

    return { success: true, coaches };
}

async function updateCoach(params) {
    const { coachId, ...updates } = params;
    if (!coachId) {
        return { success: false, error: '缺少 coachId' };
    }

    const allowedFields = ['name', 'avatarURL', 'certification', 'bio', 'externalLinks', 'bannerURL', 'badges', 'region', 'tier', 'douyinId', 'autoFillEnabled'];
    const updateData = {};
    for (const field of allowedFields) {
        if (updates[field] !== undefined) {
            updateData[field] = updates[field];
        }
    }

    if (updateData.tier !== undefined) {
        const badges = updateData.badges || updates.badges || [];
        if (updateData.tier === 'official_partner' && !badges.includes('official')) {
            badges.push('official');
        } else if (updateData.tier !== 'official_partner') {
            const idx = badges.indexOf('official');
            if (idx !== -1) badges.splice(idx, 1);
        }
        updateData.badges = badges;
    }

    if (Object.keys(updateData).length === 0) {
        return { success: false, error: '没有可更新的字段' };
    }

    return db.runTransaction(async tx => {
        const coaches = tx.collection(COLLECTIONS.COACHES);
        const { data } = await coaches.where({ id: coachId }).limit(2).get();
        if (data.length !== 1) return { success: false, error: '未找到唯一的教练资料，请刷新列表' };
        const current = data[0];
        const revision = Number(current.revision) || 0;
        const conflict = { success: false, code: 'EDIT_CONFLICT', error: '教练资料已更新，请刷新后再保存' };
        if (params.expectedRevision !== undefined && params.expectedRevision !== revision) return conflict;
        if (updateData.externalLinks !== undefined) {
            if (!Array.isArray(updateData.externalLinks)) return { success: false, error: '平台链接格式无效' };
            // Older forms send their entire cached link list without a revision.
            const channelId = current.youtubeHandleResolution?.channelId;
            const verifiedUrl = channelId && 'https://www.youtube.com/channel/' + channelId;
            const matches = link => link?.platform === 'youtube' && link.url === verifiedUrl;
            if (params.expectedRevision === undefined && verifiedUrl &&
                current.externalLinks?.some(matches) && !updateData.externalLinks.some(matches)) return conflict;
        }
        await coaches.doc(current._id).update({ ...updateData, revision: revision + 1 });
        return { success: true, updated: 1 };
    });
}

async function deleteCoach({ coachId }) {
    if (!coachId) {
        return { success: false, error: '缺少 coachId' };
    }

    const { data: linkedVideos } = await db.collection(COLLECTIONS.VIDEOS)
        .where({ coachId }).limit(500).get();
    for (const video of linkedVideos) {
        await db.collection(COLLECTIONS.VIDEOS)
            .where({ videoId: video.videoId })
            .update({ coachId: '', sourceType: 'discovered', baseWeight: 10 });
    }

    await db.collection(COLLECTIONS.COACHES).where({ id: coachId }).remove();
    return { success: true, message: `教练已删除，${linkedVideos.length} 个关联视频已解除绑定` };
}

// ============================================================
// 管理后台：分类 CRUD
// ============================================================

async function addCategory({ id, name, icon, sortOrder, parentId, description, hiddenInApp = false, excludeFromRanking = false }) {
    const normalizedId = typeof id === 'string' ? id.trim() : '';
    const normalizedName = typeof name === 'string' ? name.trim() : '';
    const normalizedParentId = typeof parentId === 'string' ? parentId.trim() : '';
    if (!normalizedId || !normalizedName) {
        return { success: false, error: '缺少 id 或 name' };
    }

    const { data: existing } = await db.collection(COLLECTIONS.CATEGORIES)
        .where({ id: normalizedId }).limit(1).get();
    if (existing.length > 0) {
        return { success: false, error: `分类 ID "${normalizedId}" 已存在` };
    }

    if (normalizedParentId) {
        const { data: parentCheck } = await db.collection(COLLECTIONS.CATEGORIES)
            .where({ id: normalizedParentId }).limit(1).get();
        if (parentCheck.length === 0) {
            return { success: false, error: `父分类 "${normalizedParentId}" 不存在` };
        }
        if (parentCheck[0].parentId && parentCheck[0].parentId !== '') {
            return { success: false, error: `"${normalizedParentId}" 是二级分类，不能在其下创建子分类` };
        }
    }

    const category = {
        id: normalizedId,
        name: normalizedName,
        icon: icon || 'figure.golf',
        sortOrder: sortOrder || 99,
        parentId: normalizedParentId,
        description: description || '',
        hiddenInApp: Boolean(hiddenInApp),
        excludeFromRanking: Boolean(excludeFromRanking),
    };

    await db.collection(COLLECTIONS.CATEGORIES).add(category);
    return { success: true, category };
}

async function updateCategory(params) {
    const { categoryId, ...updates } = params;
    if (!categoryId) {
        return { success: false, error: '缺少 categoryId' };
    }

    const allowedFields = ['name', 'icon', 'sortOrder', 'parentId', 'description', 'hiddenInApp', 'excludeFromRanking'];
    const updateData = {};
    for (const field of allowedFields) {
        if (updates[field] !== undefined) {
            updateData[field] = (field === 'hiddenInApp' || field === 'excludeFromRanking')
                ? Boolean(updates[field])
                : updates[field];
        }
    }

    const { updated } = await db.collection(COLLECTIONS.CATEGORIES)
        .where({ id: categoryId })
        .update(updateData);

    return { success: true, updated };
}

async function deleteCategory({ categoryId }) {
    if (!categoryId) {
        return { success: false, error: '缺少 categoryId' };
    }

    const { data: catData } = await db.collection(COLLECTIONS.CATEGORIES)
        .where({ id: categoryId }).limit(1).get();
    const isTopLevel = catData.length > 0 && (!catData[0].parentId || catData[0].parentId === '');

    if (isTopLevel) {
        const { data: children } = await db.collection(COLLECTIONS.CATEGORIES)
            .where({ parentId: categoryId }).limit(500).get();
        for (const child of children) {
            const { data: childVideos } = await db.collection(COLLECTIONS.VIDEOS)
                .where({ categoryId: child.id }).limit(500).get();
            for (const video of childVideos) {
                await db.collection(COLLECTIONS.VIDEOS)
                    .where({ videoId: video.videoId })
                    .update({ categoryId: '', parentCategoryId: '' });
            }
        }
        await db.collection(COLLECTIONS.CATEGORIES).where({ parentId: categoryId }).remove();

        const { data: directVideos } = await db.collection(COLLECTIONS.VIDEOS)
            .where({ parentCategoryId: categoryId }).limit(500).get();
        for (const video of directVideos) {
            await db.collection(COLLECTIONS.VIDEOS)
                .where({ videoId: video.videoId })
                .update({ categoryId: '', parentCategoryId: '' });
        }
    } else {
        const { data: linkedVideos } = await db.collection(COLLECTIONS.VIDEOS)
            .where({ categoryId }).limit(500).get();
        for (const video of linkedVideos) {
            await db.collection(COLLECTIONS.VIDEOS)
                .where({ videoId: video.videoId })
                .update({ categoryId: '', parentCategoryId: '' });
        }
    }

    await db.collection(COLLECTIONS.CATEGORIES).where({ id: categoryId }).remove();
    return { success: true, message: '分类已删除，关联视频的分类已清空' };
}

// ============================================================
// VOD 元数据查询（通过腾讯云 VOD DescribeMediaInfos API）
// ============================================================

async function getVodMediaInfo({ fileId, preferOriginal = false }) {
    if (!fileId) {
        return { success: false, error: '缺少 fileId' };
    }
    if (!VOD_SECRET_ID || !VOD_SECRET_KEY) {
        return { success: false, error: '未配置 VOD_SECRET_ID / VOD_SECRET_KEY 环境变量，请在 CloudBase 控制台 -> 云函数 -> 环境变量中设置' };
    }

    const action = 'DescribeMediaInfos';
    const version = '2018-07-17';
    const service = 'vod';
    const host = 'vod.tencentcloudapi.com';
    const timestamp = Math.floor(Date.now() / 1000);
    const date = new Date(timestamp * 1000).toISOString().slice(0, 10);

    const payload = JSON.stringify({
        FileIds: [fileId],
        ...(process.env.VOD_SUB_APP_ID ? {SubAppId:Number(process.env.VOD_SUB_APP_ID)} : {}),
        Filters: ['basicInfo', 'metaData', 'transcodeInfo']
    });

    // TC3-HMAC-SHA256 签名
    const hashedPayload = crypto.createHash('sha256').update(payload).digest('hex');
    const canonicalHeaders = `content-type:application/json; charset=utf-8\nhost:${host}\nx-tc-action:${action.toLowerCase()}\n`;
    const signedHeaders = 'content-type;host;x-tc-action';
    const canonicalRequest = `POST\n/\n\n${canonicalHeaders}\n${signedHeaders}\n${hashedPayload}`;

    const algorithm = 'TC3-HMAC-SHA256';
    const credentialScope = `${date}/${service}/tc3_request`;
    const hashedCanonicalRequest = crypto.createHash('sha256').update(canonicalRequest).digest('hex');
    const stringToSign = `${algorithm}\n${timestamp}\n${credentialScope}\n${hashedCanonicalRequest}`;

    function hmacSha256(key, data) {
        return crypto.createHmac('sha256', key).update(data).digest();
    }

    const secretDate = hmacSha256(Buffer.from('TC3' + VOD_SECRET_KEY), date);
    const secretService = hmacSha256(secretDate, service);
    const secretSigning = hmacSha256(secretService, 'tc3_request');
    const signature = crypto.createHmac('sha256', secretSigning).update(stringToSign).digest('hex');

    const authorization = `${algorithm} Credential=${VOD_SECRET_ID}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;

    return new Promise((resolve) => {
        const options = {
            hostname: host,
            path: '/',
            method: 'POST',
            headers: {
                'Content-Type': 'application/json; charset=utf-8',
                'Host': host,
                'X-TC-Action': action,
                'X-TC-Version': version,
                'X-TC-Timestamp': timestamp.toString(),
                'Authorization': authorization
            }
        };

        const req = https.request(options, (res) => {
            let data = '';
            res.on('data', (chunk) => { data += chunk; });
            res.on('end', () => {
                try {
                    const result = JSON.parse(data);
                    if (result.Response && result.Response.Error) {
                        resolve({ success: false, error: result.Response.Error.Message });
                        return;
                    }

                    const mediaInfoSet = result.Response?.MediaInfoSet || [];
                    if (mediaInfoSet.length === 0) {
                        resolve({ success: false, error: '未找到该 FileID 对应的视频' });
                        return;
                    }

                    const info = mediaInfoSet[0];
                    const basicInfo = info.BasicInfo || {};
                    const metaData = info.MetaData || {};
                    const transcodeInfo = info.TranscodeInfo || {};

                    // 优先使用转码后的高清地址
                    let vodURL = basicInfo.MediaUrl || '';
                    const transcodeSet = transcodeInfo.TranscodeSet || [];
                    const hd = transcodeSet.find(t => t.Height >= 1080 || t.Width >= 1080);
                    if (!preferOriginal && hd && hd.Url) {
                        vodURL = hd.Url;
                    } else if (!preferOriginal && transcodeSet.length > 0 && transcodeSet[0].Url) {
                        vodURL = transcodeSet[0].Url;
                    }

                    const height = metaData.Height || 0;
                    let resolution = '720p';
                    if (height >= 2160) resolution = '4K';
                    else if (height >= 1080) resolution = '1080p';
                    else if (height >= 720) resolution = '720p';
                    else if (height > 0) resolution = `${height}p`;

                    resolve({
                        success: true,
                        mediaInfo: {
                            coverURL: basicInfo.CoverUrl || '',
                            vodURL,
                            duration: preferOriginal ? Number(metaData.Duration) || 0 : Math.round(metaData.Duration || 0),
                            width: metaData.Width || 0,
                            height: height,
                            resolution,
                            title: basicInfo.Name || '',
                            size: metaData.Size || basicInfo.Size || 0,
                            ...(preferOriginal ? {sourceContext:basicInfo.SourceInfo?.SourceContext || ''} : {})
                        }
                    });
                } catch (e) {
                    resolve({ success: false, error: '解析 VOD 响应失败: ' + e.message });
                }
            });
        });

        req.on('error', (e) => {
            resolve({ success: false, error: 'VOD API 请求失败: ' + e.message });
        });

        req.write(payload);
        req.end();
    });
}

// ============================================================
// VOD API 请求工具函数
// ============================================================

async function vodRequest(action, params, timeoutMs) {
    const version = '2018-07-17';
    const service = 'vod';
    const host = 'vod.tencentcloudapi.com';
    const timestamp = Math.floor(Date.now() / 1000);
    const date = new Date(timestamp * 1000).toISOString().slice(0, 10);
    
    // ApplyUpload 接口参数格式
    const apiParams = {};
    if (action === 'ApplyUpload') {
        apiParams.MediaType = params.MediaType || 'mp4';
        if (params.MediaName) apiParams.MediaName = params.MediaName;
    } else if (action === 'DescribeMediaInfos') {
        apiParams.FileIds = params.FileIds || [];
        if(params.SubAppId!==undefined)apiParams.SubAppId=params.SubAppId;
        if(params.Filters!==undefined)apiParams.Filters=params.Filters;
    } else {
        Object.assign(apiParams, params);
    }
    
    const payload = JSON.stringify(apiParams);
    
    // 签名计算
    const crypto = require('crypto');
    const hmacSha256 = (key, msg) => crypto.createHmac('sha256', key).update(msg).digest();
    
    const canonicalRequest = `POST\n/\n\ncontent-type:application/json; charset=utf-8\nhost:${host}\n\ncontent-type;host\n${crypto.createHash('sha256').update(payload).digest('hex')}`;
    const credentialScope = `${date}/${service}/tc3_request`;
    const stringToSign = `TC3-HMAC-SHA256\n${timestamp}\n${credentialScope}\n${crypto.createHash('sha256').update(canonicalRequest).digest('hex')}`;
    
    const secretDate = hmacSha256(Buffer.from('TC3' + VOD_SECRET_KEY), date);
    const secretService = hmacSha256(secretDate, service);
    const secretSigning = hmacSha256(secretService, 'tc3_request');
    const signature = hmacSha256(secretSigning, stringToSign).toString('hex');
    
    const authorization = `TC3-HMAC-SHA256 Credential=${VOD_SECRET_ID}/${credentialScope}, SignedHeaders=content-type;host, Signature=${signature}`;
    
    return new Promise((resolve) => {
        const options = {
            hostname: host,
            port: 443,
            path: '/',
            method: 'POST',
            headers: {
                'Authorization': authorization,
                'Content-Type': 'application/json; charset=utf-8',
                'Host': host,
                'X-TC-Action': action,
                'X-TC-Timestamp': timestamp.toString(),
                'X-TC-Version': version,
                'X-TC-Region': 'ap-guangzhou'
            }
        };
        
        const req = https.request(options, (res) => {
            let data = '';
            res.on('data', (chunk) => { data += chunk; });
            res.on('end', () => {
                try {
                    const result = JSON.parse(data);
                    // 返回 Response 里面的内容
                    if (result.Response?.Error) {
                        resolve({ success: false, error: result.Response.Error.Message, Error:result.Response.Error });
                    } else if (result.Response) {
                        resolve({ success: true, ...result.Response });
                    } else {
                        resolve({ success: true, ...result });
                    }
                } catch (e) {
                    resolve({ success: false, error: '解析响应失败：' + e.message, raw: data });
                }
            });
        });
        
        req.on('error', (e) => {
            resolve({ success: false, error: 'VOD API 请求失败：' + e.message });
        });
        if(timeoutMs)req.setTimeout(timeoutMs,()=>req.destroy(new Error('VOD request timeout')));
        
        req.write(payload);
        req.end();
    });
}

async function requestYoutubeCover(fileId,attempt=1) {
    const sessionId='plazacover'+crypto.createHash('sha256').update(fileId+(attempt>=4?':'+attempt:'')).digest('hex').slice(0,30);
    const result=await vodRequest('ProcessMedia',{FileId:fileId,
        ...(process.env.VOD_SUB_APP_ID?{SubAppId:Number(process.env.VOD_SUB_APP_ID)}:{}),
        MediaProcessTask:{CoverBySnapshotTaskSet:[{Definition:10,PositionType:'Percent',PositionValue:5}]},SessionId:sessionId},8000);
    if(result.success&&result.TaskId || ['InvalidParameterValue.SessionId','FailedOperation.TaskDuplicate'].includes(result.Error?.Code))return;
    throw Object.assign(new Error('点播封面生成请求未完成'),{code:'VOD_COVER_UNAVAILABLE'});
}

// 测试用 - 直接返回 ApplyUpload 原始响应
async function testApplyUpload(params) {
    const version = '2018-07-17';
    const service = 'vod';
    const host = 'vod.tencentcloudapi.com';
    const timestamp = Math.floor(Date.now() / 1000);
    const date = new Date(timestamp * 1000).toISOString().slice(0, 10);
    
    const apiParams = {
        MediaType: params.MediaType || 'mp4'
    };
    if (params.MediaName) apiParams.MediaName = params.MediaName;
    
    const payload = JSON.stringify(apiParams);
    
    const crypto = require('crypto');
    const hmacSha256 = (key, msg) => crypto.createHmac('sha256', key).update(msg).digest();
    
    const canonicalRequest = `POST\n/\n\ncontent-type:application/json; charset=utf-8\nhost:${host}\n\ncontent-type;host\n${crypto.createHash('sha256').update(payload).digest('hex')}`;
    const credentialScope = `${date}/${service}/tc3_request`;
    const stringToSign = `TC3-HMAC-SHA256\n${timestamp}\n${credentialScope}\n${crypto.createHash('sha256').update(canonicalRequest).digest('hex')}`;
    
    const secretDate = hmacSha256(Buffer.from('TC3' + VOD_SECRET_KEY), date);
    const secretService = hmacSha256(secretDate, service);
    const secretSigning = hmacSha256(secretService, 'tc3_request');
    const signature = hmacSha256(secretSigning, stringToSign).toString('hex');
    
    const authorization = `TC3-HMAC-SHA256 Credential=${VOD_SECRET_ID}/${credentialScope}, SignedHeaders=content-type;host, Signature=${signature}`;
    
    return new Promise((resolve) => {
        const options = {
            hostname: host,
            port: 443,
            path: '/',
            method: 'POST',
            headers: {
                'Authorization': authorization,
                'Content-Type': 'application/json; charset=utf-8',
                'Host': host,
                'X-TC-Action': 'ApplyUpload',
                'X-TC-Timestamp': timestamp.toString(),
                'X-TC-Version': version,
                'X-TC-Region': 'ap-guangzhou'
            }
        };
        
        const req = https.request(options, (res) => {
            let data = '';
            res.on('data', (chunk) => { data += chunk; });
            res.on('end', () => {
                console.log('VOD 原始响应:', data);
                try {
                    const result = JSON.parse(data);
                    resolve(result);
                } catch (e) {
                    resolve({ raw: data, error: e.message });
                }
            });
        });
        
        req.on('error', (e) => {
            resolve({ error: 'VOD API 请求失败：' + e.message });
        });
        
        req.write(payload);
        req.end();
    });
}

// ============================================================
// VOD 视频上传功能
// ============================================================

async function uploadVideo(params) {
    const { fileName, fileBase64 } = params;
    
    if (!fileBase64) {
        return { success: false, error: '缺少 fileBase64 参数' };
    }
    
    try {
        if (!VOD_SECRET_ID || !VOD_SECRET_KEY) {
            return { success: false, error: '未配置 VOD_SECRET_ID 或 VOD_SECRET_KEY 环境变量' };
        }
        
        console.log('ApplyUpload 请求参数:', JSON.stringify({ MediaType: 'mp4', MediaName: fileName }));
        
        // 1. 申请上传
        const applyResult = await vodRequest('ApplyUpload', {
            MediaType: 'mp4',
            MediaName: fileName || 'video.mp4'
        });
        
        console.log('ApplyUpload 结果:', JSON.stringify(applyResult));
        
        if (!applyResult.success || !applyResult.VodSessionKey) {
            return { success: false, error: applyResult.error || 'VOD 申请上传失败' };
        }
        
        // 构建上传 URL
        const uploadUrl = `https://${applyResult.StorageBucket}.vod.${applyResult.StorageRegion}.myqcloud.com${applyResult.MediaStoragePath}?VodSessionKey=${applyResult.VodSessionKey}`;
        const fileId = applyResult.MediaStoragePath;
        
        // 2. 上传到 COS
        const videoBuffer = Buffer.from(fileBase64, 'base64');
        
        console.log('开始上传到 COS, 大小:', videoBuffer.length);
        
        const uploadResult = await new Promise((resolve) => {
            const url = new URL(uploadUrl);
            const options = {
                hostname: url.hostname,
                port: 443,
                path: url.pathname + url.search,
                method: 'PUT',
                headers: {
                    'Content-Type': 'application/octet-stream',
                    'Content-Length': videoBuffer.length
                }
            };
            
            const req = https.request(options, (res) => {
                let data = '';
                res.on('data', (chunk) => { data += chunk; });
                res.on('end', () => {
                    console.log('COS 上传响应状态码:', res.statusCode);
                    if (res.statusCode === 200) {
                        resolve({ success: true });
                    } else {
                        resolve({ success: false, error: `上传失败：${res.statusCode}` });
                    }
                });
            });
            
            req.on('error', (e) => {
                resolve({ success: false, error: '上传失败：' + e.message });
            });
            
            req.write(videoBuffer);
            req.end();
        });
        
        if (!uploadResult.success) {
            return uploadResult;
        }
        
        console.log('COS 上传成功，FileId:', fileId);
        
        // 3. 等待转码完成
        let playUrl = '';
        for (let i = 0; i < 24; i++) {
            await new Promise(resolve => setTimeout(resolve, 5000));
            
            const mediaResult = await vodRequest('DescribeMediaInfos', {
                FileIds: [fileId],
                SubAppId: 0
            });
            
            if (mediaResult.success && mediaResult.mediaInfoSet && mediaResult.mediaInfoSet.length > 0) {
                const mediaInfo = mediaResult.mediaInfoSet[0];
                
                if (mediaInfo.transcodeSet && mediaInfo.transcodeSet.length > 0) {
                    playUrl = mediaInfo.transcodeSet[0].url || '';
                } else if (mediaInfo.mediaUrl) {
                    playUrl = mediaInfo.mediaUrl;
                }
                
                if (playUrl) {
                    console.log('转码完成，播放 URL:', playUrl);
                    break;
                }
            }
        }
        
        return {
            success: true,
            fileId: fileId,
            vodURL: playUrl,
            message: '上传成功'
        };
        
    } catch (error) {
        console.error('VOD 上传失败:', error);
        return {
            success: false,
            error: `上传失败：${error.message}`
        };
    }
}

// ============================================================
// 数据迁移：为现有数据补充新字段默认值
// ============================================================

async function migrateAddNewFields() {
    const RESERVED_TAGS = ['官方合作', '官方', '精选', '精选教练', '官方合作教练'];
    const BASE_WEIGHTS = { official: 100, curated: 50, discovered: 10 };
    const log = { coaches: 0, videos: 0, invalidCategories: 0, cleanedTags: 0, fixedSourceType: 0 };

    const { data: categories } = await db.collection(COLLECTIONS.CATEGORIES).limit(500).get();
    const validCategoryIds = new Set(categories.map(c => c.id));
    const categoryMap = {};
    let catUpdated = 0;
    for (const cat of categories) {
        categoryMap[cat.id] = cat;
        if (cat.parentId === undefined || cat.parentId === null) {
            await db.collection(COLLECTIONS.CATEGORIES).where({ id: cat.id }).update({ parentId: '' });
            catUpdated++;
        }
    }
    log.categoriesFixed = catUpdated;

    const { data: coaches } = await db.collection(COLLECTIONS.COACHES).limit(500).get();
    const coachMap = {};
    for (const coach of coaches) {
        coachMap[coach.id] = coach;
        const updates = {};
        if (!coach.tier) updates.tier = 'curated';
        if (!coach.douyinId && coach.douyinId !== '') updates.douyinId = '';

        const tier = updates.tier || coach.tier || 'curated';
        const badges = [...(coach.badges || [])];
        const hadOfficial = badges.includes('official');
        if (tier === 'official_partner' && !hadOfficial) {
            badges.push('official');
            updates.badges = badges;
        } else if (tier !== 'official_partner' && hadOfficial) {
            updates.badges = badges.filter(b => b !== 'official');
        }

        if (Object.keys(updates).length > 0) {
            await db.collection(COLLECTIONS.COACHES).where({ id: coach.id }).update(updates);
            coachMap[coach.id] = { ...coach, ...updates };
            log.coaches++;
        }
    }

    const { data: videos } = await db.collection(COLLECTIONS.VIDEOS).limit(500).get();
    for (const video of videos) {
        const updates = {};

        const coach = video.coachId ? coachMap[video.coachId] : null;
        const coachTier = coach ? (coach.tier || 'curated') : null;

        if (coachTier === 'official_partner') {
            if (video.sourceType !== 'official') {
                updates.sourceType = 'official';
                updates.baseWeight = BASE_WEIGHTS.official;
                log.fixedSourceType++;
            }
        } else if (coachTier === 'pending') {
            if (video.sourceType !== 'discovered') {
                updates.sourceType = 'discovered';
                updates.baseWeight = BASE_WEIGHTS.discovered;
                log.fixedSourceType++;
            }
        } else if (coachTier === 'curated') {
            if (video.sourceType === 'official') {
                updates.sourceType = 'curated';
                updates.baseWeight = BASE_WEIGHTS.curated;
                log.fixedSourceType++;
            }
        }
        if (!video.sourceType && !updates.sourceType) updates.sourceType = 'curated';
        if (!video.sourceURL && video.sourceURL !== '') updates.sourceURL = '';
        if (!video.baseWeight && video.baseWeight !== 0 && !updates.baseWeight) {
            updates.baseWeight = BASE_WEIGHTS[updates.sourceType || video.sourceType || 'curated'] || 50;
        }

        if (video.categoryId && !validCategoryIds.has(video.categoryId)) {
            updates.categoryId = '';
            updates.parentCategoryId = '';
            log.invalidCategories++;
        }

        const effectiveCatId = updates.categoryId !== undefined ? updates.categoryId : video.categoryId;
        if (effectiveCatId && categoryMap[effectiveCatId]) {
            const expectedParent = categoryMap[effectiveCatId].parentId || '';
            if (video.parentCategoryId !== expectedParent) {
                updates.parentCategoryId = expectedParent;
            }
        }
        if (video.parentCategoryId === undefined || video.parentCategoryId === null) {
            if (updates.parentCategoryId === undefined) updates.parentCategoryId = '';
        }

        const currentTags = video.tags || [];
        const cleanedTags = currentTags.filter(t => !RESERVED_TAGS.includes(t));
        if (cleanedTags.length !== currentTags.length) {
            updates.tags = cleanedTags;
            log.cleanedTags++;
        }

        if (Object.keys(updates).length > 0) {
            await db.collection(COLLECTIONS.VIDEOS).where({ videoId: video.videoId }).update(updates);
            log.videos++;

            const finalSourceType = updates.sourceType || video.sourceType || 'curated';
            const finalBaseWeight = updates.baseWeight || video.baseWeight || BASE_WEIGHTS[finalSourceType];
            const stats = video.stats || {};
            const engagement = (stats.likes || 0) * 1 + (stats.favorites || 0) * 3 + (stats.comments || 0) * 2;
            await db.collection(COLLECTIONS.VIDEOS).where({ videoId: video.videoId }).update({
                'stats.score': finalBaseWeight + engagement
            });
        }
    }

    return {
        success: true,
        message: `迁移完成：${log.coaches} 个教练已更新，${log.videos} 个视频已更新`,
        details: {
            fixedSourceType: log.fixedSourceType,
            invalidCategoriesCleared: log.invalidCategories,
            reservedTagsCleaned: log.cleanedTags,
            categoriesFixedParentId: log.categoriesFixed || 0
        }
    };
}

async function migrateBackfillVodFileIds() {
    const { data: videos } = await db.collection(COLLECTIONS.VIDEOS).limit(500).get();
    const needFill = videos.filter(v => v.vodURL && (!v.vodFileId || v.vodFileId === ''));
    if (needFill.length === 0) {
        return { success: true, message: '所有视频已有 vodFileId，无需回填', matched: 0, total: videos.length };
    }

    const urlToVideoId = {};
    for (const v of needFill) {
        urlToVideoId[v.vodURL] = v.videoId;
    }

    const urlToFileId = {};
    let offset = 0;
    const pageSize = 20;
    while (true) {
        const searchResult = await vodRequest('SearchMedia', {
            Offset: offset,
            Limit: pageSize,
            Sort: { Field: 'CreateTime', Order: 'Desc' }
        });
        if (!searchResult.success) {
            return { success: false, error: 'SearchMedia 失败: ' + (searchResult.error || JSON.stringify(searchResult)) };
        }
        const mediaInfoSet = searchResult.MediaInfoSet || [];
        if (mediaInfoSet.length === 0) break;

        const fileIds = mediaInfoSet.map(m => m.FileId);
        const detailResult = await vodRequest('DescribeMediaInfos', { FileIds: fileIds });
        if (detailResult.success && detailResult.MediaInfoSet) {
            for (const info of detailResult.MediaInfoSet) {
                const fid = info.FileId;
                if (info.BasicInfo?.MediaUrl) urlToFileId[info.BasicInfo.MediaUrl] = fid;
                const transcodeSet = (info.TranscodeInfo?.TranscodeSet) || [];
                for (const t of transcodeSet) {
                    if (t.Url) urlToFileId[t.Url] = fid;
                }
            }
        }

        if (mediaInfoSet.length < pageSize) break;
        offset += pageSize;
    }

    let matched = 0;
    for (const v of needFill) {
        const fid = urlToFileId[v.vodURL];
        if (fid) {
            await db.collection(COLLECTIONS.VIDEOS).where({ videoId: v.videoId }).update({ vodFileId: fid });
            matched++;
        }
    }

    return {
        success: true,
        message: `回填完成：${matched}/${needFill.length} 个视频已匹配 VOD FileID`,
        matched,
        total: needFill.length,
        vodFilesScanned: Object.keys(urlToFileId).length
    };
}

// ============================================================
// 批量删除视频
// ============================================================
async function batchDeleteVideos({ videoIds }) {
    if (!videoIds || !Array.isArray(videoIds) || videoIds.length === 0) {
        return { success: false, error: '缺少 videoIds 数组' };
    }
    let deleted = 0;
    for (const videoId of videoIds) {
        await db.collection(COLLECTIONS.VIDEOS).where({ videoId })
            .update({ deleted: true, deletedAt: new Date() });
        await db.collection(COLLECTIONS.LIKES).where({ videoId }).remove();
        await db.collection(COLLECTIONS.FAVORITES).where({ videoId }).remove();
        await db.collection(COLLECTIONS.COMMENTS).where({ videoId }).remove();
        deleted++;
    }
    return { success: true, message: `已批量删除 ${deleted} 个视频`, deleted };
}

// ============================================================
// 批量填充缺失封面
// ============================================================
async function batchFillCovers() {
    const { data: videos } = await db.collection(COLLECTIONS.VIDEOS)
        .where({ deleted: _.neq(true) })
        .limit(500).get();

    const needCover = videos.filter(v => (!v.coverURL || v.coverURL === '') && v.vodFileId && v.vodFileId !== '');
    if (needCover.length === 0) {
        return { success: true, message: '所有有 FileID 的视频均已有封面', filled: 0 };
    }

    let filled = 0;
    for (let i = 0; i < needCover.length; i += 10) {
        const batch = needCover.slice(i, i + 10);
        const fileIds = batch.map(v => v.vodFileId);
        const result = await vodRequest('DescribeMediaInfos', { FileIds: fileIds });
        if (!result.success || !result.MediaInfoSet) continue;

        for (const info of result.MediaInfoSet) {
            const coverUrl = info.BasicInfo?.CoverUrl;
            if (!coverUrl) continue;
            const video = batch.find(v => v.vodFileId === info.FileId);
            if (video) {
                await db.collection(COLLECTIONS.VIDEOS)
                    .where({ videoId: video.videoId })
                    .update({ coverURL: coverUrl });
                filled++;
            }
        }
    }

    return { success: true, message: `已为 ${filled}/${needCover.length} 个视频填充封面`, filled, total: needCover.length };
}

// ============================================================
// 数据健康报告
// ============================================================
async function getDataHealthReport() {
    const { data: allVids } = await db.collection(COLLECTIONS.VIDEOS).limit(1000).get();

    const online = allVids.filter(v => !v.deleted);
    const softDeleted = allVids.filter(v => v.deleted === true);

    const noCover = online.filter(v => !v.coverURL || v.coverURL === '');
    const noFileId = online.filter(v => !v.vodFileId || v.vodFileId === '');
    const noCategory = online.filter(v => !v.categoryId || v.categoryId === '');
    const noCoachButRequired = online.filter(v =>
        (v.sourceType === 'official' || v.sourceType === 'curated') && (!v.coachId || v.coachId === '')
    );
    const noCoverButHasFileId = online.filter(v => (!v.coverURL || v.coverURL === '') && v.vodFileId && v.vodFileId !== '');

    const pick = (arr) => arr.slice(0, 50).map(v => ({ videoId: v.videoId, title: v.title }));

    return {
        success: true,
        report: {
            totalOnline: { count: online.length },
            softDeleted: { count: softDeleted.length, items: pick(softDeleted) },
            noCover: { count: noCover.length, items: pick(noCover), fixable: noCoverButHasFileId.length },
            noFileId: { count: noFileId.length, items: pick(noFileId) },
            noCategory: { count: noCategory.length, items: pick(noCategory) },
            noCoachButRequired: { count: noCoachButRequired.length, items: pick(noCoachButRequired) }
        }
    };
}
