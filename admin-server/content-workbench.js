(() => {
  'use strict';

  if (location.protocol !== 'https:' && !['localhost','127.0.0.1','::1','[::1]'].includes(location.hostname)) {
    location.replace(`https://www.mygolfai.com.cn/plaza/content-workbench.html${location.hash}`);
    return;
  }

  const API = '/plaza-api/videoPlaza';
  const TOKEN_KEY = 'content_workbench_token';
  const $ = (selector, root = document) => root.querySelector(selector);
  const $$ = (selector, root = document) => Array.from(root.querySelectorAll(selector));
  const escape = value => String(value ?? '').replace(/[&<>"']/g, character => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[character]);
  const statuses = { draft: '草稿', pending_review: '待审核', published: '已发布', offline: '已下架', rejected: '不采用' };
  const todoLabels = { pending_review: '待审核', media_pending: '正在检查素材', media_failed: '素材异常', candidate_review: '候选待复核', needs_attention: '存量待整理', draft: '草稿', rejected: '不采用' };
  const reviewReasonLabels = { no_media: '视频待获取', no_cover: '封面待补齐', quality_review: '初筛结果待复核', legacy_candidate: '原候选待复核' };
  const taskStatuses = { queued: '等待处理', pending: '等待处理', running: '正在处理', processing: '正在处理', completed: '已完成', success: '已完成', succeeded: '已完成', failed: '处理失败', error: '处理失败', cancelled: '已取消', pending_review: '待审核' };
  const roleNames = { editor: '内容编辑', manager: '高级管理员', owner: '负责人' };
  const actionNames = { 'video.save': '保存内容', 'video.publish': '发布视频', 'video.offline': '下架视频', 'video.restore': '恢复草稿', 'video.create': '新增视频', 'coach.save': '保存作者', 'category.save': '保存分类', 'import.create': '添加抓取任务', 'import.retry': '重试任务', 'feedback.resolve': '处理反馈', 'video.reject': '不采用视频', 'automation.save': '更新自动采集策略', 'automation.trigger': '安排一轮自动采集', 'video.refreshMedia': '刷新视频资料', SaveVideo: '保存内容', PublishVideo: '发布视频', OfflineVideo: '下架视频', RestoreVideo: '恢复草稿', CreateImport: '添加抓取任务', RetryTask: '重试任务', CommitUpload: '添加上传视频', SaveCoach: '保存作者', SaveCategory: '保存分类', ChangePassword: '修改密码', Login: '登录', Logout: '退出登录' };
  const taxonomyLabels = {
    swing: '挥杆', short_game: '短杆', putting: '推杆', course_strategy: '球场策略', rules: '规则', equipment: '装备', tour: '赛事', lifestyle: '高尔夫生活', fitness: '体能',
    slice: '右曲球', hook: '左曲球', fat_shot: '打厚', thin_shot: '打薄', distance: '击球距离', putting_distance: '推杆距离', putting_direction: '推杆方向', bunker_escape: '沙坑脱困', rhythm: '节奏',
    explanation: '讲解', demonstration: '示范', drill: '练习方法', analysis: '动作分析', highlights: '集锦', review: '评测', beginner: '初学', intermediate: '进阶', advanced: '高阶', all: '通用'
  };
  const routes = [
    { id: 'todos', label: '待办', icon: '☷' }, { id: 'library', label: '内容库', icon: '▦' },
    { id: 'add', label: '添加内容', icon: '＋' }, { id: 'authors', label: '作者', icon: '♙' },
    { id: 'questions', label: '相关问题', icon: '？', management: true },
    { id: 'classification', label: 'AI 分类优化', icon: '✧', learning: true },
    { id: 'categories', label: '分类维护', icon: '⊞', advanced: true },
    { id: 'automation', label: '自动采集', icon: '◈', advanced: true },
    { id: 'diagnostics', label: '处理任务', icon: '↻', advanced: true },
    { id: 'feedback', label: '反馈处理', icon: '◇', advanced: true },
    { id: 'audit', label: '操作历史', icon: '◷', advanced: true },
    { id: 'media-health', label: '视频健康周报', hiddenNav: true }
  ];
  let initialToken = '';
  try { initialToken = sessionStorage.getItem(TOKEN_KEY) || ''; } catch (_) { /* Browser storage is optional until login. */ }
  const state = {
    token: initialToken, staff: null, role: '', options: null, route: 'todos', routeVersion: 0,
    video: null, savedVideo: null, detailVersion: 0, detailDirty: false, detailBusy: false, qualityDirty: false, playbackFailed: false,
    filters: { query: '', status: '', categoryId: '', coachId: '', page: 1, pageSize: 18 },
    todoStatus: 'pending_review', todoPage: 1, authorQuery: '', authorPage: 1,
    taskStatus: 'failed', taskPage: 1, auditPage: 1, feedbackKind: 'error', feedbackResolved: false, selected: new Set(), videos: [], tasks: [],
    uploading: false, uploader: null, uploadFile: null, uploadResult: null, uploadedVideo: null, toastTimer: null,
    detailMediaTimer: null, uploadMediaTimer: null, detailMediaRequest: 0, uploadMediaRequest: 0,
    mediaHealthRunId: '', mediaHealthPage: 1
  };
  const detailHasUnsaved = () => state.detailDirty || state.qualityDirty;
  const advanced = () => ['manager', 'owner'].includes(state.role);
  const canApprove = () => state.role === 'owner' || asArray(state.staff?.capabilities).includes('classification.examples.approve') || state.staff?.canApproveClassificationExamples === true;
  const allowedRoute = item => item.learning ? advanced() || canApprove() : !item.advanced || advanced();
  const hasMore = () => advanced() || canApprove();
  const canManageQuestions = () => advanced() && (!Array.isArray(state.staff?.capabilities) || state.staff.capabilities.includes('question.manage'));
  const mutationIDs = new Map();
  function mutationId(operation,payload) {
    const key = JSON.stringify([operation,payload]);
    if (!mutationIDs.has(key)) { if (mutationIDs.size > 100) mutationIDs.delete(mutationIDs.keys().next().value); mutationIDs.set(key,globalThis.crypto?.randomUUID?.() || `${Date.now()}-${Math.random().toString(36).slice(2)}`); }
    return mutationIDs.get(key);
  }
  const staffName = () => state.staff?.displayName || state.staff?.username || '我的账号';
  const parentCategories = () => (state.options?.categories || []).filter(category => !category.parentId);
  const categories = () => state.options?.categories || [];
  const coaches = () => state.options?.coaches || [];
  const categoryName = id => categories().find(category => category.id === id)?.name || '';
  const coachName = video => video.coachName || coaches().find(coach => coach.id === video.coachId)?.name || video.sourceAuthorName || '作者待关联';
  const videoId = video => video.videoId || video.id || video._id || '';
  const workflow = video => video.workflowStatus || (Object.hasOwn(statuses, video.status) ? video.status : '') || (video.deleted || video.isAuthorized === false ? 'offline' : '');
  const asArray = value => Array.isArray(value) ? value : [];
  const list = (response, key) => asArray(response[key] ?? response.items);
  const totalLabel = (response, key) => Number.isFinite(Number(response.total)) && response.total !== null ? Number(response.total) : list(response, key).length;
  const safeURL = value => {
    try { const url = new URL(String(value || ''), location.origin); return ['http:', 'https:'].includes(url.protocol) && String(value || '').trim() ? url.href : ''; } catch (_) { return ''; }
  };
  const duration = value => { const seconds = Math.max(0, Math.round(Number(value) || 0)); return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`; };
  const mediaStatus = video => video?.mediaVerification?.status || (video?.mediaIntegrityRequired === true ? 'pending' : 'legacy');
  const mediaPending = video => ['pending', 'processing'].includes(mediaStatus(video));
  const mediaPublishBlocked = video => mediaPending(video) || mediaStatus(video) === 'failed' || video?.mediaIntegrityRequired === true && mediaStatus(video) !== 'verified';
  function mediaStatusCopy(video) {
    const status = mediaStatus(video), published = workflow(video) === 'published';
    if (status === 'verified') return { title: '完整性检查通过', copy: published ? '当前素材检查已通过，已发布状态保持不变。本次检查没有重新发布视频。' : '素材文件检查已通过。请继续审看内容、核对分类，完成后手动发布。', tone: 'verified' };
    if (status === 'failed') return { title: '素材异常', copy: published ? '这份视频未通过完整性检查，当前已发布状态保持不变，不会自动下架。请重试检查或联系管理员更换完整视频；重新发布前需检查通过。' : '这份视频未通过完整性检查，暂时不能发布。可以重试检查；仍未通过时，请联系管理员更换完整视频。', tone: 'failed' };
    if (mediaPending(video) || video?.mediaIntegrityRequired === true) return { title: '正在检查素材', copy: published ? '正在复查现有视频是否完整、能否正常播放。当前已发布状态保持不变，检查不会自动下架或重新发布。' : '正在检查视频是否完整、能否正常播放。通过后才会进入待审核，不会自动发布。你可以先补充内容资料。', tone: 'pending' };
    return { title: '尚无完整性检查记录', copy: '这条内容沿用原有素材，可以点击“检查素材”复查现有文件。更换视频后，需要先完成素材检查，再重新审看。', tone: 'legacy' };
  }
  function mediaStatusBadge(video) {
    if (mediaStatus(video) === 'legacy' && video?.mediaIntegrityRequired !== true) return '';
    const copy = mediaStatusCopy(video);
    return `<span class="badge media-status-badge ${copy.tone === 'verified' ? 'green' : copy.tone === 'failed' ? 'red' : 'amber'}">${escape(copy.title)}</span>`;
  }
  function mediaVerificationPanel(video, context = 'detail', error = '') {
    const copy = mediaStatusCopy(video), taskId = video?.mediaVerification?.taskId;
    const canRequest = context === 'detail' && !mediaPending(video) && (copy.tone !== 'failed' || !taskId) && !!safeURL(video.vodURL || video.videoURL || video.playURL);
    return `<section class="media-verification ${copy.tone}" data-media-status="${attr(mediaStatus(video))}" aria-live="polite"><strong>${escape(copy.title)}</strong><p>${escape(copy.copy)}</p>${error ? '<p class="media-status-read-error" role="alert">暂时无法读取检查进度，请重试。</p>' : ''}<div class="button-row">${canRequest ? button('check-media', copy.tone === 'legacy' ? '检查素材' : '重新检查素材', '', 'quiet') : ''}${copy.tone === 'failed' && taskId ? button('retry-task', '重新检查素材', `data-id="${attr(taskId)}" data-media="true"`, 'primary') : ''}${mediaPending(video) || copy.tone === 'failed' || error ? button('reload-media-verification', '刷新检查进度', `data-context="${attr(context)}"`, 'quiet') : ''}</div></section>`;
  }
  async function checkMedia(element) {
    if (!state.video || state.detailBusy || !state.staff) return;
    const current = state.video, id = videoId(current), expectedVodFileId = String(current.vodFileId || ''), expectedMediaRevision = Number(current.mediaRevision) || 0;
    const version = state.detailVersion, token = state.token;
    element.disabled = true;
    try {
      const response = await api('CheckMedia', { videoId: id, expectedVodFileId, expectedMediaRevision });
      if (!state.staff || token !== state.token || version !== state.detailVersion || !$('#video-dialog').open || videoId(state.video) !== id || String(state.video.vodFileId || '') !== expectedVodFileId || (Number(state.video.mediaRevision) || 0) !== expectedMediaRevision) return;
      if (!response.video || videoId(response.video) !== id) throw new Error('检查结果暂未确认');
      applyMediaSnapshot(state.video, response.video);
      if (state.savedVideo && videoId(state.savedVideo) === id) applyMediaSnapshot(state.savedVideo, response.video);
      $('#detail-media-verification').innerHTML = mediaVerificationPanel(state.video);
      detailControls(state.detailBusy); scheduleDetailMediaPoll();
      toast(response.duplicate ? '素材检查已在进行，无需重复添加' : '已安排素材检查，发布状态保持不变');
    } catch (error) {
      if (state.staff && token === state.token && version === state.detailVersion && $('#video-dialog').open) toast(error.code === 'MEDIA_TARGET_CHANGED' ? '视频素材已被更新，请重新打开视频后再检查。' : '暂时无法安排素材检查，请稍后重试。', true);
    } finally { if (element.isConnected) element.disabled = false; }
  }
  function stopMediaPolling() { clearTimeout(state.detailMediaTimer); clearTimeout(state.uploadMediaTimer); }
  function applyMediaSnapshot(current, latest) {
    // Verification has its own revision. Never replace the form or content revision while polling.
    for (const key of ['mediaVerification', 'mediaIntegrityRequired', 'mediaRevision']) if (Object.hasOwn(latest, key)) current[key] = latest[key];
  }
  function scheduleDetailMediaPoll() {
    clearTimeout(state.detailMediaTimer);
    if (state.staff && $('#video-dialog').open && mediaPending(state.video)) state.detailMediaTimer = setTimeout(refreshDetailMedia, 5000);
  }
  async function refreshDetailMedia() {
    clearTimeout(state.detailMediaTimer);
    if (!state.video || !state.staff || !$('#video-dialog').open) return;
    if (state.detailBusy) { scheduleDetailMediaPoll(); return; }
    const id = videoId(state.video), version = state.detailVersion, token = state.token, request = ++state.detailMediaRequest;
    try {
      const response = await api('VideoDetail', { videoId: id });
      if (!state.staff || token !== state.token || version !== state.detailVersion || request !== state.detailMediaRequest || !$('#video-dialog').open || videoId(state.video) !== id) return;
      if (state.detailBusy) { scheduleDetailMediaPoll(); return; }
      if (!response.video || videoId(response.video) !== id) throw new Error('检查状态暂未确认');
      applyMediaSnapshot(state.video, response.video);
      if (state.savedVideo && videoId(state.savedVideo) === id) applyMediaSnapshot(state.savedVideo, response.video);
      if ($('#detail-media-verification')) $('#detail-media-verification').innerHTML = mediaVerificationPanel(state.video);
      detailControls(false); scheduleDetailMediaPoll();
    } catch (_) {
      if (state.staff && token === state.token && version === state.detailVersion && request === state.detailMediaRequest && $('#video-dialog').open && $('#detail-media-verification')) $('#detail-media-verification').innerHTML = mediaVerificationPanel(state.video, 'detail', 'read_failed');
    }
  }
  function renderUploadedVideo() {
    const video = state.uploadedVideo, target = $('#upload-result');
    if (!video || !target || state.route !== 'add') return;
    target.innerHTML = `<div class="notice result-card">视频资料已保存，尚未发布。</div>${mediaVerificationPanel(video, 'upload')}${button('open-video', '继续补充与审看', `data-id="${attr(videoId(video))}"`, 'primary full')}`;
    clearTimeout(state.uploadMediaTimer);
    if (state.staff && mediaPending(video)) state.uploadMediaTimer = setTimeout(refreshUploadMedia, 5000);
  }
  async function refreshUploadMedia() {
    clearTimeout(state.uploadMediaTimer);
    if (!state.uploadedVideo || !state.staff || state.route !== 'add') return;
    const id = videoId(state.uploadedVideo), token = state.token, version = state.routeVersion, request = ++state.uploadMediaRequest;
    try {
      const response = await api('VideoDetail', { videoId: id });
      if (!state.staff || token !== state.token || version !== state.routeVersion || request !== state.uploadMediaRequest || state.route !== 'add' || videoId(state.uploadedVideo) !== id) return;
      if (!response.video || videoId(response.video) !== id) throw new Error('检查状态暂未确认');
      applyMediaSnapshot(state.uploadedVideo, response.video); renderUploadedVideo();
    } catch (_) {
      if (state.staff && token === state.token && version === state.routeVersion && request === state.uploadMediaRequest && state.route === 'add' && $('#upload-result')) $('#upload-result').innerHTML = `${mediaVerificationPanel(state.uploadedVideo, 'upload', 'read_failed')}${button('open-video', '继续补充与审看', `data-id="${attr(id)}"`, 'primary full')}`;
    }
  }
  const localDateInput = value => {
    if (!value) return ''; const parsed = new Date(value); if (!Number.isFinite(parsed.getTime())) return '';
    const offset = parsed.getTimezoneOffset() * 60000; return new Date(parsed.getTime() - offset).toISOString().slice(0, 16);
  };
  const date = value => {
    if (!value) return '时间未记录';
    if (value && typeof value === 'object') value = value.$date || value._seconds && value._seconds * 1000 || value.seconds && value.seconds * 1000 || value;
    const actual = typeof value === 'number' && value < 100000000000 ? value * 1000 : value;
    const parsed = new Date(actual); return Number.isFinite(parsed.getTime()) ? parsed.toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false }) : '时间未记录';
  };
  const attr = value => escape(value);
  const classificationUI = window.createContentClassificationUI?.({api,canApprove,advanced,categoryName,toast,confirm:confirmAction,
    isCurrent:version => state.routeVersion === version && state.route === 'classification' && !!state.staff,
    detailReady:() => !!state.staff && !detailHasUnsaved() && !state.detailBusy,
    reloadVideo:id => $('#video-dialog').open ? openVideo(id) : Promise.resolve()});
  const questionsUI = window.createContentQuestionsUI?.({api,canManage:canManageQuestions,coachName,toast,confirm:confirmAction,mutationId,
    isCurrent:version => state.routeVersion === version && state.route === 'questions' && !!state.staff,
    detailEditable:() => !!state.staff && !state.detailBusy && (!!safeURL(state.video?.vodURL || state.video?.videoURL || state.video?.playURL) || advanced() && !state.video?.legacyCandidate),
    onDetailDirty:() => { state.detailDirty = true; if ($('#save-state')) $('#save-state').textContent = '有尚未保存的修改'; },
    canChangeVideo:id => !($('#video-dialog').open && videoId(state.video || {}) === id && (detailHasUnsaved() || state.detailBusy)),
    onVideoChanged:(video,expectedRevision,response={}) => {
      if (!$('#video-dialog').open || !state.video || videoId(state.video) !== videoId(video) || detailHasUnsaved() || state.detailBusy || Number(state.video.revision) !== Number(expectedRevision)) return;
      for (const key of ['questionIds','questions','revision','updatedAt']) if (Object.hasOwn(video,key)) { state.video[key] = video[key]; if (state.savedVideo && videoId(state.savedVideo) === videoId(video)) state.savedVideo[key] = video[key]; }
      if (!Object.hasOwn(video,'questionIds')) for (const target of [state.video,state.savedVideo]) {
        if (!target || videoId(target) !== videoId(video)) continue;
        if (Array.isArray(video.questions)) target.questionIds = video.questions.map(question => question.questionId);
        else if (response.questionRefreshRequired) { delete target.questionIds; delete target.questions; }
      }
      if ($('#video-form')) questionsUI?.renderDetail({...response,video:state.video},$('#video-form'));
    }});
  function setToken(token) {
    state.token = token || '';
    try { if (token) sessionStorage.setItem(TOKEN_KEY, token); else sessionStorage.removeItem(TOKEN_KEY); } catch (_) { /* Continue with the in-memory session. */ }
  }
  function readableError(error) {
    const code = error?.code || '';
    if (['MEDIA_VERIFICATION_REQUIRED', 'MEDIA_CHECK_PENDING'].includes(code)) return '素材正在检查或尚未检查通过，暂时不能发布。请等待检查完成后再试。';
    if (code === 'MEDIA_INTEGRITY_FAILED') return '素材异常，暂时不能发布。请重新检查素材，或联系管理员更换完整视频。';
    if (['SESSION_REQUIRED', 'STAFF_SESSION_REQUIRED', 'STAFF_SESSION_EXPIRED', 'UNAUTHORIZED', 'AUTH_REQUIRED', 'STAFF_AUTH_REQUIRED'].includes(code)) return '登录已过期，请重新登录。';
    if (['FORBIDDEN', 'PERMISSION_DENIED', 'STAFF_FORBIDDEN'].includes(code)) return '你的账号暂时没有这项操作权限。';
    if (['CONFLICT', 'VIDEO_CONFLICT', 'EDIT_CONFLICT', 'VERSION_CONFLICT'].includes(code)) return '这条内容已被其他同事更新，请重新打开后再保存。';
    if (error?.name === 'AbortError') return '等待时间较长，请稍后重试。';
    if (error instanceof TypeError || /Failed to fetch|NetworkError|Load failed/i.test(error?.message || '')) return '连接失败，请检查网络后重试。';
    const message = String(error?.message || '');
    if (/[\u3400-\u9fff]/.test(message)) return message.slice(0, 280);
    return '暂时无法完成，请稍后重试。';
  }
  async function api(name, body = {}, options = {}) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), options.timeout || 45000);
    try {
      const headers = { 'Content-Type': 'application/json' };
      if (state.token && name !== 'Login') headers.Authorization = `Bearer ${state.token}`;
      const response = await fetch(API, { method: 'POST', credentials: 'same-origin', headers, body: JSON.stringify({ ...body, action: `contentWorkbench${name}` }), signal: controller.signal, cache: 'no-store' });
      let data;
      try { data = await response.json(); } catch (_) { throw new Error('工作台暂时无法连接，请稍后再试。'); }
      if (!response.ok || data.success !== true) {
        const error = new Error(typeof data.error === 'string' ? data.error : data.message || '暂时无法完成，请稍后重试。');
        error.code = data.code || (response.status === 401 ? 'STAFF_SESSION_REQUIRED' : '');
        if (response.status === 401 || ['STAFF_SESSION_EXPIRED', 'STAFF_SESSION_REQUIRED', 'STAFF_AUTH_REQUIRED'].includes(error.code)) {
          if (name !== 'Login') showLogin('登录已过期，请重新登录。');
        }
        throw error;
      }
      return data;
    } finally { clearTimeout(timeout); }
  }
  function toast(message, failed = false) {
    clearTimeout(state.toastTimer); const element = $('#toast');
    element.textContent = message; element.classList.toggle('error', failed); element.hidden = false;
    state.toastTimer = setTimeout(() => { element.hidden = true; }, 4200);
  }
  function loading(target = $('#page-content')) { target.innerHTML = '<div class="loading"><span class="spinner" aria-hidden="true"></span>正在加载…</div>'; }
  function pageError(error, target = $('#page-content')) {
    target.innerHTML = `<div class="empty"><h3>暂时没能加载</h3><p>${escape(readableError(error))}</p><div class="button-row"><button type="button" data-action="reload">重新加载</button></div></div>`;
  }
  function empty(title, copy = '', button = '') { return `<div class="empty"><h3>${escape(title)}</h3><p>${escape(copy)}</p>${button ? `<div class="button-row">${button}</div>` : ''}</div>`; }
  function pageHead(title, copy, action = '') { return `<div class="page-head"><div><span class="eyebrow">挥呗 · 内容工作台</span><h1>${escape(title)}</h1>${copy ? `<p class="muted">${escape(copy)}</p>` : ''}</div>${action ? `<div class="button-row">${action}</div>` : ''}</div>`; }
  function button(action, text, data = '', className = '') { return `<button type="button" data-action="${attr(action)}" ${data} class="${attr(className)}">${escape(text)}</button>`; }
  function badge(video) {
    const status = ['candidate_review', 'media_pending', 'media_failed'].includes(video.reviewBucket) ? video.reviewBucket : workflow(video), label = todoLabels[status] || statuses[status] || '状态待确认';
    return `<span class="badge ${status === 'published' ? 'green' : ['pending_review', 'draft', 'candidate_review', 'media_pending'].includes(status) ? 'amber' : ['rejected', 'offline', 'media_failed'].includes(status) ? 'red' : ''}">${escape(label)}</span>`;
  }
  function optionRows(values, selected, placeholder = '请选择') {
    return `<option value="">${escape(placeholder)}</option>${values.map(value => { const id = String(value.id ?? value.value ?? value); const name = value.label || value.name || taxonomyLabels[id] || id; return `<option value="${attr(id)}" ${id === String(selected || '') ? 'selected' : ''}>${escape(name)}</option>`; }).join('')}`;
  }
  function normalizeOptions(response) {
    const raw = response.options || response;
    return { ...raw, categories: asArray(raw.categories), coaches: asArray(raw.coaches),
      topics: asArray(raw.topics || raw.taxonomy?.topics), problems: asArray(raw.problems || raw.taxonomy?.problems),
      formats: asArray(raw.formats || raw.taxonomy?.formats), skillLevels: asArray(raw.skillLevels || raw.taxonomy?.skillLevels) };
  }
  async function getOptions(force = false) {
    if (!state.options || force) state.options = normalizeOptions(await api('GetOptions'));
    return state.options;
  }
  function showLogin(message = '') {
    questionsUI?.reset();
    stopMediaPolling(); state.detailBusy = false; state.detailDirty = false; state.qualityDirty = false; state.uploadedVideo = null; state.mediaHealthRunId = ''; state.mediaHealthPage = 1;
    setToken(''); state.staff = null; state.role = ''; state.options = null; state.routeVersion++; state.detailVersion++;
    $$('.drawer-dialog,.form-dialog,.confirm-dialog').forEach(dialog => { if (dialog.open) dialog.close(); });
    $$('video').forEach(video => video.pause());
    $('#app').hidden = true; $('#login-screen').hidden = false;
    $('#login-error').textContent = message; $('#login-error').hidden = !message;
    $('#login-form [name=password]').value = '';
  }
  function applyIdentity(response) {
    state.staff = response.staff || response.user || {};
    state.role = state.staff.role || response.role || '';
    if (!['editor', 'manager', 'owner'].includes(state.role)) throw new Error('账号权限尚未设置，请联系负责人。');
    $('#staff-name').textContent = staffName(); $('#role-label').textContent = roleNames[state.role];
  }
  async function startApp(identity) {
    applyIdentity(identity); $('#login-screen').hidden = true; $('#app').hidden = false;
    renderNav(); await navigate();
  }
  function renderNav() {
    const nav = item => { const active = state.route === item.id || item.id === 'todos' && state.route === 'media-health'; return `<a href="#${item.id}" class="nav-link ${active ? 'active' : ''}" ${active ? 'aria-current="page"' : ''}><span class="nav-icon" aria-hidden="true">${item.icon}</span>${escape(item.label)}</a>`; };
    $('#desktop-nav').innerHTML = routes.filter(item => !item.hiddenNav && allowedRoute(item)).map((item, index) => `${index === 4 ? '<div class="nav-divider"></div>' : ''}${nav(item)}`).join('') + (state.role === 'owner' ? '<a class="nav-link" href="./index.html#content-staff"><span class="nav-icon" aria-hidden="true">♧</span>人员管理</a>' : '');
    $('#mobile-nav').innerHTML = routes.slice(0, 5).map(nav).join('') + (hasMore() ? `<a href="#more" class="${['more', 'classification', 'categories', 'automation', 'diagnostics', 'feedback', 'audit'].includes(state.route) ? 'active' : ''}"><span class="nav-icon" aria-hidden="true">☰</span>更多</a>` : '');
  }
  async function navigate() {
    if (!state.staff) return;
    clearTimeout(state.uploadMediaTimer);
    const route = location.hash.slice(1).split('?')[0] || 'todos';
    const known = routes.find(item => item.id === route);
    state.route = route === 'more' && hasMore() ? 'more' : known && allowedRoute(known) ? route : 'todos';
    const version = ++state.routeVersion; renderNav(); $('#global-error').hidden = true; loading();
    try {
      await getOptions();
      if (version !== state.routeVersion || !state.staff) return;
      if (state.route === 'todos') await renderTodos(version);
      if (state.route === 'library') {
        await renderLibrary(version);
        const query = new URLSearchParams(location.hash.split('?')[1] || '');
        const preview = query.get('preview');
        if (version === state.routeVersion && state.staff && preview && preview.length <= 200) {
          history.replaceState(null, '', '#library');
          await openVideo(preview);
        }
      }
      if (state.route === 'add') renderAdd();
      if (state.route === 'authors') {
        await renderAuthors(version);
        const coachId = new URLSearchParams(location.hash.split('?')[1] || '').get('youtube');
        if (advanced() && version === state.routeVersion && coachId && coachId.length <= 160) {
          history.replaceState(null, '', '#authors');
          await openYouTubeConfig(coachId);
        }
      }
      if (state.route === 'categories') await renderCategories(version);
      if (state.route === 'automation') await renderAutomation(version);
      if (state.route === 'diagnostics') await renderTasksPage(version);
      if (state.route === 'audit') await renderAuditPage(version);
      if (state.route === 'feedback') await renderFeedback(version);
      if (state.route === 'media-health') await renderMediaHealth(version);
      if (state.route === 'questions') { if (!questionsUI) throw new Error('问题库页面暂时无法加载，请刷新页面重试。'); await questionsUI.renderPage($('#page-content'),version); }
      if (state.route === 'classification') { if (!classificationUI) throw new Error('分类优化页面未能加载，请刷新页面重试。'); await classificationUI.renderPage($('#page-content'),version); }
      if (state.route === 'more') renderMore();
    } catch (error) { if (version === state.routeVersion && state.staff) pageError(error); }
  }
  function renderMore() {
    $('#page-content').innerHTML = pageHead('更多管理', '按需要进入问题库、分类维护、分类样例与操作历史。') + `<div class="form-stack">${routes.filter(route => route.advanced || route.learning).filter(allowedRoute).map(route => `<a href="#${route.id}" class="card padded button-link">${escape(route.label)}　›</a>`).join('')}${state.role === 'owner' ? '<a href="./index.html#content-staff" class="card padded button-link">人员管理　›</a>' : ''}</div>`;
  }
  function videoCards(videos, selectable = false) {
    if (!videos.length) return empty('暂无符合条件的内容', '可以调整筛选条件，或添加新的内容。', '<a class="button-link" href="#add">添加内容</a>');
    return `<div class="video-grid">${videos.map(video => {
      const id = videoId(video), cover = safeURL(video.coverURL), category = [categoryName(video.parentCategoryId), categoryName(video.categoryId)].filter(Boolean).join(' · ');
      const candidate = video.reviewBucket === 'candidate_review', reasons = asArray(video.reviewReasons);
      const playable = !!safeURL(video.vodURL || video.videoURL || video.playURL) && !reasons.includes('no_media');
      const knownDuration = playable && Number.isFinite(Number(video.duration)) && Math.round(Number(video.duration)) > 0;
      return `<article class="card video-card${candidate ? ' candidate-card' : ''}">${selectable ? `<label class="card-select"><input type="checkbox" aria-label="选择 ${attr(video.title || '视频')}" data-select-video="${attr(id)}" ${state.selected.has(id) ? 'checked' : ''}></label>` : ''}<button type="button" class="video-open" data-action="open-video" data-id="${attr(id)}"><div class="video-cover">${cover ? `<img src="${attr(cover)}" loading="lazy" alt="" referrerpolicy="no-referrer">` : `<span>${candidate ? '封面待补齐' : '暂无封面'}</span>`}${knownDuration ? `<span class="duration">${duration(video.duration)}</span>` : ''}${playable ? '<span class="cover-play" aria-hidden="true">▶</span>' : '<span class="cover-pending">查看并继续处理</span>'}</div><div class="video-card-copy">${badge(video)}${['media_pending', 'media_failed'].includes(video.reviewBucket) ? '' : mediaStatusBadge(video)}${!candidate && video.qualityStatus === 'hidden' ? ' <span class="badge red">需要质量复审</span>' : ''}<h3>${escape(video.title || '未命名视频')}</h3>${candidate ? `<div class="review-reasons">${[...new Set(reasons.length ? reasons : ['quality_review'])].map(reason => `<span class="badge amber">${escape(reviewReasonLabels[reason] || '资料需复核')}</span>`).join('')}</div>` : ''}<div class="video-meta">${escape(coachName(video))}</div><div class="video-meta">${escape(category || '分类待完善')}</div></div></button></article>`;
    }).join('')}</div>`;
  }
  function pagination(response, page, pageSize, kind, key = 'videos') {
    const total = totalLabel(response, key), more = response.hasMore === true || total > page * pageSize || response.total === undefined && list(response, key).length >= pageSize;
    return `<div class="pagination">${button('page', '上一页', `data-kind="${kind}" data-page="${page - 1}" ${page <= 1 ? 'disabled' : ''}`)}<span>第 ${page} 页${response.total !== undefined ? ` · 共 ${total} 条` : ''}</span>${button('page', '下一页', `data-kind="${kind}" data-page="${page + 1}" ${!more ? 'disabled' : ''}`)}</div>`;
  }
  async function renderTodos(version) {
    const status = state.todoStatus, page = state.todoPage;
    const [videosResult, overviewResult, healthResult] = await Promise.allSettled([api('ListVideos', { status, page, pageSize: 12 }), api('GetOverview'), api('GetMediaHealthOverview')]);
    if (version !== state.routeVersion) return;
    if (videosResult.status !== 'fulfilled') throw videosResult.reason;
    const response = videosResult.value;
    const overview = overviewResult.status === 'fulfilled' && overviewResult.value.overview && typeof overviewResult.value.overview === 'object' ? overviewResult.value.overview : null;
    const overviewError = overviewResult.status === 'rejected' ? readableError(overviewResult.reason) : overview ? '' : '统计资料暂未返回，请重试。';
    state.videos = list(response, 'videos'); state.selected.clear();
    $('#page-content').innerHTML = pageHead('今天，一起把好内容整理好', '先审看，再分类。保存整理结果后，由你确认发布。', '<a class="button-link" href="#add">＋ 添加内容</a>') + '<div class="section-shortcuts"><a href="#questions">App相关问题　›</a><span>查看问题库与视频关联</span></div>' +
      renderOverview(overview, status, overviewError) + renderMediaHealthEntry(healthResult.status === 'fulfilled' ? healthResult.value : null) + `<div class="notice">定时采集的合格视频会自动发布。手动添加的草稿、缺少资料或检查未通过的内容可在下方处理。</div><div class="tabs" aria-label="待办筛选">${Object.entries(todoLabels).map(([id, name]) => `<button type="button" data-action="todo-status" data-status="${id}" aria-pressed="${status === id}" class="${status === id ? 'selected' : ''}"><span>${escape(name)}</span><span class="tab-count">${overviewCount(overview, id)}</span></button>`).join('')}</div><div class="section-heading"><h2>${escape(todoLabels[status] || '待办内容')}</h2><span class="small muted">${response.total !== undefined ? `${totalLabel(response, 'videos')} 条内容` : '逐条审看，认真整理'}</span></div>${videoCards(state.videos)}${state.videos.length ? pagination(response, page, 12, 'todo') : ''}`;
    bindImageFallback();
  }
  function overviewCount(overview, key) {
    const value = overview?.[key];
    return value !== undefined && value !== null && value !== '' && Number.isFinite(Number(value)) && Number(value) >= 0 ? String(Number(value)) : '—';
  }
  function mediaHealthRunLabel(status) { return status === 'running' ? '检查与处理进行中' : status === 'completed' ? '本轮已完成' : '尚无检查结果'; }
  function renderMediaHealthEntry(response) {
    const overview = response?.overview, available = !!overview && typeof overview === 'object';
    return `<section id="media-health-entry" class="card media-health-entry"><div><h2>视频健康周报</h2><p class="small muted">${available ? escape(overview.latestRunId ? mediaHealthRunLabel(overview.latestRunStatus) : '首次周报尚未生成') : '周报暂时无法读取'}${available && overview.nextScheduledAt ? ` · 下次计划检查：${date(overview.nextScheduledAt)}` : ''}</p><div class="health-entry-counts">${[['confirmedBad','发现异常'],['repaired','已修复'],['quarantined','已隔离']].map(([key,label]) => `<span>${label} <strong class="health-stat-value">${overviewCount(overview?.totals,key)}</strong></span>`).join('')}</div>${!available ? `<p class="health-read-error small" role="alert">暂时无法读取周报，不代表视频都正常。${button('reload-media-health','重新读取','','quiet')}</p>` : ''}</div><a href="#media-health" class="button-link">查看健康报告　›</a></section>`;
  }
  function healthTargetMessage(target) {
    const value = String(target.safeMessage || '').trim();
    if (/[\u3400-\u9fff]/.test(value) && !/https?:\/\/|token[=:]|authorization|bearer|signature|secret/i.test(value)) return value.slice(0,280);
    return {verified:'完整性检查已通过。',repaired:'已换用通过检查的完整素材，原视频资料保留。',quarantined:'异常内容已隔离，记录保留供后续核对。',unverified:'暂时无法确认结果，后续仍需重试或人工核对。',confirmed_bad:'已确认素材异常，正在等待恢复或隔离处理。',pending:'仍在等待检查或处理，尚未计为通过。'}[target.outcome] || '检查结果尚待确认。';
  }
  function mediaHealthTargets(targets) {
    const labels={verified:'检查通过',repaired:'已修复',quarantined:'已隔离',unverified:'暂未确认',confirmed_bad:'发现异常 · 处理中',pending:'等待检查或处理'};
    return targets.map(target => `<article class="card health-target-row"><div><span class="badge ${['verified','repaired'].includes(target.outcome)?'green':['quarantined','confirmed_bad'].includes(target.outcome)?'red':'amber'}">${escape(labels[target.outcome]||'结果待确认')}</span><h3>${escape(target.title||'未命名视频')}</h3><p>${escape(healthTargetMessage(target))}</p>${target.checkedAt?`<small class="muted">检查于 ${date(target.checkedAt)}</small>`:''}</div>${target.videoId?button('open-video','查看视频',`data-id="${attr(target.videoId)}"`):''}</article>`).join('');
  }
  async function renderMediaHealth(version) {
    const response=await api('GetMediaHealthOverview');
    if(version!==state.routeVersion||!state.staff)return;
    const overview=response.overview;
    if(!overview||typeof overview!=='object')throw new Error('健康周报暂未返回，请稍后重试。');
    const runs=asArray(response.runs);
    if(!state.mediaHealthRunId||state.mediaHealthRunId!==overview.latestRunId&&!runs.some(run=>run.runId===state.mediaHealthRunId)){state.mediaHealthRunId=overview.latestRunId||runs[0]?.runId||'';state.mediaHealthPage=1;}
    const selected=state.mediaHealthRunId,page=state.mediaHealthPage;
    let report=null,readError=false;
    if(selected)try { report=await api('GetMediaHealthRun',{runId:selected,page,pageSize:20}); } catch(_) { readError=true; }
    if(version!==state.routeVersion||!state.staff)return;
    if(selected&&(!report?.run||!Array.isArray(report.targets)))readError=true;
    const run=report?.run||runs.find(run=>run.runId===selected),totals=run?.totals||(selected===overview.latestRunId?overview.totals:null);
    const fields=[['discovered','已纳入检查'],['verified','检查通过'],['confirmedBad','发现异常'],['repaired','已修复'],['quarantined','已隔离'],['unverified','暂未确认'],['pending','处理未完成']];
    $('#page-content').innerHTML=pageHead('视频健康周报','查看每周检查、自动修复、隔离与待确认的结果。','<a class="button-link" href="#todos">返回待办</a>')+`<section id="media-health-panel"><div class="notice"><strong>${escape(selected?mediaHealthRunLabel(run?.status||overview.latestRunStatus):'还没有健康报告')}</strong><p>发现异常是累计记录，修复或隔离后仍保留在其中，统计可能重叠，不能相加作为内容总数。未完成和暂未确认不计为检查通过。</p>${overview.nextScheduledAt?`<p>下次计划检查：${date(overview.nextScheduledAt)}</p>`:''}</div>${runs.length?`<label class="health-run-select">查看哪一轮报告<select id="media-health-run">${runs.map(item=>`<option value="${attr(item.runId)}" ${item.runId===selected?'selected':''}>${date(item.startedAt)} · ${escape(mediaHealthRunLabel(item.status))}</option>`).join('')}</select></label>`:''}<div class="summary-grid health-summary">${fields.map(([key,label])=>`<div class="card summary-card" data-health-stat="${key}"><span>${label}</span><strong class="health-stat-value">${overviewCount(totals,key)}</strong></div>`).join('')}</div><p class="small muted health-scope-copy">“已纳入检查”是本轮已扫描到的条目；进行中时不代表已覆盖全库。${run?.startedAt?`本轮开始：${date(run.startedAt)}。`:''}${run?.completedAt?`完成于：${date(run.completedAt)}。`:''}</p>${readError?`<div id="media-health-run-error" class="notice amber" role="alert">逐条结果暂时无法读取，尚未把缺失结果算为通过。${button('reload-media-health','重新读取','','quiet')}</div>`:!selected?empty('还没有健康报告','首次检查完成后，会在这里显示本轮结果。'):asArray(report?.targets).length?`<div class="health-target-list">${mediaHealthTargets(report.targets)}</div>${pagination(report,page,20,'health','targets')}`:empty('本页还没有检查结果','检查进行中时，稍后刷新可查看最新结果。')}${selected?button('reload-media-health','刷新报告','','quiet'):''}</section>`;
    $('#media-health-run')?.addEventListener('change',event=>{state.mediaHealthRunId=event.target.value;state.mediaHealthPage=1;navigate();});
  }
  function renderOverview(overview, status, error = '') {
    return `<section id="content-overview" aria-label="全库统计"><div class="overview-heading"><h2>全库统计</h2><span class="small muted">不受当前分页和筛选影响</span></div><div class="summary-grid">${[['published', '已发布', 'published'], ['pending_review', '待审核', 'pending_review'], ['candidate_review', '候选待复核', 'candidate_review'], ['total', '内容总数', 'all']].map(([key, label, filter]) => `<button type="button" class="card summary-card ${status === key ? 'selected' : ''}" data-action="overview-filter" data-status="${filter}" aria-label="${label}，全库 ${overviewCount(overview, key)} 条"><span>${label}</span><strong class="overview-value">${overviewCount(overview, key)}</strong></button>`).join('')}</div>${error ? `<div id="overview-error" class="notice amber" role="alert"><span>全库统计暂时无法读取。${escape(error)}</span>${button('reload-overview', '重新读取', '', 'quiet')}</div>` : ''}</section>`;
  }
  function applyOverviewFilter(status) {
    if (['pending_review', 'candidate_review'].includes(status)) {
      state.todoStatus = status; state.todoPage = 1;
      if (location.hash === '#todos' || !location.hash) navigate(); else location.hash = 'todos';
      return;
    }
    if (!['published', 'all'].includes(status)) return;
    state.filters = { ...state.filters, query: '', status: status === 'all' ? '' : status, categoryId: '', coachId: '', page: 1 };
    state.selected.clear();
    if (location.hash === '#library') navigate(); else location.hash = 'library';
  }
  function filtersForm() {
    const filters = state.filters;
    return `<form id="library-filters" class="card toolbar"><label class="search-label">查找内容<input name="query" type="search" value="${attr(filters.query)}" placeholder="搜索标题、关键词"></label><label>状态<select name="status">${optionRows(Object.entries(statuses).map(([id, name]) => ({ id, name })), filters.status, '所有状态')}</select></label><label>分类<select name="categoryId">${optionRows(categories().map(category => ({ ...category, name: `${category.parentId ? '　' : ''}${category.name}` })), filters.categoryId, '所有分类')}</select></label><label>作者<select name="coachId">${optionRows(coaches(), filters.coachId, '所有作者')}</select></label><div class="button-row">${button('reset-filters', '重置')}<button type="submit" class="primary">查找</button></div></form>`;
  }
  async function renderLibrary(version) {
    const response = await api('ListVideos', state.filters);
    if (version !== state.routeVersion) return;
    state.videos = list(response, 'videos');
    $('#page-content').innerHTML = pageHead('内容库', '查找视频，检查资料，随时更新整理结果。', '<a class="button-link" href="#add">＋ 添加内容</a>') + '<div class="section-shortcuts"><a href="#questions">App相关问题　›</a><span>查看问题库与视频关联</span></div>' + filtersForm() + `<div id="bulk-bar"></div>${advanced() ? `<div class="button-row" style="margin-bottom:14px"><label class="check-line"><input type="checkbox" id="select-page">选择这一页</label><span class="small muted">批量操作会逐条确认结果</span></div>` : ''}${videoCards(state.videos, advanced())}${state.videos.length ? pagination(response, state.filters.page, state.filters.pageSize, 'library') : ''}`;
    renderBulkBar(); bindImageFallback();
    $('#library-filters').addEventListener('submit', event => { event.preventDefault(); const values = Object.fromEntries(new FormData(event.target)); state.filters = { ...state.filters, ...values, page: 1 }; state.selected.clear(); navigate(); });
    $('#select-page')?.addEventListener('change', event => { state.videos.forEach(video => event.target.checked ? state.selected.add(videoId(video)) : state.selected.delete(videoId(video))); $$('[data-select-video]').forEach(input => { input.checked = event.target.checked; }); renderBulkBar(); });
  }
  function renderBulkBar() {
    const element = $('#bulk-bar'); if (!element) return;
    element.innerHTML = advanced() && state.selected.size ? `<div class="bulk-bar"><strong>已选 ${state.selected.size} 条</strong>${button('bulk-category', '批量分类')}${button('bulk-offline', '批量下架', '', 'danger')}${button('clear-selection', '取消选择', '', 'quiet')}</div>` : '';
  }
  function renderAdd() {
    $('#page-content').innerHTML = pageHead('添加内容', '粘贴抖音视频链接，或上传自己的视频。素材检查通过后，再进入待审核。') + `<div class="split-layout"><div class="form-stack"><section class="card padded"><span class="eyebrow">方式一</span><h2>从抖音添加</h2><p class="muted small" style="margin:8px 0 20px">复制视频或作者主页的分享内容，粘贴到下方。</p><form id="import-form" class="form-stack"><label>添加类型<select name="kind"><option value="video">单条视频</option><option value="author">作者主页中的视频</option></select></label><label>分享链接<textarea name="url" rows="3" placeholder="粘贴抖音分享链接或分享文字" required maxlength="4000"></textarea></label><label>关联作者（选填）<select name="coachId">${optionRows(coaches(), '', '稍后关联作者')}</select></label><div id="import-error" class="inline-error" role="alert" hidden></div><button type="submit" class="primary">添加抓取任务</button></form><div id="import-result"></div></section><section class="card padded"><span class="eyebrow">方式二</span><h2>上传视频</h2><p class="muted small" style="margin:8px 0 20px">文件上传后会自动检查完整性。检查期间可以补充资料，通过后再审看与发布。</p><form id="upload-form" class="form-stack"><label class="file-drop"><p>选择本地视频文件</p><input name="media" type="file" accept="video/*" required><span class="small muted">建议使用 MP4 格式。上传期间请保持页面打开。</span></label><label>视频名称<input name="title" placeholder="给视频起一个清楚的名字" maxlength="150" required></label><label>作者<select name="coachId">${optionRows(coaches(), '', '稍后关联作者')}</select></label><label>封面图片（选填）<input name="cover" type="file" accept="image/jpeg,image/png,image/webp"><small class="field-hint">不选时尝试从视频生成封面。</small></label><div id="upload-progress" hidden><p id="upload-progress-copy" class="small muted"></p><div class="progress-track" role="progressbar" aria-label="上传进度" aria-valuemin="0" aria-valuemax="100" aria-valuenow="0"><span style="width:0%"></span></div></div><div id="upload-error" class="inline-error" role="alert" hidden></div><button type="submit" class="primary" id="upload-button">开始上传</button></form><div id="upload-result"></div></section></div><aside class="card padded" style="align-self:start"><h3>整理一条视频，只需几步</h3><ol class="guide-list"><li>添加视频，等待素材检查通过。</li><li>完整审看，核对作者与视频内容。</li><li>选择分类、适用水平与教学标签。</li><li>确认质量和来源，保存后手动发布。</li></ol><p class="notice" style="margin-top:22px;margin-bottom:0">来源资料不完整时会提醒补齐；明确受限或已过期的内容不能发布。</p>${advanced() ? '<a href="#diagnostics" class="button-link full" style="margin-top:16px">查看处理任务　›</a>' : ''}</aside></div>`;
    $('#import-form').addEventListener('submit', submitImport);
    $('#upload-form').addEventListener('submit', submitUpload);
    if (!state.uploadResult) renderUploadedVideo();
    if (state.uploadResult) $('#upload-result').innerHTML = `<div class="notice amber result-card">有一个已上传的视频尚未完成资料登记，请先重试登记。</div>${button('retry-upload-commit', '重试登记资料', '', 'full')}`;
    $('#upload-form [name=media]').addEventListener('change', event => { const file = event.target.files[0]; if (file && !$('#upload-form [name=title]').value) $('#upload-form [name=title]').value = file.name.replace(/\.[^.]+$/, '').slice(0, 150); });
  }
  async function submitImport(event) {
    event.preventDefault(); const form = event.target, submit = $('button[type=submit]', form); const values = Object.fromEntries(new FormData(form));
    if (!/https?:\/\//i.test(values.url)) { setFormError('#import-error', '请粘贴包含视频链接的分享内容。'); return; }
    submit.disabled = true; submit.textContent = '正在添加…'; setFormError('#import-error', '');
    try {
      const response = await api('CreateImport', values);
      const task = response.task;
      if (!task) throw new Error('任务结果暂未返回，请在待办或处理任务中确认，避免重复添加。');
      $('#import-result').innerHTML = `<div class="notice result-card"><strong>任务已添加</strong><p>处理完成后，视频会进入待审核。</p></div>${renderTask(task)}`;
      toast('已添加抓取任务'); form.reset();
    } catch (error) { setFormError('#import-error', readableError(error)); }
    finally { submit.disabled = false; submit.textContent = '添加抓取任务'; }
  }
  function setFormError(selector, message) { const target = $(selector); if (target) { target.textContent = message; target.hidden = !message; } }
  function uploadProgress(percent, message) {
    const root = $('#upload-progress'); if (!root) return;
    root.hidden = false; $('#upload-progress-copy').textContent = message;
    const actual = Math.min(100, Math.max(0, percent)); $('.progress-track', root).setAttribute('aria-valuenow', String(actual)); $('.progress-track>span', root).style.width = `${actual}%`;
  }
  let uploadSDKPromise = null;
  function ensureUploadSDK() {
    if (window.TcVod) return Promise.resolve();
    if (uploadSDKPromise) return uploadSDKPromise;
    uploadSDKPromise = new Promise((resolve,reject) => {
      const script=document.createElement('script');script.src='vendor/vod-js-sdk-v6.js';script.async=true;
      const timer=setTimeout(()=>{script.remove();reject(new Error('上传组件加载较慢，请稍后重试。'));},30000);
      script.onload=()=>{clearTimeout(timer);if(window.TcVod)resolve();else reject(new Error('上传组件暂时不可用，请稍后重试。'));};
      script.onerror=()=>{clearTimeout(timer);script.remove();reject(new Error('上传组件未能加载，请检查网络后重试。'));};
      document.head.appendChild(script);
    }).catch(error=>{uploadSDKPromise=null;throw error;});
    return uploadSDKPromise;
  }
  async function mediaInfo(file, withCover) {
    return new Promise(resolve => {
      const video = document.createElement('video'); const objectURL = URL.createObjectURL(file); let done = false; let seconds = 0;
      const finish = cover => { if (done) return; done = true; clearTimeout(timeout); video.pause(); video.removeAttribute('src'); video.load(); URL.revokeObjectURL(objectURL); resolve({ duration: seconds, cover }); };
      const timeout = setTimeout(() => finish(null), 12000);
      video.muted = true; video.preload = 'auto'; video.playsInline = true;
      video.addEventListener('error', () => finish(null), { once: true });
      video.addEventListener('loadedmetadata', () => { seconds = Number.isFinite(video.duration) ? video.duration : 0; if (!withCover) finish(null); }, { once: true });
      video.addEventListener('loadeddata', () => {
        if (!withCover || !video.videoWidth || !video.videoHeight) { finish(null); return; }
        try {
          const canvas = document.createElement('canvas'), ratio = Math.min(1, 1280 / video.videoWidth);
          canvas.width = Math.round(video.videoWidth * ratio); canvas.height = Math.round(video.videoHeight * ratio);
          canvas.getContext('2d').drawImage(video, 0, 0, canvas.width, canvas.height);
          canvas.toBlob(blob => finish(blob ? new File([blob], 'video-cover.jpg', { type: 'image/jpeg' }) : null), 'image/jpeg', .86);
        } catch (_) { finish(null); }
      }, { once: true });
      video.src = objectURL;
    });
  }
  async function submitUpload(event) {
    event.preventDefault(); if (state.uploading) return;
    if (state.uploadResult) { setFormError('#upload-error', '上一个视频的资料尚未登记完成，请先点击“重试登记资料”。'); return; }
    const form = event.target, file = form.elements.media.files[0], cover = form.elements.cover.files[0], title = form.elements.title.value.trim();
    if (!file || !title) return;
    state.uploadedVideo = null; clearTimeout(state.uploadMediaTimer); $('#upload-result').innerHTML = '';
    state.uploading = true; setFormError('#upload-error', ''); const controls = $$('input,select,button', form); controls.forEach(control => { control.disabled = true; });
    const capturedToken = state.token, coachId = form.elements.coachId.value;
    try {
      uploadProgress(0, '正在准备上传组件…'); await ensureUploadSDK();
      uploadProgress(0, '正在准备视频…'); const info = await mediaInfo(file, !cover);
      const signature = await api('GetUploadSignature'); if (!signature.signature) throw new Error('暂时无法开始上传，请稍后重试。');
      if (capturedToken !== state.token) throw new Error('登录状态已变化，请重新登录后上传。');
      const Constructor = window.TcVod.default || window.TcVod;
      const sdk = new Constructor({ enableRaceRegion: false, getSignature: () => Promise.resolve(signature.signature) });
      const uploader = sdk.upload({ mediaFile: file, coverFile: cover || info.cover || undefined, mediaName: title, dynamicAccelerate: false });
      state.uploader = uploader;
      uploader.on('media_progress', progress => { const percent = Math.round((progress.percent || 0) * 100); uploadProgress(percent, `正在上传视频 ${percent}%`); });
      uploader.on('media_upload', () => uploadProgress(100, '视频已上传，正在登记资料…'));
      const uploaded = await uploader.done();
      const vodFileId = uploaded.fileId || uploaded.FileId || uploaded.media?.fileId || uploaded.video?.fileId;
      if (!vodFileId) throw new Error('上传结果暂未确认，请联系管理员检查，避免重复上传。');
      const video = { title, vodFileId, vodURL: uploaded.video?.url || uploaded.video?.Url || uploaded.media?.url || uploaded.mediaUrl || uploaded.url || '', coverURL: uploaded.cover?.url || uploaded.cover?.Url || '', duration: info.duration, coachId, rightsStatus: 'unknown' };
      state.uploadResult = video;
      if (capturedToken !== state.token) throw new Error('登录状态已变化，文件已上传。请联系管理员确认登记结果。');
      const response = await api('CommitUpload', { video });
      if (!response.video || !videoId(response.video)) throw new Error('文件已上传，但资料登记结果暂未确认，请联系管理员检查。');
      state.uploadResult = null;
      state.uploadedVideo = response.video;
      uploadProgress(100, mediaPending(response.video) ? '文件已上传，正在检查素材。通过后才能进入待审核。' : '文件已上传，请查看素材检查结果。');
      renderUploadedVideo(); toast('视频资料已保存，尚未发布');
      form.reset();
    } catch (error) {
      const message = readableError(error); setFormError('#upload-error', message);
      if (state.uploadResult) $('#upload-result').innerHTML = `<div class="notice amber result-card">文件已经上传，登记资料失败。请先重试登记，避免重复上传。</div>${button('retry-upload-commit', '重试登记资料', '', 'full')}`;
    } finally { state.uploading = false; state.uploader = null; controls.forEach(control => { control.disabled = false; }); }
  }
  async function retryUploadCommit(element) {
    if (!state.uploadResult) return;
    element.disabled = true;
    try {
      const response = await api('CommitUpload', { video: state.uploadResult });
      if (!response.video || !videoId(response.video)) throw new Error('登记结果暂未确认，请联系管理员检查。');
      state.uploadResult = null; setFormError('#upload-error', '');
      state.uploadedVideo = response.video; renderUploadedVideo();
    } catch (error) { setFormError('#upload-error', readableError(error)); element.disabled = false; }
  }
  function renderTask(task) {
    const id = task.taskId || task.id || task._id || '', status = task.status || '', failure = ['failed', 'error'].includes(status), video = task.resultVideoId || task.videoId || task.result?.videoId;
    const verification = task.kind === 'verify_media';
    const error = verification ? '' : task.friendlyError || task.errorMessage || task.lastError || task.error;
    const errorText = typeof error === 'string' ? readableError(new Error(error)) : error?.message ? readableError(new Error(error.message)) : failure ? '处理未完成，请重试或请管理员协助。' : '';
    const publication = task.stage === 'published' ? '已在视频广场发布' :
      task.publicationIssue || task.stage === 'publish_exception' ? '未发布。' + (task.publicationIssue || '需处理异常') : '';
    const verificationNote = failure ? '素材检查未通过，请重试检查；仍有异常时请联系管理员更换完整视频。' :
      ['completed', 'success', 'succeeded'].includes(status) ? '素材检查已完成，请查看视频的检查结果。' : '正在检查素材。';
    const message = publication || (verification ? verificationNote : errorText || task.message || task.stageLabel || '处理完成后可进入视频继续整理。');
    return `<article class="card task-row"><div class="task-copy"><span class="badge ${failure ? 'red' : ['completed', 'success', 'succeeded'].includes(status) ? 'green' : 'amber'}">${escape(taskStatuses[status] || '状态待确认')}</span><h3>${escape(task.title || task.videoTitle || task.sourceTitle || '视频处理任务')}</h3><p>${escape(message)}</p><p class="task-progress">${date(task.updatedAt || task.createdAt)}${advanced() && task.step ? ` · ${escape(task.stepLabel || '处理中')}` : ''}</p></div><div class="button-row">${video ? button('open-video', '查看视频', `data-id="${attr(video)}"`) : ''}${failure && id ? button('retry-task', '重试', `data-id="${attr(id)}" ${verification ? 'data-media="true"' : ''}`, 'primary') : ''}</div></article>`;
  }
  async function renderTasksPage(version) {
    const response = await api('ListTasks', { status: state.taskStatus, page: state.taskPage, pageSize: 20 });
    if (version !== state.routeVersion) return; state.tasks = list(response, 'tasks');
    $('#page-content').innerHTML = pageHead('处理任务', '查看抓取和上传进度，处理失败时可以重试。', button('reload', '刷新')) + `<div class="tabs">${[['failed', '需要处理'], ['', '全部任务'], ['processing', '处理中'], ['completed', '已完成']].map(([id, label]) => button('task-status', label, `data-status="${id}" aria-pressed="${state.taskStatus === id}"`, state.taskStatus === id ? 'selected' : '')).join('')}</div><div class="task-list">${state.tasks.length ? state.tasks.map(renderTask).join('') : empty('暂无此类任务', '刷新后可以查看最新处理结果。')}</div>${state.tasks.length ? pagination(response, state.taskPage, 20, 'tasks', 'tasks') : ''}`;
  }
  async function renderAutomation(version) {
    if (!advanced() || version !== state.routeVersion) return;
    $('#page-content').innerHTML = pageHead('采集自动化', '') +
      '<div id="daily-plan-staff"></div>' +
      `<section class="daily-channels"><h3>平台频道与采集任务</h3><div id="daily-channels-staff"></div>
        <a class="button-link" href="#authors">管理作者与频道</a>
        <a class="button-link" href="#diagnostics">查看处理任务</a></section>`;
    window.huibeiDailyAutomation.mountChannels($('#daily-channels-staff'),coaches(),api,({coach,platform})=>
      platform==='youtube'?button('youtube-config','设置 / 任务',`data-id="${attr(coach.id)}"`):'<a class="button-link" href="#authors">配置</a>');
    await window.huibeiDailyAutomation.mount($('#daily-plan-staff'), api);
  }
  async function retryTask(id, element) {
    element.disabled = true;
    try {
      await api('RetryTask', { taskId: id });
      toast(element.dataset.media === 'true' ? '已重新安排素材检查' : '任务已重新提交');
      if (state.route === 'diagnostics') await navigate();
      else {
        element.textContent = '已提交重试';
        if (element.dataset.media === 'true') {
          if ($('#video-dialog').open) await refreshDetailMedia();
          if (state.route === 'add' && state.uploadedVideo) await refreshUploadMedia();
        }
      }
    }
    catch (error) { toast(readableError(error), true); element.disabled = false; }
  }
  function youtubeChannelUrl(links) {
    for (const link of asArray(links)) {
      if (link?.platform !== 'youtube') continue;
      const parsed=window.huibeiYouTubeChannel?.parse(link.url);
      if(parsed)return parsed.url;
      try {
        const url = new URL(link.url);
        if (url.protocol !== 'https:' || url.username || url.password || url.port ||
            !['www.youtube.com', 'youtube.com', 'm.youtube.com'].includes(url.hostname)) continue;
        if (!/^\/(?:@[^/]+|(?:channel|c|user)\/[^/]+)(?:\/(?:shorts|videos|featured|streams|playlists))?\/?$/.test(url.pathname)) continue;
        return url.origin + url.pathname;
      } catch (_) { /* Ignore incomplete links in older coach profiles. */ }
    }
    return '';
  }
  function youtubeAuthorActions(author) {
    const url = youtubeChannelUrl(author.externalLinks);
    if (!url) return '';
    const channel = `<a class="button-link" href="${attr(url)}" target="_blank" rel="noopener noreferrer">YouTube 频道</a>`;
    const identity=window.huibeiYouTubeChannel?.parse(url);
    const avatarState=author.avatarImport?.state,busy=window.huibeiYouTubeAvatar?.isBusy(author.id);
    const avatar=identity&&!author.avatarURL?button('youtube-avatar',busy?'获取头像中':avatarState==='retrying'?'重试头像':'导入头像',`data-id="${attr(author.id)}" ${busy?'disabled':''}`):'';
    return channel + avatar + (advanced() ? (identity&&!identity.id?`<span class="hint">${escape(window.huibeiYouTubeChannel.pending)}</span>`:button('youtube-config', 'YouTube 采集设置', `data-id="${attr(author.id)}"`)) : '');
  }
  function youtubeSelectionId(value, kind) {
    const input = value.trim(), isId = id => /^[A-Za-z0-9_-]{11}$/.test(id || '');
    if (isId(input)) return input;
    try {
      const url = new URL(input);
      if (url.protocol !== 'https:' || url.username || url.password || url.port) return '';
      if (url.hostname === 'youtu.be') {
        const id = url.pathname.slice(1);
        return isId(id) ? id : '';
      }
      if (!['youtube.com', 'www.youtube.com', 'm.youtube.com'].includes(url.hostname)) return '';
      if (url.pathname === '/watch' && isId(url.searchParams.get('v'))) return url.searchParams.get('v');
      const shorts = url.pathname.match(/^\/shorts\/([\w-]{11})\/?$/);
      return kind === 'shorts' && shorts ? shorts[1] : '';
    } catch (_) { return ''; }
  }
  async function openYouTubeConfig(coachId) {
    if (!advanced()) return;
    const author = (state.authors || []).find(row => row.id === coachId) || coaches().find(row => row.id === coachId);
    if (!author || !youtubeChannelUrl(author.externalLinks)) return;
    const dialog = $('#form-dialog');
    $('#form-dialog-title').textContent = (author.name || coachId) + ' · YouTube 采集';
    $('#form-dialog-content').innerHTML = '<div id="youtube-panel" class="form-stack"></div>';
    const panel = $('#youtube-panel'), pageSize = 10;
    if (!dialog.open) dialog.showModal();
    const active = () => panel.isConnected && dialog.open;
    loading(panel);
    let initial;
    try { initial = await api('GetYouTubeChannelConfig', { coachId, page: 1, pageSize }); }
    catch (error) {
      if (active()) {
        panel.innerHTML = `<p class="notice error" role="alert">${escape(readableError(error))}</p>` +
          button('youtube-config', '重新读取 YouTube 采集设置', `data-id="${attr(coachId)}"`);
      }
      return;
    }
    if (!active()) return;
    let config = initial.config, taskRequest = 0, taskPage = 1;
    const automatic = config.automaticCatalogDiscovery === true;
    let captureChanged=false, legacyChanged=false;
    const changedGrants=new Set();
    const kinds = [['videos', '普通视频'], ['shorts', 'Shorts']];
    const grantFields = [
      ...(state.role === 'owner' ? [['appHistoryGrant', 'App 自动公开发布']] : []),
      ['privateHistoryGrant', '仅组织内预览']
    ];
    panel.innerHTML = `<form id="youtube-scopes" class="form-stack"><h3>采集视频类型</h3>
      ${automatic ? `<div class="choice-list">${kinds.map(([kind,name])=>`<label class="choice"><input type="checkbox" name="capture-${kind}"> ${name}</label>`).join('')}</div>
        <div id="youtube-scope-summary" class="small muted" role="status"></div>
        <p class="hint">历史及新增作品自动轮换。取消类型只停止后续选片，已有任务不受影响。</p>
        <label>AI 备用分类<select name="categoryId">${optionRows(categories().filter(item => item.parentId).map(item =>
        ({id:item.id, name:[categoryName(item.parentId), item.name].filter(Boolean).join(' › ')})), config.categoryId || '', '自动分类')}</select></label>
        <details id="youtube-material-settings"><summary>高级设置 · 素材使用记录</summary>` : kinds.map(([kind,name])=>`<div class="card padded"><label class="check-line"><input type="checkbox" name="${kind}"> 扫描${name}</label><label class="check-line"><input type="checkbox" name="grant-${kind}"> 新增${name}已获准组织内预览</label></div>`).join('')}
      <div id="youtube-history-grants" class="form-stack">
        <label>记录用途<select name="grantPurpose">${grantFields.map(([key,purpose])=>`<option value="${key}">${purpose}</option>`).join('')}</select></label>
        ${grantFields.map(([key, purpose],index) => `<fieldset data-grant-editor="${key}"${index?' hidden':''}><legend>${purpose}</legend>
          ${kinds.map(([kind, name]) => `<label class="check-line"><input type="checkbox" name="${key}-${kind}"> ${name}</label>`).join('')}
          <label class="check-line"><input type="checkbox" name="${key}-includeFuture"> 记录明确覆盖今后发布的作品</label>
          <label>依据<textarea name="${key}-evidence" maxlength="1000" rows="2" placeholder="记录适用范围及依据"></textarea></label></fieldset>`).join('')}
        <p class="hint">公开发布的记录已包含下载、存储和组织内预览，无需另外重复登记。已有记录不会因采集类型变化而清除。</p>
      </div>${automatic ? '</details>' : `<label>AI 备用分类<select name="categoryId">${optionRows(categories().filter(item=>item.parentId).map(item=>({id:item.id,name:[categoryName(item.parentId),item.name].filter(Boolean).join(' › ')})),config.categoryId||'','自动分类')}</select></label>`}
      <p id="youtube-config-note" class="hint" role="status"></p><p id="youtube-config-error" class="inline-error" role="alert" hidden></p>
      <button type="submit" class="primary">保存${automatic ? '配置' : '跟踪设置'}</button></form>
      <details><summary>手动添加已获授权的单条作品</summary><form id="youtube-select" class="form-stack"><label>作品链接或视频 ID<input name="source" required maxlength="512" autocomplete="off"></label>
      <label>栏目<select name="kind"><option value="videos">普通视频</option><option value="shorts">Shorts</option></select></label>
      <label>下载、上传及内部预览的许可依据<textarea name="rightsEvidence" maxlength="1000" rows="2"></textarea>
      <small class="field-hint">将频道候选转为私有导入时必填。可填写书面许可的日期、适用范围和凭证编号。</small></label>
      <p class="hint">仅将已经取得相应许可的作品加入私有导入。采集机会核对作者和栏目。</p>
      <p id="youtube-select-note" class="hint" role="status"></p><p id="youtube-select-error" class="inline-error" role="alert" hidden></p>
      <button type="submit">选入已授权作品</button></form></details>
      <section><div class="button-row"><h3>频道任务</h3><button type="button" id="youtube-refresh">刷新进度</button></div>
      <p class="hint">可打开候选的 YouTube 原作核对来源。腾讯云素材检查通过后可在工作台预览；App 发布状态可在视频管理中查看。</p><div id="youtube-tasks"></div><p id="youtube-tasks-error" class="inline-error" role="alert" hidden></p></section>`;
    const scopeForm = $('#youtube-scopes'), selectForm = $('#youtube-select');
    function captureFlags() {
      return Object.fromEntries(kinds.map(([kind])=>[kind,scopeForm.elements['capture-'+kind].checked]));
    }
    function displaySummary() {
      if (!automatic) return;
      const selected=captureFlags();
      $('#youtube-scope-summary').textContent=kinds.map(([kind,name])=>{
        if(!selected[kind])return name+'：不采集';
        const activeGrant=key=>config.scopes[kind]&&config[key]?.[kind]&&config[key]?.evidence?.trim();
        if(activeGrant('appHistoryGrant'))return name+'：自动发布'+(config.appHistoryGrant.includeFuture?'（历史及新增）':'（历史作品）');
        if(activeGrant('privateHistoryGrant')||config.scopes[kind]&&config.authorizedNew[kind])return name+'：仅内部预览';
        return name+'：仅目录，未登记素材使用记录';
      }).join(' · ');
    }
    function showGrantEditor() {
      for(const editor of scopeForm.querySelectorAll('[data-grant-editor]'))editor.hidden=editor.dataset.grantEditor!==scopeForm.elements.grantPurpose.value;
    }
    function syncFutureOption(key) {
      const future = scopeForm.elements[key + '-includeFuture'];
      const selected = kinds.some(([kind]) => {
        const field = scopeForm.elements[key + '-' + kind];
        return field.checked && !field.disabled;
      });
      if (!selected) future.checked = false;
      future.disabled = !selected;
    }
    function displayConfig() {
      for (const [kind] of kinds) {
        const follow = scopeForm.elements[automatic?'capture-'+kind:kind];
        follow.checked = (automatic?(config.captureScopes||config.discoveryScopes||config.scopes):config.scopes)[kind] === true;
        if(!automatic){
          const grant=scopeForm.elements['grant-'+kind];
          grant.checked=follow.checked&&config.authorizedNew[kind]===true;
          grant.disabled=!follow.checked;
        }
        for (const [key] of grantFields) {
          const checkbox = scopeForm.elements[key + '-' + kind];
          checkbox.checked = config[key]?.[kind] === true;
          checkbox.disabled = !automatic&&!follow.checked;
        }
      }
      for (const [key] of grantFields) {
        scopeForm.elements[key + '-evidence'].value = config[key]?.evidence || '';
        scopeForm.elements[key + '-includeFuture'].checked = config[key]?.includeFuture === true;
        syncFutureOption(key);
      }
      showGrantEditor();
      displaySummary();
    }
    displayConfig();
    scopeForm.addEventListener('change', event => {
      const kind = event.target.name;
      if(kind==='grantPurpose'){showGrantEditor();return;}
      if(automatic&&kind.startsWith('capture-')){captureChanged=true;displaySummary();}
      for(const [key] of grantFields)if(kind.startsWith(key+'-'))changedGrants.add(key);
      if(!automatic&&(kind==='videos'||kind==='shorts'||kind.startsWith('grant-')))legacyChanged=true;
      if (kind === 'videos' || kind === 'shorts') {
        const grant = scopeForm.elements['grant-' + kind];
        grant.disabled = !event.target.checked;
        if (grant.disabled) grant.checked = false;
        for (const [key] of grantFields) {
          const checkbox = scopeForm.elements[key + '-' + kind];
          checkbox.disabled = !event.target.checked;
          if (checkbox.disabled) checkbox.checked = false;
        }
      }
      for (const [key] of grantFields) syncFutureOption(key);
      $('#youtube-config-note').textContent = '';
    });
    scopeForm.addEventListener('submit', async event => {
      event.preventDefault();
      const submit = scopeForm.querySelector('button[type=submit]');
      if (submit.disabled) return;
      const scopes = {...config.scopes}, authorizedNew = {...config.authorizedNew};
      const categoryId = scopeForm.elements.categoryId.value;
      const captureScopes=automatic&&captureChanged?captureFlags():undefined;
      if(!automatic)for (const [kind] of kinds) {
        scopes[kind] = scopeForm.elements[kind].checked;
        authorizedNew[kind] = scopes[kind] && scopeForm.elements['grant-' + kind].checked;
      }
      setFormError('#youtube-config-error', '');
      const note = $('#youtube-config-note'); note.textContent = '';
      const history = {};
      for (const [key, purpose] of grantFields) {
        if(!changedGrants.has(key)&&!legacyChanged)continue;
        const grant = Object.fromEntries(kinds.map(([kind]) => [kind, (automatic||scopes[kind]) && scopeForm.elements[key + '-' + kind].checked]));
        const evidence = scopeForm.elements[key + '-evidence'];
        grant.evidence = grant.videos || grant.shorts ? evidence.value.trim() : '';
        grant.includeFuture = (grant.videos || grant.shorts) && scopeForm.elements[key + '-includeFuture'].checked;
        if ((grant.videos || grant.shorts) && !grant.evidence) {
          if(automatic)$('#youtube-material-settings').open = true;
          scopeForm.elements.grantPurpose.value=key;
          showGrantEditor();
          setFormError('#youtube-config-error', '请填写「' + purpose + '」的依据。');
          evidence.focus();
          return;
        }
        if(automatic)for(const [kind] of kinds)if(grant[kind])scopes[kind]=true;
        history[key] = grant;
      }
      const controls = [...scopeForm.querySelectorAll('input,textarea,select,button')];
      const disabled = controls.map(control => control.disabled);
      controls.forEach(control => { control.disabled = true; });
      let applied = false;
      try {
        const saved = await api('SaveYouTubeChannelConfig', { coachId, expectedRevision:config.revision, scopes, authorizedNew, categoryId, ...(captureScopes?{captureScopes}:{}), ...history });
        if (active()) {
          config = saved.config;
          captureChanged=false;legacyChanged=false;changedGrants.clear();
          scopeForm.elements.categoryId.value = config.categoryId || '';
          applied = true;
          if(captureScopes&&kinds.some(([kind])=>captureScopes[kind]!==config.captureScopes?.[kind]))throw new Error('后台未确认采集范围，请重新读取配置。');
          for (const key of Object.keys(history)) {
            const confirmed = config[key] || {};
            if (kinds.some(([kind]) => history[key][kind] !== (confirmed[kind] === true)) ||
                history[key].includeFuture !== (confirmed.includeFuture === true) ||
                history[key].evidence !== (confirmed.evidence || '')) {
              throw new Error('后台返回的许可范围与提交内容不同。页面已显示已保存的设置，请核对。');
            }
          }
          note.textContent = '采集设置已保存';
        }
      } catch (error) {
        if (active()) setFormError('#youtube-config-error', readableError(error));
      } finally {
        if (active()) {
          controls.forEach((control, index) => { control.disabled = disabled[index]; });
          if (applied) displayConfig();
        }
      }
    });
    const states = {awaiting_verification:'来源待核验', awaiting_rights:'待处理许可', authorized:'等待下载 / 上传', draft_created:'已入库，发布见作品'};
    const selectionLabels = {manual:'手选', new:'新增', catalog:'频道目录'};
    function displayTasks(result) {
      const tasks = asArray(result.tasks);
      taskPage = result.page;
      const pages = Math.max(1, Math.ceil(result.total / pageSize));
      const rows = tasks.map(task => {
        const catalog = task.selection === 'catalog';
        const sourceLabel = catalog && task.catalogOrder === 'channel_sequence' ? '按频道顺序选入' : selectionLabels[task.selection];
        const label = catalog && task.state === 'awaiting_rights' ? '来源已核对，转载许可待核实' : states[task.state] || '待核对';
        const original = catalog && /^[A-Za-z0-9_-]{11}$/.test(task.sourceVideoId) ?
          `<a href="https://www.youtube.com/watch?v=${attr(task.sourceVideoId)}" target="_blank" rel="noopener noreferrer">查看 YouTube 原作</a>` : '';
        return `<div class="task-row"><div><strong>${escape(task.title || task.sourceVideoId)}</strong>
          <p class="hint">${task.kind === 'shorts' ? 'Shorts' : '普通视频'} · ${escape(sourceLabel || '来源待核对')} · ${escape(label)}${task.discoveryOwner==='linux'?' · Linux 目录':''}</p>
          <p class="small muted">${escape(task.sourceVideoId||'')}${task.updatedAt?' · '+date(task.updatedAt):''}</p></div>
          ${task.state === 'draft_created' && task.resultVideoId ? button('open-video','查看作品',`data-id="${attr(task.resultVideoId)}"`) : original}</div>`;
      });
      const target = $('#youtube-tasks');
      target.innerHTML = (rows.join('') || '<p class="muted">此频道暂无任务。</p>') +
        (pages > 1 ? `<div class="pagination"><button type="button" data-task-page="${taskPage-1}" ${taskPage <= 1 ? 'disabled' : ''}>上一页</button>
        <span>第 ${taskPage} / ${pages} 页</span><button type="button" data-task-page="${taskPage+1}" ${taskPage >= pages ? 'disabled' : ''}>下一页</button></div>` : '');
    }
    async function refreshTasks(page) {
      const request = ++taskRequest;
      setFormError('#youtube-tasks-error', '');
      try {
        const result = await api('GetYouTubeChannelConfig', { coachId, page, pageSize });
        if (active() && request === taskRequest) displayTasks(result);
      } catch (error) {
        if (active() && request === taskRequest) setFormError('#youtube-tasks-error', readableError(error));
      }
    }
    displayTasks(initial);
    $('#youtube-tasks').addEventListener('click', event => {
      const next = event.target.closest('[data-task-page]');
      if (next && !next.disabled) refreshTasks(Number(next.dataset.taskPage));
    });
    $('#youtube-refresh').addEventListener('click', () => refreshTasks(taskPage));
    selectForm.addEventListener('submit', async event => {
      event.preventDefault();
      const submit = selectForm.querySelector('button[type=submit]');
      if (submit.disabled) return;
      const kind = selectForm.elements.kind.value, sourceVideoId = youtubeSelectionId(selectForm.elements.source.value, kind);
      const note = $('#youtube-select-note'); note.textContent = '';
      setFormError('#youtube-select-error', '');
      if (!sourceVideoId) { setFormError('#youtube-select-error', '请核对栏目，填写 YouTube 作品链接或 11 位视频 ID。'); return; }
      submit.disabled = true;
      try {
        const rightsEvidence = selectForm.elements.rightsEvidence.value.trim();
        const result = await api('SelectYouTubeVideo', { coachId, kind, sourceVideoId, ...(rightsEvidence ? {rightsEvidence} : {}) });
        if (active()) {
          note.textContent = result.duplicate ? '这条作品已有任务，已复用。' : '已选入，等待采集机核验。';
          await refreshTasks(1);
        }
      } catch (error) { if (active()) setFormError('#youtube-select-error', readableError(error)); }
      finally { submit.disabled = false; }
    });
  }
  async function renderAuthors(version) {
    const response = await api('ListCoaches', { query: state.authorQuery, page: state.authorPage, pageSize: 30 });
    if (version !== state.routeVersion) return; const authors = list(response, 'coaches');
    $('#page-content').innerHTML = pageHead('作者', '核对公开视频的作者资料，让每条内容都找到正确的来源。', button('new-author', '＋ 新建作者', '', 'primary')) + `<form id="author-search" class="card toolbar"><label class="search-label">搜索作者<input name="query" type="search" value="${attr(state.authorQuery)}" placeholder="输入作者名称"></label><button class="primary" type="submit">查找</button></form><div class="author-grid">${authors.map(author => { const url = safeURL(author.avatarURL); return `<article class="card author-card">${url ? `<img class="avatar" src="${attr(url)}" alt="" loading="lazy" referrerpolicy="no-referrer">` : `<span class="avatar">${escape((author.name || '作').slice(0, 1))}</span>`}<div class="author-copy"><h3>${escape(author.name || '未命名作者')}</h3><p>${escape(author.bio || author.certification || '资料待完善')}</p>${author.tier === 'official_partner' ? '<span class="badge green">官方合作</span>' : ''}${advanced() && author.autoFillEnabled ? ' <span class="badge">抖音持续收集已开启</span>' : ''}<div class="button-row" style="margin-top:10px">${youtubeAuthorActions(author)}${button('author-videos', '查看作品', `data-id="${attr(author.id)}"`)}${button('edit-author', '编辑资料', `data-id="${attr(author.id)}"`, 'quiet')}</div></div></article>`; }).join('')}</div>${!authors.length ? empty('没有找到作者', state.authorQuery ? '换一个名字试试。' : '请联系内容管理员建立作者档案。') : pagination(response, state.authorPage, 30, 'authors', 'coaches')}`;
    state.authors = authors; bindImageFallback();
    $('#author-search').addEventListener('submit', event => { event.preventDefault(); state.authorQuery = new FormData(event.target).get('query').trim(); state.authorPage = 1; navigate(); });
  }
  async function editAuthor(id) {
    if (!state.staff) return;
    const author = (state.authors || []).find(item => item.id === id) || coaches().find(item => item.id === id) || {};
    const links = asArray(author.externalLinks); const dialog = $('#form-dialog');
    $('#form-dialog-title').textContent = id ? '编辑作者资料' : '新建作者';
    $('#form-dialog-content').innerHTML = `<form id="author-form" class="form-stack"><div class="form-grid"><label>作者名称<input name="name" value="${attr(author.name)}" required maxlength="100"></label><label>合作类型<select name="tier">${optionRows([{ id: 'curated', name: '精选作者' }, { id: 'official_partner', name: '官方合作' }], author.tier || 'curated', '请选择')}</select></label><label class="wide">简介<textarea name="bio" maxlength="3000">${escape(author.bio)}</textarea></label><label class="wide">资质说明<input name="certification" value="${attr(author.certification)}" maxlength="300"></label><label>地区<input name="region" value="${attr(author.region)}" maxlength="100"></label><label>抖音账号<input name="douyinId" value="${attr(author.douyinId)}" maxlength="128"></label><label class="wide">头像图片链接<input name="avatarURL" type="url" value="${attr(author.avatarURL)}" placeholder="https://"></label><label class="wide">主页背景图链接<input name="bannerURL" type="url" value="${attr(author.bannerURL)}" placeholder="https://"></label></div><fieldset style="border:0;padding:0;margin:0"><legend class="small muted" style="margin-bottom:10px">作者标识</legend><div class="choice-list">${[['official', '官方合作'], ['certified', '认证教练'], ['vip', 'VIP']].map(([key, name]) => `<label class="choice"><input type="checkbox" name="badges" value="${key}" ${asArray(author.badges).includes(key) ? 'checked' : ''}>${name}</label>`).join('')}</div></fieldset><div class="form-section"><h3>来源账号</h3><p class="hint" style="margin-bottom:12px">用于 App 展示与核对出处。没有资料的项目可留空。</p>${['douyin', 'wechat', 'bilibili', 'xiaohongshu', 'youtube'].map(platform => { const item = links.find(link => link.platform === platform) || {}; const name = { douyin: '抖音', wechat: '微信', bilibili: '哔哩哔哩', xiaohongshu: '小红书', youtube: 'YouTube' }[platform]; return `<div class="form-grid" style="margin-bottom:12px"><label>${name}显示账号<input name="link_${platform}_name" value="${attr(item.displayName)}" maxlength="150"></label><label>${name}主页链接<input name="link_${platform}_url" type="url" value="${attr(item.url)}" placeholder="https://"></label></div>`; }).join('')}</div><label class="check-line"><input type="checkbox" name="autoFillEnabled" ${author.autoFillEnabled ? 'checked' : ''}>持续收集这个作者的抖音新视频</label><p class="hint">仅使用已登记的抖音主页，不会启动 YouTube 采集。</p><p id="author-error" class="inline-error" role="alert" hidden></p><div class="button-row"><button type="submit" class="primary full">保存作者资料</button></div></form>`;
    if (!advanced()) {
      $('#author-form [name=tier]')?.closest('label').remove();
      $('#author-form [name=badges]')?.closest('fieldset').remove();
      $('#author-form [name=autoFillEnabled]')?.closest('label').nextElementSibling?.remove();
      $('#author-form [name=autoFillEnabled]')?.closest('label').remove();
    }
    const youtubeInput=$('#author-form [name=link_youtube_url]');
    youtubeInput.type='text';youtubeInput.placeholder='@账号、频道链接或 UC 频道 ID';
    if(!id){
      youtubeInput.closest('.form-grid').insertAdjacentHTML('afterend',window.huibeiYouTubeEnrollment.markup({owner:state.role==='owner'}));
      window.huibeiYouTubeEnrollment.bind($('#author-form'),youtubeInput);
    }
    dialog.showModal();
    $('#author-form').addEventListener('submit', async event => {
      event.preventDefault(); const form = event.target, values = new FormData(form), submit = $('button[type=submit]', form); submit.disabled = true; setFormError('#author-error', '');
      try {
        const next = { ...author, name: values.get('name').trim(), ...(advanced() ? { tier: values.get('tier') } : {}), bio: values.get('bio').trim(), certification: values.get('certification').trim(), region: values.get('region').trim(), douyinId: values.get('douyinId').trim(), avatarURL: values.get('avatarURL').trim(), bannerURL: values.get('bannerURL').trim(), ...(advanced() ? { badges: values.getAll('badges'), autoFillEnabled: values.has('autoFillEnabled') } : {}), externalLinks: links.filter(link => !['douyin', 'wechat', 'bilibili', 'xiaohongshu', 'youtube'].includes(link.platform)) };
        for (const platform of ['douyin', 'wechat', 'bilibili', 'xiaohongshu', 'youtube']) {
          let url=values.get(`link_${platform}_url`).trim();const displayName=values.get(`link_${platform}_name`).trim();
          if(platform==='youtube'&&url){
            const channel=window.huibeiYouTubeChannel.parse(url);
            if(channel)url=channel.url;
            else if(!links.some(link=>link.platform==='youtube'&&link.url===url))throw new Error('请填写 YouTube @账号、频道主页或固定频道 ID。');
          }
          if(url||displayName)next.externalLinks.push({platform,url,displayName,label:{douyin:'抖音',wechat:'微信',bilibili:'哔哩哔哩',xiaohongshu:'小红书',youtube:'YouTube'}[platform]});
        }
        if(!author.id&&next.externalLinks.some(link=>link.platform==='youtube'&&link.url)){
          const enrollment=window.huibeiYouTubeEnrollment.read(form);
          if(enrollment)next.youtubeEnrollment=enrollment;
        }
        if(author.id&&window.huibeiYouTubeChannel.sameLinks(links,next.externalLinks))delete next.externalLinks;
        if (author.id && next.avatarURL === (author.avatarURL || '')) delete next.avatarURL;
        const response = await api('SaveCoach', { coach: next, ...(author.id&&next.externalLinks?{expectedRevision:Number(author.revision)||0}:{}) }); if (!response.coach) throw new Error('保存结果暂未确认，请刷新作者列表核对。');
        await getOptions(true); dialog.close(); toast('作者资料已保存'); await navigate();
      } catch (error) { setFormError('#author-error', readableError(error)); } finally { submit.disabled = false; }
    });
  }
  async function renderCategories(version) {
    const response = await api('ListCategories'); if (version !== state.routeVersion) return;
    state.options.categories = list(response, 'categories');
    $('#page-content').innerHTML = pageHead('分类维护', '维护 App「找视频」中的一级与二级分类。教学标签在视频详情中单独维护。', button('new-category', '＋ 新建分类', '', 'primary')) + `<div class="notice">修改分类前，请确认现有视频仍能正确归类。一级分类下可以建立多个二级分类。</div>${parentCategories().map(parent => `<section class="card category-group"><div class="category-group-head"><h3>${escape(parent.name)}</h3><div class="button-row">${button('new-category', '添加子分类', `data-parent="${attr(parent.id)}"`, 'quiet')}${button('edit-category', '编辑', `data-id="${attr(parent.id)}"`)}</div></div><div class="category-children">${categories().filter(child => child.parentId === parent.id).map(child => button('edit-category', child.name, `data-id="${attr(child.id)}"`)).join('') || '<span class="small muted">还没有子分类</span>'}</div></section>`).join('')}${!categories().length ? empty('还没有分类', '先建立一级分类，再添加子分类。') : ''}`;
  }
  function editCategory(id, parent = '') {
    if (!advanced()) return; const category = categories().find(item => item.id === id) || {}, dialog = $('#form-dialog');
    $('#form-dialog-title').textContent = id ? '编辑分类' : '新建分类';
    $('#form-dialog-content').innerHTML = `<form id="category-form" class="form-stack"><label>分类名称<input name="name" value="${attr(category.name)}" maxlength="60" required></label><label>所属一级分类<select name="parentId">${optionRows(parentCategories().filter(item => item.id !== id), category.parentId || parent, '作为一级分类')}</select></label><label>显示顺序<input name="sortOrder" type="number" min="0" max="9999" value="${Number(category.sortOrder) || 0}"><small class="field-hint">数字小的排在前面。</small></label><p id="category-error" class="inline-error" role="alert" hidden></p><button type="submit" class="primary">保存分类</button></form>`;
    dialog.showModal();
    $('#category-form').addEventListener('submit', async event => { event.preventDefault(); const form = event.target, submit = $('button[type=submit]', form), values = Object.fromEntries(new FormData(form)); submit.disabled = true;
      try { await api('SaveCategory', { category: { ...category, ...values, name: values.name.trim(), sortOrder: Number(values.sortOrder) } }); await getOptions(true); dialog.close(); toast('分类已保存'); await navigate(); }
      catch (error) { setFormError('#category-error', readableError(error)); } finally { submit.disabled = false; }
    });
  }
  function auditRows(entries) {
    return entries.length ? `<div class="audit-list">${entries.map(entry => { const action = entry.actionLabel || actionNames[String(entry.action || '').replace(/^contentWorkbench/, '')] || entry.summary || '内容操作'; return `<div class="audit-row"><span class="audit-dot" aria-hidden="true"></span><div class="audit-copy"><p><strong>${escape(entry.actor?.displayName || entry.actor?.username || entry.staffName || entry.operatorName || entry.displayName || entry.username || '内部成员')}</strong> · ${escape(action)}</p>${entry.title || entry.videoTitle || entry.after?.title || entry.after?.name || entry.reason ? `<p class="muted">${escape(entry.title || entry.videoTitle || entry.after?.title || entry.after?.name || entry.reason)}</p>` : ''}<small>${date(entry.createdAt || entry.timestamp)}${entry.success === false ? ' · 未完成' : ''}</small></div></div>`; }).join('')}</div>` : empty('还没有操作记录', '后续整理与发布的操作会显示在这里。');
  }
  async function renderFeedback(version) {
    const response = await api('GetFeedback'); if (version !== state.routeVersion) return;
    const key = { report: 'reports', claim: 'claims', error: 'errors' }[state.feedbackKind];
    const names = { report: '举报反馈', claim: '内容认领', error: '播放问题' };
    const items = asArray(response[key]).filter(item => state.feedbackResolved ? item.status === 'resolved' : item.status !== 'resolved')
      .sort((a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0));
    state.feedback = { ...response };
    $('#page-content').innerHTML = pageHead('反馈处理', '及时核对用户反馈、认领申请与播放问题，记录处理结果。', button('reload', '刷新')) +
      `<div class="tabs">${Object.entries(names).map(([kind, name]) => button('feedback-kind', name, `data-kind="${kind}" aria-pressed="${state.feedbackKind === kind}"`, state.feedbackKind === kind ? 'selected' : '')).join('')}</div><label class="check-line" style="margin-bottom:18px"><input type="checkbox" id="feedback-resolved" ${state.feedbackResolved ? 'checked' : ''}>查看已处理的记录</label><div class="task-list">${items.map(item => {
        const id = item._id || item.id || item.reportId || item.claimId || '';
        const raw = item.reasonText || item.message || item.reason || item.claimType || '待核对';
        const reasonLabels = { copyright: '版权问题', inappropriate: '内容不合适', misleading: '内容有误', other: '其他反馈', owner: '作者认领', creator: '作者认领', agent: '代理认领', rights_holder: '权利人认领' };
        const title = item.title || item.videoTitle || names[state.feedbackKind];
        const detail = item.detail || item.description || '', link = safeURL(item.platformLink);
        return `<article class="card padded"><div class="section-heading" style="margin-top:0"><h3>${escape(title)}</h3><span class="badge ${item.status === 'resolved' ? 'green' : 'amber'}">${item.status === 'resolved' ? '已处理' : '待处理'}</span></div><p>${escape(reasonLabels[raw] || raw)}</p>${detail ? `<p class="small muted" style="white-space:pre-wrap;margin-top:8px">${escape(detail)}</p>` : ''}${state.feedbackKind === 'claim' && item.contactInfo ? `<p class="small muted" style="margin-top:8px">联系资料：${escape(item.contactInfo)}</p>` : ''}${link ? `<p style="margin-top:8px"><a href="${attr(link)}" target="_blank" rel="noopener noreferrer">查看认领来源 ↗</a></p>` : ''}${item.resolution ? `<p class="notice" style="margin-top:13px;margin-bottom:0">处理说明：${escape(item.resolution)}</p>` : ''}<div class="section-heading" style="margin-bottom:0"><span class="small muted">${date(item.createdAt)}</span><div class="button-row">${item.videoId ? button('open-video', '查看视频', `data-id="${attr(item.videoId)}"`) : ''}${id && item.status !== 'resolved' ? button('feedback-resolve', '记录处理结果', `data-id="${attr(id)}" data-kind="${attr(state.feedbackKind)}"`, 'primary') : ''}</div></div></article>`;
      }).join('') || empty(state.feedbackResolved ? '还没有已处理记录' : '暂时没有待处理反馈', '选择其他类型，或刷新查看最新结果。')}</div>`;
    $('#feedback-resolved').addEventListener('change', event => { state.feedbackResolved = event.target.checked; navigate(); });
  }
  function resolveFeedback(kind, id) {
    if (!advanced()) return;
    const dialog = $('#form-dialog'); $('#form-dialog-title').textContent = '记录处理结果';
    $('#form-dialog-content').innerHTML = `<form id="feedback-form" class="form-stack"><p class="muted">请先核对相关视频。这里记录处理结论，不会自动修改视频或批准认领。</p><label>处理说明<textarea name="resolution" required maxlength="1000" rows="4" placeholder="例如：已核对内容并修正分类，或已联系作者补充授权资料。"></textarea></label><p id="feedback-error" class="inline-error" role="alert" hidden></p><button class="primary" type="submit">确认已处理</button></form>`;
    dialog.showModal();
    $('#feedback-form').addEventListener('submit', async event => { event.preventDefault(); const form = event.target, submit = $('button[type=submit]', form); const resolution = new FormData(form).get('resolution').trim(); if (!resolution) return;
      submit.disabled = true;
      try { await api('ResolveFeedback', { kind, id, resolution }); dialog.close(); toast('处理结果已记录'); await navigate(); }
      catch (error) { setFormError('#feedback-error', readableError(error)); } finally { submit.disabled = false; }
    });
  }
  async function renderAuditPage(version) {
    const response = await api('ListAudit', { page: state.auditPage, pageSize: 30 }); if (version !== state.routeVersion) return;
    const entries = list(response, 'entries');
    $('#page-content').innerHTML = pageHead('操作历史', '查看内容由谁整理、何时发布，以及后续调整。', button('reload', '刷新')) + `<div class="card padded">${auditRows(entries)}</div>${entries.length ? pagination(response, state.auditPage, 30, 'audit', 'entries') : ''}`;
  }
  async function openVideo(id) {
    if (!id) { toast('这条视频缺少可用信息，请刷新后重试。', true); return; }
    if (state.detailBusy) return;
    if (detailHasUnsaved() && !await confirmAction('暂时离开这条视频？', '尚未保存的修改会丢失。', '放弃修改')) return;
    clearTimeout(state.detailMediaTimer);
    const version = ++state.detailVersion; const dialog = $('#video-dialog'); state.detailDirty = false; state.qualityDirty = false;
    $('#video-dialog-title').textContent = '视频详情'; loading($('#video-detail')); if (!dialog.open) dialog.showModal();
    try {
      const response = await api('VideoDetail', { videoId: id });
      if (version !== state.detailVersion || !dialog.open) return;
      if (!response.video) throw new Error('这条视频暂时无法读取，请刷新后重试。');
      state.video = response.video; state.savedVideo = response.video; renderVideoDetail(response);
    } catch (error) { if (version === state.detailVersion && dialog.open && state.staff) { $('#video-detail').innerHTML = `<div class="padded"><div class="notice error">${escape(readableError(error))}</div>${button('open-video', '重新加载', `data-id="${attr(id)}"`)}</div>`; } }
  }
  function numericQuality(value) {
    return (typeof value === 'number' || typeof value === 'string' && value.trim()) && Number.isFinite(Number(value))
      ? Math.max(0, Math.min(100, Number(value))) : null;
  }
  function qualityInfo(video) {
    const review = video.qualityReview || {}, manual = ['manual', 'manual_review'].includes(review.source);
    return { score: numericQuality(review.qualityScore), manual,
      initial: video.aiQualityReview || (!manual ? review : null),
      source: manual ? '人工评分' : ['llm', 'ai'].includes(review.source) ? 'AI 建议' : '自动建议' };
  }
  function qualityPanel(video) {
    const info = qualityInfo(video);
    return `<section class="form-section quality-panel" aria-labelledby="quality-heading"><div class="section-heading"><h3 id="quality-heading">质量评分</h3><span id="quality-source" class="badge">${escape(info.score === null ? '尚未评分' : info.source)}</span></div><div class="quality-score-line"><output id="quality-score-value" for="quality-score">${info.score === null ? '—' : escape(info.score)}</output><span class="muted">/ 100</span></div><label for="quality-score" class="sr-only">视频质量评分，0 至 100 分</label><input id="quality-score" name="qualityScore" type="range" min="0" max="100" step="1" value="${info.score ?? 0}" aria-describedby="quality-policy quality-ai-note quality-save-status"><div class="quality-range-labels"><span>0</span><span>100</span></div><p id="quality-ai-note" class="hint" hidden></p><p id="quality-policy" class="hint">拖动后松开即自动保存人工评分。低于 40 分不能发布，已发布视频会下架；75 分起为优质内容。</p><p id="quality-save-status" class="small muted" role="status">${info.score === null ? '尚无建议评分，拖动即可设置。' : '当前为' + info.source + '。'}</p><button id="quality-retry" type="button" hidden>重试保存评分</button></section>`;
  }
  function paintQuality(video, value, pending = false) {
    const info = qualityInfo(video), initial = numericQuality(info.initial?.qualityScore);
    $('#quality-score-value').textContent = value === null ? '—' : value;
    $('#quality-source').textContent = pending ? '人工调整' : value === null ? '尚未评分' : info.source;
    const note = $('#quality-ai-note');
    note.hidden = !((pending || info.manual) && (initial === null || initial !== value));
    note.textContent = initial === null ? '这条历史内容未记录初始建议评分。' : `${['llm', 'ai'].includes(info.initial?.source) ? 'AI' : '自动'}初始建议：${initial} / 100`;
  }
  function bindQualitySlider(form) {
    const slider = form.elements.qualityScore;
    paintQuality(state.video, qualityInfo(state.video).score);
    slider.addEventListener('input', () => {
      state.qualityDirty = Number(slider.value) !== qualityInfo(state.video).score;
      paintQuality(state.video, Number(slider.value), state.qualityDirty);
      $('#quality-save-status').textContent = state.qualityDirty ? '松开后自动保存' : '评分未改变';
    });
    slider.addEventListener('change', () => saveQualityScore(form));
    $('#quality-retry').addEventListener('click', () => saveQualityScore(form));
  }
  async function saveQualityScore(form) {
    if (state.detailBusy || !state.staff || !state.video || !state.qualityDirty) return;
    const version = state.detailVersion, token = state.token, id = videoId(state.video), score = Number(form.elements.qualityScore.value);
    const current = () => version === state.detailVersion && token === state.token && !!state.staff && $('#video-dialog').open && $('#video-form') === form && videoId(state.video) === id;
    const params = { videoId: id, expectedUpdatedAt: state.video.updatedAt, expectedRevision: state.video.revision,
      video: { qualityReview: { qualityScore: score, source: 'manual_review' } } };
    state.detailBusy = true; detailControls(true);
    $('#quality-save-status').textContent = '正在保存评分…'; $('#quality-retry').hidden = true;
    try {
      const saved = await api('SaveVideo', { ...params, clientMutationId: mutationId('SaveVideo', params) });
      if (!current()) return;
      if (!saved.video || videoId(saved.video) !== id) throw new Error('评分保存结果暂未确认，请重试。');
      const before = workflow(state.video);
      state.video = saved.video; state.savedVideo = saved.video; state.qualityDirty = false;
      paintQuality(saved.video, qualityInfo(saved.video).score);
      if ($('#detail-workflow-badge')) $('#detail-workflow-badge').innerHTML = badge(saved.video);
      $('.review-footer').outerHTML = reviewFooter(saved.video);
      const message = before === 'published' && workflow(saved.video) === 'offline' ? '评分已保存；视频因低于 40 分已下架' : '评分已自动保存';
      $('#quality-save-status').textContent = message;
      $('#save-state').textContent = state.detailDirty ? `${message}；其余修改尚未保存` : message;
      if (['library', 'todos'].includes(state.route)) navigate();
    } catch (error) {
      if (current()) {
        $('#quality-save-status').textContent = `评分尚未确认保存。${readableError(error)}`;
        $('#quality-retry').hidden = false;
        $('#save-state').textContent = '评分尚未保存，可以重试；其他修改仍保留';
      }
    } finally { if (current()) { state.detailBusy = false; detailControls(false); } }
  }
  function reviewFooter(video) {
    const status = workflow(video), media = safeURL(video.vodURL || video.videoURL || video.playURL);
    const privateOnly = video.youtubeImport?.privateReviewOnly === true;
    const autoCatalog = video.youtubeImport?.autoPublishCatalog === true;
    let publication = '';
    if (video.publicationSource === 'youtube_catalog' && status === 'published') publication = '已自动发布到挥呗 App。';
    else if (autoCatalog && ['draft', 'pending_review'].includes(status)) publication = video.publicationIssue ?
      '尚未公开。' + video.publicationIssue : '正在等待自动发布检查。';
    const saveNote = privateOnly && !autoCatalog ? '此作品的授权仅限组织内审核。' : '保存草稿不会自动发布。';
    return `<div class="review-footer"><div>${publication ? `<p data-catalog-publication>${escape(publication)}</p>` : ''}<p id="save-state" class="small muted">${saveNote}</p></div><div class="button-row">${status === 'published' ? button('offline-video', '下架', '', 'danger') : status === 'offline' || status === 'rejected' ? button('restore-video', '恢复为草稿') : ''}${['draft', 'pending_review'].includes(status) ? button('reject-video', '不采用', '', 'quiet') : ''}${button('save-video', '保存整理结果', !media && (!advanced() || video.legacyCandidate) ? 'disabled' : '')}${!privateOnly && !['offline', 'rejected'].includes(status) ? button('publish-video', status === 'published' ? '保存并更新发布' : '保存并发布', !media || mediaPublishBlocked(video) ? 'disabled' : '', 'primary') : ''}</div></div>`;
  }
  function renderVideoDetail(response) {
    const video = response.video, id = videoId(video), status = workflow(video), metadata = video.contentMetadata || {}, quality = video.qualityReview || {};
    const manualReview = metadata.reviewStatus === 'reviewed', qualityManual = ['manual', 'manual_review'].includes(quality.source) && !!quality.reviewedBy;
    const media = safeURL(video.vodURL || video.videoURL || video.playURL), cover = safeURL(video.coverURL), source = safeURL(video.sourceURL), rights = video.rightsStatus || 'unknown';
    state.playbackFailed = false; state.qualityDirty = false;
    const needsMediaInfo = !cover || !(Number(video.duration) > 0);
    const parentId = video.parentCategoryId || categories().find(category => category.id === video.categoryId)?.parentId || '';
    $('#video-dialog-title').textContent = '审看与整理';
    $('#video-detail').innerHTML = `<div class="review-layout"><aside class="review-preview">${media ? `<video id="review-video" class="review-video" controls playsinline preload="metadata" ${cover ? `poster="${attr(cover)}"` : ''} src="${attr(media)}"></video><p id="review-play-error" class="inline-error" role="alert" hidden>视频暂时无法播放。请检查来源，或联系管理员重新处理。</p>` : `<div class="empty"><h3>视频尚未就绪</h3><p>先获取视频，才能审看、整理和发布。</p>${source ? `<div class="button-row">${button('candidate-import', '获取视频供复核', '', 'primary')}</div>` : '<p class="hint">缺少原始链接，请联系管理员补充。</p>'}</div><div id="candidate-import-result"></div>`}<div id="media-refresh-controls" class="media-refresh-controls" ${!advanced() && !needsMediaInfo || video.legacyCandidate ? 'hidden' : ''}>${button('refresh-media-info', advanced() ? '刷新视频资料' : '补齐视频资料', '', 'full')}<p class="hint">更新封面、时长与播放资料。${advanced() ? '更换素材后需要重新审看。' : '操作未完成时会保留现有资料。'}</p></div><div id="detail-media-verification">${mediaVerificationPanel(video)}</div><h3 class="preview-title">${escape(video.title || '未命名视频')}</h3><div class="preview-lines"><div id="detail-workflow-badge">${badge(video)}</div><p>${escape(coachName(video))} · ${duration(video.duration)}</p>${source ? `<a href="${attr(source)}" target="_blank" rel="noopener noreferrer">查看原始来源 ↗</a>` : '<p>原始来源待补充</p>'}</div>${asArray(response.tasks).length ? `<div class="section-heading"><h3>相关处理任务</h3></div>${asArray(response.tasks).map(renderTask).join('')}` : ''}${advanced() ? `<details style="margin-top:22px"><summary class="details-summary">查看处理信息</summary><div class="meta-box"><dl><dt>内容编号</dt><dd>${escape(id)}</dd><dt>来源平台</dt><dd>${escape(video.sourcePlatform === 'douyin' ? '抖音' : video.sourcePlatform || '未记录')}</dd><dt>入库时间</dt><dd>${date(video.firstAvailableAt || video.createdAt)}</dd><dt>原作发布时间</dt><dd>${date(video.sourcePublishTime)}</dd><dt>最近修改</dt><dd>${date(video.updatedAt)}</dd><dt>质量评估来源</dt><dd>${qualityManual ? '人工复核' : quality.source ? '自动建议' : '未评估'}</dd><dt>人工复核人</dt><dd>${escape(quality.reviewedBy || '未记录')}</dd></dl></div></details>` : ''}</aside><form id="video-form" class="editor-form form-stack"><div id="video-error" class="inline-error" role="alert" hidden></div>${rights === 'unknown' ? '<div class="notice amber" style="margin-bottom:0">来源授权资料待补齐。请核对出处与使用范围。</div>' : ['restricted', 'expired'].includes(rights) ? '<div class="notice error" style="margin-bottom:0">这条内容的使用权受限或已过期，不能发布。</div>' : ''}<label>视频标题<input name="title" value="${attr(video.title)}" required maxlength="150"></label><label>内容简介<textarea name="description" rows="3" maxlength="5000">${escape(video.description)}</textarea></label><label>作者<select name="coachId">${optionRows(coaches(), video.coachId, '请选择作者')}</select></label><div class="form-grid"><label>一级分类<select name="parentCategoryId">${optionRows(parentCategories(), parentId, '请选择一级分类')}</select></label><label>二级分类<select name="categoryId">${optionRows(categories().filter(category => category.parentId === parentId), video.categoryId, '请选择二级分类')}</select></label></div><label>展示标签<input name="tags" value="${attr(asArray(video.tags).join('，'))}" placeholder="多个标签用逗号分隔" maxlength="600"><small class="field-hint">简短概括内容，例如：握杆、节奏、推杆距离。</small></label>${qualityPanel(video)}<details class="form-section" ${advanced() ? 'open' : ''}><summary class="details-summary"><strong>来源资料</strong><span class="small muted"> · ${rights === 'unknown' ? '资料待补齐' : ['restricted', 'expired'].includes(rights) ? '使用受限' : '已记录'}</span></summary><div class="form-stack"><label>原始来源链接<input name="sourceURL" type="url" value="${attr(video.sourceURL)}" placeholder="https://"></label><label>原作发布时间（不清楚可留空）<input name="sourcePublishTime" type="datetime-local" value="${attr(localDateInput(video.sourcePublishTime))}"></label><label>使用权状态<select name="rightsStatus">${optionRows([{ id: 'unknown', name: '资料待补齐' }, { id: 'authorized', name: '已获授权' }, { id: 'owned', name: '我们自行制作' }, { id: 'restricted', name: '使用受限' }, { id: 'expired', name: '授权已过期' }], rights, '请选择')}</select></label><label>授权与来源说明<textarea name="rightsEvidence" rows="3" maxlength="2000" placeholder="记录授权人、使用范围、有效期或相关凭据">${escape(video.rightsEvidence)}</textarea></label>${advanced() ? `<label>封面图片链接<input name="coverURL" type="url" value="${attr(video.coverURL)}" placeholder="https://"></label>` : ''}</div></details>${advanced() ? `<details class="media-settings"><summary class="details-summary">视频素材</summary><div class="notice amber">更换素材会回到待审核，需要重新审看。封面、时长等资料的同素材刷新不会清除复核记录。</div><div class="form-stack"><label>视频素材编号<input name="vodFileId" value="${attr(video.vodFileId)}" maxlength="200" autocomplete="off"><small class="field-hint">填写上传后的视频编号，不是原始平台分享链接。</small></label><label>视频播放地址<input name="vodURL" type="url" value="${attr(video.vodURL)}" maxlength="3000" placeholder="https://"><small class="field-hint">此处仅为实际播放素材；原始出处在“来源资料”中单独维护。</small></label><label>视频时长（秒）<input name="duration" type="number" min="0" max="86400" step="any" value="${Number.isFinite(Number(video.duration)) ? attr(video.duration || 0) : '0'}"></label></div></details>` : ''}${advanced() ? `<details><summary class="details-summary">推荐排序设置</summary><label>关注程度<select name="priorityTier">${optionRows([{id:'normal',name:'普通内容'},{id:'editor_high',name:'优先关注'},{id:'editor_featured',name:'重点推荐'}],video.priorityTier || 'normal','请选择')}</select></label><p class="hint">用于调整内容排序。请保持分类与相关问题准确。</p></details>` : ''}${state.role === 'owner' ? `<details><summary class="details-summary">完整内容数据</summary><pre class="raw-content-data">${escape(JSON.stringify(video,null,2))}</pre></details>` : ''}${advanced() ? `<details><summary class="details-summary">查看操作记录</summary><div id="video-audit">${asArray(response.audit).length ? auditRows(response.audit) : button('video-audit', '加载这条视频的记录', `data-id="${attr(id)}"`)}</div></details>` : ''}</form></div>${reviewFooter(video)}`;
    const form = $('#video-form');
    const classificationNote = {
      pending: '等待 AI 根据这条视频的资料匹配分类。',
      ai: '当前分类由 AI 根据这条视频的资料匹配，可在此调整。',
      channel_default: 'AI 未给出有效分类，已采用频道备用分类，请核对。',
      needs_review: 'AI 未给出有效分类，请人工选择。',
      manual: '当前分类已由人工选定。'
    }[video.youtubeClassificationStatus];
    if (classificationNote) {
      const note = document.createElement('small');
      note.className = 'field-hint';
      note.textContent = classificationNote;
      form.elements.categoryId.insertAdjacentElement('afterend', note);
    }
    classificationUI?.renderDetail(response,form);
    questionsUI?.renderDetail(response,form);
    if (!media && (!advanced() || video.legacyCandidate)) $$('input,textarea,select', form).forEach(control => { control.disabled = true; });
    form.addEventListener('submit', event => event.preventDefault());
    form.addEventListener('input', event => { if (event.target.name === 'qualityScore') return; state.detailDirty = true; $('#save-state').textContent = '有尚未保存的修改'; });
    form.addEventListener('change', event => { if (event.target.name === 'qualityScore') return; state.detailDirty = true; $('#save-state').textContent = '有尚未保存的修改'; });
    bindQualitySlider(form);
    form.elements.parentCategoryId.addEventListener('change', () => { form.elements.categoryId.innerHTML = optionRows(categories().filter(category => category.parentId === form.elements.parentCategoryId.value), '', '请选择二级分类'); });
    $('#review-video')?.addEventListener('error', () => { $('#review-play-error').hidden = false; state.playbackFailed = true; if ($('#media-refresh-controls') && !video.legacyCandidate) $('#media-refresh-controls').hidden = false; });
    scheduleDetailMediaPoll();
  }
  function videoPatch() {
    const form = $('#video-form'); const invalid = form.querySelector(':invalid'); if (invalid?.closest('details')) invalid.closest('details').open = true; if (!form.reportValidity()) return null;
    const data = new FormData(form), current = state.video;
    const patch = { title: data.get('title').trim(), description: data.get('description').trim(), contentSummary: String(data.get('contentSummary') ?? current.contentSummary ?? '').trim(), coachId: data.get('coachId'), parentCategoryId: data.get('parentCategoryId'), categoryId: data.get('categoryId'), tags: [...new Set(data.get('tags').split(/[,，\n]/).map(value => value.trim()).filter(Boolean))].slice(0, 20),
      sourceURL: data.get('sourceURL').trim(), rightsStatus: data.get('rightsStatus'), rightsEvidence: data.get('rightsEvidence').trim() };
    if (data.get('sourcePublishTime')) patch.sourcePublishTime = new Date(data.get('sourcePublishTime')).toISOString();
    else if (current.sourcePublishTime) patch.sourcePublishTime = null;
    if (advanced()) {
      patch.coverURL = data.get('coverURL').trim(); patch.priorityTier = data.get('priorityTier') === 'normal' ? '' : data.get('priorityTier');
      patch.vodFileId = String(data.get('vodFileId') ?? '').trim();
      patch.vodURL = String(data.get('vodURL') ?? '').trim();
      patch.duration = Number(data.get('duration')) || 0;
    }
    if (state.qualityDirty) patch.qualityReview = { qualityScore: Number(data.get('qualityScore')), source: 'manual_review' };
    const questionPatch = questionsUI?.detailPatch(form);
    if (questionPatch?.error) { setFormError('#video-error',questionPatch.error); return null; }
    if (Array.isArray(questionPatch?.questionIds)) patch.questionIds = questionPatch.questionIds;
    return patch;
  }
  function hasMaterialChange(patch, video) {
    return ['vodFileId', 'vodURL'].some(key => patch[key] !== undefined && String(patch[key] || '').trim() !== String(video?.[key] || '').trim());
  }
  function chooseRefreshChanges() {
    return new Promise(resolve => {
      const dialog = $('#form-dialog');
      $('#form-dialog-title').textContent = '先处理尚未保存的修改';
      $('#form-dialog-content').innerHTML = '<div class="form-stack"><p class="muted">刷新视频资料会重新显示这条视频。请先选择如何处理当前修改。</p><button type="button" class="primary" data-refresh-choice="save">先保存，再刷新</button><button type="button" data-refresh-choice="discard">放弃修改，再刷新</button><button type="button" class="quiet" data-refresh-choice="cancel">继续编辑</button></div>';
      dialog.returnValue = '';
      dialog.addEventListener('close', () => resolve(['save', 'discard'].includes(dialog.returnValue) ? dialog.returnValue : 'cancel'), { once: true });
      $$('[data-refresh-choice]', dialog).forEach(control => control.addEventListener('click', () => dialog.close(control.dataset.refreshChoice), { once: true }));
      dialog.showModal();
    });
  }
  async function refreshMediaInfo() {
    if (state.detailBusy || !state.video || state.video.legacyCandidate) return;
    const version = state.detailVersion, id = videoId(state.video);
    const choice = detailHasUnsaved() ? await chooseRefreshChanges() : 'refresh';
    if (choice === 'cancel' || version !== state.detailVersion || !$('#video-dialog').open) return;
    const patch = choice === 'save' ? videoPatch() : null;
    if (choice === 'save' && !patch) return;
    let savedBeforeRefresh = null;
    state.detailBusy = true; detailControls(true); setFormError('#video-error', '');
    try {
      if (patch) {
        const params={videoId:id,video:patch,expectedRevision:state.video.revision,expectedUpdatedAt:state.video.updatedAt};
        savedBeforeRefresh = await api('SaveVideo', {...params,clientMutationId:mutationId('SaveVideo',params)});
        if (!savedBeforeRefresh.video) throw new Error('保存结果暂未确认，视频资料尚未刷新。请重新打开后核对。');
        state.video = savedBeforeRefresh.video; state.savedVideo = savedBeforeRefresh.video; state.detailDirty = false;
      }
      const response = await api('RefreshMediaInfo', { videoId: id, expectedRevision: state.video.revision });
      if (!response.video) throw new Error('视频资料刷新结果暂未确认，请重新打开后核对。');
      state.video = response.video; state.savedVideo = response.video; state.detailDirty = false;
      renderVideoDetail(response); $('#save-state').textContent = '视频资料已刷新'; toast('视频资料已刷新');
      if (state.route === 'library' || state.route === 'todos') navigate();
    } catch (error) {
      if (savedBeforeRefresh?.video) renderVideoDetail(savedBeforeRefresh);
      setFormError('#video-error', `${savedBeforeRefresh?.video ? '整理结果已保存，视频资料未能刷新。' : ''}${readableError(error)}`);
      if ($('#media-refresh-controls')) $('#media-refresh-controls').hidden = false;
    } finally { state.detailBusy = false; detailControls(false); }
  }
  async function saveVideo(publish = false) {
    if (state.detailBusy || !state.video) return;
    const patch = videoPatch(); if (!patch) return;
    const materialChanged = hasMaterialChange(patch, state.video);
    if (materialChanged) publish = false;
    if (publish && mediaPublishBlocked(state.video)) { setFormError('#video-error', mediaStatus(state.video) === 'failed' ? '素材异常，暂时不能发布。请重新检查素材。' : '素材正在检查，通过后才能发布。'); return; }
    if (publish && (!patch.coachId || !patch.parentCategoryId || !patch.categoryId)) { setFormError('#video-error', '发布前，请选择作者、一级分类和二级分类。'); $('#video-error').scrollIntoView({ block: 'center', behavior: 'smooth' }); return; }
    if (publish && ['restricted', 'expired'].includes(patch.rightsStatus)) { setFormError('#video-error', '使用受限或授权已过期的内容不能发布。'); return; }
    state.detailBusy = true; detailControls(true); setFormError('#video-error', '');
    const id = videoId(state.video), expectedUpdatedAt = state.video.updatedAt;
    try {
      const params={videoId:id,video:patch,expectedUpdatedAt,expectedRevision:state.video.revision};
      const saved = await api('SaveVideo', {...params,clientMutationId:mutationId('SaveVideo',params)});
      if (!saved.video) throw new Error('保存结果暂未确认，请重新打开视频核对。');
      state.detailDirty = false; state.video = saved.video;
      if (publish) {
        try {
          if (mediaPublishBlocked(saved.video)) { const error = new Error('素材检查尚未通过'); error.code = mediaStatus(saved.video) === 'failed' ? 'MEDIA_INTEGRITY_FAILED' : 'MEDIA_VERIFICATION_REQUIRED'; throw error; }
          const published = await api('PublishVideo', { videoId: id, expectedRevision: saved.video.revision });
          if (!published.video) throw new Error('发布结果暂未确认，请刷新内容库核对。');
          state.video = published.video; renderVideoDetail(published); toast('视频已发布');
        } catch (error) {
          if (['MEDIA_VERIFICATION_REQUIRED', 'MEDIA_CHECK_PENDING', 'MEDIA_INTEGRITY_FAILED'].includes(error.code)) {
            saved.video.mediaVerification = { ...saved.video.mediaVerification, status: error.code === 'MEDIA_INTEGRITY_FAILED' ? 'failed' : 'pending' };
          }
          renderVideoDetail(saved); setFormError('#video-error', `整理结果已保存，发布未完成。${readableError(error)}`);
        }
      } else { renderVideoDetail(saved); $('#save-state').textContent = materialChanged ? '素材已更换，需先完成素材检查，再重新审看后发布。' : '整理结果已保存'; toast(materialChanged ? '素材已保存，请等待检查并重新审看后再发布' : '整理结果已保存'); }
      if (state.route === 'library' || state.route === 'todos') navigate();
    } catch (error) { setFormError('#video-error', readableError(error)); }
    finally { state.detailBusy = false; detailControls(false); }
  }
  function detailControls(disabled) {
    $$('#video-dialog button,#video-form input,#video-form select,#video-form textarea').forEach(control => { control.disabled = disabled; });
    if (!disabled && mediaPublishBlocked(state.video)) $$('[data-action=publish-video]').forEach(control => { control.disabled = true; });
    if (!disabled && !safeURL(state.video?.vodURL || state.video?.videoURL || state.video?.playURL)) {
      if (!advanced() || state.video?.legacyCandidate) $$('#video-form input,#video-form select,#video-form textarea,[data-action=save-video]').forEach(control => { control.disabled = true; });
      $$('[data-action=publish-video]').forEach(control => { control.disabled = true; });
    }
    if ($('#video-form')) questionsUI?.setDisabled($('#video-form'), disabled || !safeURL(state.video?.vodURL || state.video?.videoURL || state.video?.playURL) && (!advanced() || state.video?.legacyCandidate));
  }
  async function importCandidate(element) {
    if (!state.video || !safeURL(state.video.sourceURL)) return;
    element.disabled = true; element.textContent = '正在添加…';
    try {
      const response = await api('CreateImport', { url: state.video.sourceURL, coachId: state.video.coachId || '', candidateId: videoId(state.video) });
      if (!response.task) throw new Error('任务结果暂未确认，请刷新后再检查。');
      const id = response.task.taskId || response.task.id;
      $('#candidate-import-result').innerHTML = `<div class="notice" style="margin-top:16px">已添加处理任务，完成后可继续审看。</div>${renderTask(response.task)}${button('view-task', '查看处理进度', `data-id="${attr(id)}"`, 'full')}`;
      element.textContent = '任务已添加'; toast('已添加获取任务');
    } catch (error) { toast(readableError(error), true); element.disabled = false; element.textContent = '获取视频供复核'; }
  }
  async function showTask(id) {
    const dialog = $('#form-dialog'); $('#form-dialog-title').textContent = '视频处理进度'; loading($('#form-dialog-content'));
    if (!dialog.open) dialog.showModal();
    try {
      const response = await api('ListTasks', { taskId: id, page: 1, pageSize: 100 });
      const task = list(response, 'tasks').find(item => (item.taskId || item.id || item._id) === id);
      if (!task) throw new Error('暂时没有找到这项任务，请稍后刷新查看。');
      $('#form-dialog-content').innerHTML = `<div class="form-stack">${renderTask(task)}${button('view-task', '刷新处理进度', `data-id="${attr(id)}"`)}${task.resultVideoId ? button('open-task-video', '继续整理视频', `data-id="${attr(task.resultVideoId)}"`, 'primary') : ''}</div>`;
    } catch (error) { $('#form-dialog-content').innerHTML = `<div class="notice error">${escape(readableError(error))}</div>${button('view-task', '重新加载', `data-id="${attr(id)}"`)}`; }
  }
  function rejectVideo() {
    if (state.detailBusy || !state.video) return;
    const dialog = $('#form-dialog'); $('#form-dialog-title').textContent = '不采用这条视频';
    $('#form-dialog-content').innerHTML = `<form id="reject-form" class="form-stack"><p class="muted">保留原始资料与处理记录，不再进入待审核。之后可以恢复为草稿。</p><label>不采用的原因<textarea name="reason" rows="3" maxlength="1000" required placeholder="例如：讲解不准确、内容重复或与教学方向不符。"></textarea></label><p id="reject-error" class="inline-error" role="alert" hidden></p><button type="submit" class="danger">确认不采用</button></form>`;
    dialog.showModal();
    $('#reject-form').addEventListener('submit', async event => {
      event.preventDefault(); const form = event.target, reason = new FormData(form).get('reason').trim(); if (!reason) return;
      const submit = $('button[type=submit]', form); submit.disabled = true; state.detailBusy = true;
      try {
        const response = await api('RejectVideo', { videoId: videoId(state.video), reason, expectedRevision: state.video.revision });
        if (!response.video) throw new Error('操作结果暂未确认，请刷新后核对。');
        state.video = response.video; state.detailDirty = false; dialog.close(); renderVideoDetail(response); toast('已记录为不采用'); navigate();
      } catch (error) { setFormError('#reject-error', readableError(error)); } finally { submit.disabled = false; state.detailBusy = false; }
    });
  }
  async function changeVideoState(name) {
    if (state.detailBusy || !state.video) return;
    const offline = name === 'OfflineVideo';
    if (detailHasUnsaved() && !await confirmAction('有尚未保存的修改', '此操作只变更发布状态，尚未保存的修改会丢失。', '继续')) return;
    const confirmed = await confirmAction(offline ? '将这条视频下架？' : '恢复为草稿？', offline ? '下架后不再向 App 用户公开展示，可以稍后恢复为草稿重新整理。' : '恢复后仍需审看并手动发布，不会立即在 App 中展示。', offline ? '确认下架' : '恢复草稿', offline);
    if (!confirmed) return; state.detailBusy = true; detailControls(true);
    try {
      const response = await api(name, { videoId: videoId(state.video), expectedRevision: state.video.revision });
      if (!response.video) throw new Error('操作结果暂未确认，请重新打开视频核对。');
      state.video = response.video; state.detailDirty = false; renderVideoDetail(response); toast(offline ? '视频已下架' : '已恢复为草稿'); navigate();
    } catch (error) { setFormError('#video-error', readableError(error)); }
    finally { state.detailBusy = false; detailControls(false); }
  }
  function confirmAction(title, copy, text = '确认', danger = false, extra = '') {
    return new Promise(resolve => {
      const dialog = $('#confirm-dialog'); $('#confirm-title').textContent = title; $('#confirm-copy').textContent = copy; $('#confirm-extra').innerHTML = extra;
      $('#confirm-button').textContent = text; $('#confirm-button').className = danger ? 'danger' : 'primary';
      dialog.returnValue = ''; dialog.addEventListener('close', () => resolve(dialog.returnValue === 'confirm'), { once: true }); dialog.showModal();
    });
  }
  async function bulkCategory() {
    if (!advanced() || !state.selected.size) return;
    const ids = [...state.selected], dialog = $('#form-dialog'); $('#form-dialog-title').textContent = `批量分类 · ${ids.length} 条`;
    $('#form-dialog-content').innerHTML = `<form id="bulk-category-form" class="form-stack"><p class="muted">仅修改这批视频的公共分类，不自动发布或标记已审核。</p><label>一级分类<select name="parentCategoryId">${optionRows(parentCategories(), '', '请选择一级分类')}</select></label><label>二级分类<select name="categoryId"><option value="">先选择一级分类</option></select></label><div id="bulk-error" class="inline-error" role="alert" hidden></div><div id="bulk-progress" class="small muted"></div><button type="submit" class="primary">确认修改分类</button></form>`;
    dialog.showModal(); const form = $('#bulk-category-form');
    form.elements.parentCategoryId.addEventListener('change', () => { form.elements.categoryId.innerHTML = optionRows(categories().filter(category => category.parentId === form.elements.parentCategoryId.value), '', '请选择二级分类'); });
    form.addEventListener('submit', async event => { event.preventDefault(); const data = Object.fromEntries(new FormData(form)), controls = $$('button,input,select', form); controls.forEach(control => { control.disabled = true; }); const failed = []; let done = 0; const pending = ids.filter(id => state.selected.has(id));
      for (const id of pending) { try { const source = state.videos.find(video => videoId(video) === id); await api('SaveVideo', { videoId: id, video: data, expectedUpdatedAt: source?.updatedAt, expectedRevision: source?.revision }); state.selected.delete(id); } catch (error) { failed.push({ id, error: readableError(error) }); } done++; if ($('#bulk-progress')) $('#bulk-progress').textContent = `已处理 ${done} / ${pending.length}`; }
      controls.forEach(control => { control.disabled = false; });
      if (failed.length) { setFormError('#bulk-error', `${pending.length - failed.length} 条已保存，${failed.length} 条未完成。${failed[0].error}`); $('#bulk-progress').textContent = '未完成的内容仍保持选中，可关闭后逐条检查。'; }
      else { dialog.close(); toast(`已更新 ${pending.length} 条视频分类`); }
      navigate();
    });
  }
  async function bulkOffline() {
    if (!advanced() || !state.selected.size) return;
    const ids = [...state.selected]; if (!await confirmAction(`下架选中的 ${ids.length} 条视频？`, '内容将停止公开展示，后续可逐条恢复为草稿。', '确认批量下架', true)) return;
    const failed = []; let done = 0, succeeded = 0;
    const bar = $('#bulk-bar');
    for (const id of ids) {
      if (bar) bar.innerHTML = `<div class="bulk-bar"><span class="spinner" aria-hidden="true"></span>正在处理 ${done + 1} / ${ids.length}</div>`;
      try {
        if (!state.staff) throw new Error('登录状态已变化，请重新登录后再试。');
        const source = state.videos.find(video => videoId(video) === id);
        if (!source || source.revision == null || !Number.isFinite(Number(source.revision))) throw new Error('部分视频资料已变化，请刷新内容库后再下架。');
        await api('OfflineVideo', { videoId: id, expectedRevision: source.revision, expectedUpdatedAt: source.updatedAt });
        state.selected.delete(id); succeeded++;
      } catch (error) { failed.push(readableError(error)); }
      done++;
    }
    await navigate(); toast(failed.length ? `${succeeded} 条已下架，${failed.length} 条未完成。${failed[0]}` : `已下架 ${succeeded} 条视频`, !!failed.length);
  }
  function showAccount() {
    const dialog = $('#form-dialog'); $('#form-dialog-title').textContent = '我的账号';
    $('#form-dialog-content').innerHTML = `<div class="form-stack"><div class="account-summary"><strong>${escape(staffName())}</strong><small>${escape(roleNames[state.role])} · ${escape(state.staff.username || '')}</small></div><form id="password-form" class="form-stack"><h3>修改密码</h3><label>当前密码<input name="currentPassword" type="password" autocomplete="current-password" required maxlength="128"></label><label>新密码<input name="newPassword" type="password" autocomplete="new-password" minlength="10" maxlength="128" required><small class="field-hint">至少 10 位，建议使用字母、数字与符号。</small></label><label>再次输入新密码<input name="confirmPassword" type="password" autocomplete="new-password" minlength="10" maxlength="128" required></label><p id="password-error" class="inline-error" role="alert" hidden></p><button type="submit" class="primary">保存新密码</button></form>${state.role === 'owner' ? '<a href="./index.html#content-staff" class="button-link">打开人员管理　›</a>' : ''}<div class="danger-zone">${button('logout', '退出登录', '', 'danger full')}</div></div>`;
    if (state.role === 'owner') $('#password-form').outerHTML = '<div class="notice">负责人密码由原管理后台维护。</div>';
    dialog.showModal();
    $('#password-form')?.addEventListener('submit', async event => { event.preventDefault(); const form = event.target, data = new FormData(form), submit = $('button[type=submit]', form);
      if (data.get('newPassword') !== data.get('confirmPassword')) { setFormError('#password-error', '两次输入的新密码不一致。'); return; }
      submit.disabled = true; setFormError('#password-error', '');
      try { const response = await api('ChangePassword', { currentPassword: data.get('currentPassword'), newPassword: data.get('newPassword') }); if (response.token) setToken(response.token); dialog.close(); if (response.requiresLogin || response.requireLogin || response.sessionRevoked) { showLogin('密码已修改，请使用新密码登录。'); } else toast('密码已修改'); }
      catch (error) { setFormError('#password-error', readableError(error)); } finally { submit.disabled = false; }
    });
  }
  async function logout() {
    if (state.uploading && !await confirmAction('退出工作台？', '上传可能尚未完成，退出后需要重新检查。', '退出')) return;
    try { await api('Logout'); showLogin(); }
    catch (error) { toast(`退出未完成。${readableError(error)}`, true); }
  }
  async function closeDialog(dialog) {
    if (dialog.id === 'video-dialog') {
      if (state.detailBusy) return;
      if (detailHasUnsaved() && !await confirmAction('关闭这条视频？', '尚未保存的修改会丢失。', '放弃修改')) return;
      state.detailDirty = false; state.qualityDirty = false; state.detailVersion++;
    }
    $$('video', dialog).forEach(video => video.pause()); dialog.close();
  }
  function bindImageFallback() {
    $$('#page-content img').forEach(img => img.addEventListener('error', () => { img.hidden = true; if (img.classList.contains('avatar')) { const replacement = document.createElement('span'); replacement.className = 'avatar'; replacement.textContent = '作'; img.after(replacement); } else { const replacement = document.createElement('span'); replacement.textContent = '封面暂不可用'; img.after(replacement); } }, { once: true }));
  }
  document.addEventListener('change', event => {
    const input = event.target.closest('[data-select-video]'); if (!input || !advanced()) return;
    input.checked ? state.selected.add(input.dataset.selectVideo) : state.selected.delete(input.dataset.selectVideo); renderBulkBar();
  });
  document.addEventListener('click', async event => {
    const element = event.target.closest('[data-action]'); if (!element || element.disabled) return;
    const action = element.dataset.action, id = element.dataset.id;
    if (action === 'reload') navigate();
    if (action === 'reload-overview') navigate();
    if (action === 'reload-media-health') navigate();
    if (action === 'overview-filter') applyOverviewFilter(element.dataset.status);
    if (action === 'open-video') { if ($('#form-dialog').open) $('#form-dialog').close(); await openVideo(id); }
    if (action === 'todo-status') { state.todoStatus = element.dataset.status; state.todoPage = 1; navigate(); }
    if (action === 'task-status') { state.taskStatus = element.dataset.status; state.taskPage = 1; navigate(); }
    if (action === 'reset-filters') { state.filters = { query: '', status: '', categoryId: '', coachId: '', page: 1, pageSize: 18 }; state.selected.clear(); navigate(); }
    if (action === 'page') { const page = Math.max(1, Number(element.dataset.page) || 1), kind = element.dataset.kind; if (kind === 'todo') state.todoPage = page; if (kind === 'library') { state.filters.page = page; state.selected.clear(); } if (kind === 'authors') state.authorPage = page; if (kind === 'tasks') state.taskPage = page; if (kind === 'audit') state.auditPage = page; if (kind === 'health') state.mediaHealthPage = page; navigate(); $('#main').scrollIntoView({ block: 'start' }); }
    if (action === 'clear-selection') { state.selected.clear(); $$('[data-select-video],#select-page').forEach(input => { input.checked = false; }); renderBulkBar(); }
    if (action === 'retry-task') await retryTask(id, element);
    if (action === 'retry-upload-commit') await retryUploadCommit(element);
    if (action === 'new-author') editAuthor('');
    if (action === 'edit-author') editAuthor(id);
    if (action === 'youtube-config') await openYouTubeConfig(id);
    if (action === 'youtube-avatar') {
      element.disabled=true;
      try{const result=await window.huibeiYouTubeAvatar.import(api,id,{onProgress:()=>{element.textContent='获取头像中';}});toast(result.state==='completed'?'头像导入成功':result.browserFailed?'浏览器暂未获取，后台继续自动重试':'头像已排队，将自动获取');await navigate();}
      catch(error){toast(readableError(error),true);element.disabled=false;}
    }
    if (action === 'author-videos') { state.filters.coachId = id; state.filters.page = 1; if (location.hash === '#library') navigate(); else location.hash = 'library'; }
    if (action === 'new-category') editCategory('', element.dataset.parent || '');
    if (action === 'edit-category') editCategory(id);
    if (action === 'refresh-media-info') await refreshMediaInfo();
    if (action === 'check-media') await checkMedia(element);
    if (action === 'reload-media-verification') { if (element.dataset.context === 'upload') await refreshUploadMedia(); else await refreshDetailMedia(); }
    if (action === 'candidate-import') await importCandidate(element);
    if (action === 'view-task') await showTask(id);
    if (action === 'open-task-video') { $('#form-dialog').close(); await openVideo(id); }
    if (action === 'reject-video') rejectVideo();
    if (action === 'save-video') await saveVideo(false);
    if (action === 'publish-video') await saveVideo(true);
    if (action === 'offline-video') await changeVideoState('OfflineVideo');
    if (action === 'restore-video') await changeVideoState('RestoreVideo');
    if (action === 'bulk-category') await bulkCategory();
    if (action === 'bulk-offline') await bulkOffline();
    if (action === 'video-audit') { element.disabled = true; try { const result = await api('ListAudit', { videoId: id, page: 1, pageSize: 30 }); $('#video-audit').innerHTML = auditRows(list(result, 'entries')); } catch (error) { toast(readableError(error), true); element.disabled = false; } }
    if (action === 'feedback-kind') { state.feedbackKind = element.dataset.kind; navigate(); }
    if (action === 'feedback-resolve') resolveFeedback(element.dataset.kind, id);
    if (action === 'logout') await logout();
  });
  $$('.close-dialog').forEach(element => element.addEventListener('click', () => closeDialog(element.closest('dialog'))));
  $('#video-dialog').addEventListener('cancel', event => { event.preventDefault(); closeDialog(event.target); });
  $('#video-dialog').addEventListener('close', () => { clearTimeout(state.detailMediaTimer); state.detailVersion++; $$('video', $('#video-dialog')).forEach(video => { video.pause(); video.removeAttribute('src'); video.load(); }); });
  $('#account-button').addEventListener('click', showAccount);
  window.addEventListener('hashchange', () => { if (state.uploading) { if (location.hash !== '#add') location.replace('#add'); toast('视频仍在上传，请保持页面打开。'); return; } navigate(); });
  window.addEventListener('beforeunload', event => { if (state.uploading || state.uploadResult || detailHasUnsaved() || state.detailBusy) { event.preventDefault(); event.returnValue = ''; } });
  $('#login-form').addEventListener('submit', async event => {
    event.preventDefault(); const form = event.target, submit = $('button[type=submit]', form), values = Object.fromEntries(new FormData(form)); submit.disabled = true; submit.textContent = '正在登录…'; setFormError('#login-error', '');
    try { const response = await api('Login', { username: values.username.trim(), password: values.password }); if (!response.token) throw new Error('登录结果暂未确认，请重试。'); setToken(response.token); form.elements.password.value = ''; await startApp(response); }
    catch (error) { setFormError('#login-error', readableError(error)); } finally { submit.disabled = false; submit.textContent = '登录工作台'; }
  });
  async function bootstrap() {
    if (!state.token) return;
    $('#login-screen').hidden = true; $('#app').hidden = false; loading();
    try { await startApp(await api('Me')); }
    catch (error) { showLogin(readableError(error)); }
  }
  bootstrap();
})();
