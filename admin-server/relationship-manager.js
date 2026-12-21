/* Loaded after the existing admin script: uses its verified session and user search. */
(() => {
  const panel = document.getElementById('panel-relationships');
  const apiURL = USE_SAME_ORIGIN_API ? '/plaza-api/coachWorkspace' : CLOUDBASE_VIDEO_PLAZA_API.replace(/videoPlaza$/, 'coachWorkspace');
  const state = { entered:false, base:null, perspective:null, accounts:[], accountPage:1, accountTotal:0,
    peers:new Map(), selected:new Map(), targets:[], targetPage:1, targetTotal:0, searching:false,
    friendNextIndex:null, friendTotal:0, preview:null, jobs:[], busy:false, relationLoading:false, targetLoading:false, accountLoading:false,
    get loading() { return this.relationLoading || this.targetLoading; },
    get error() { return this.relationError || this.targetError; },
    baseSeq:0, accountSeq:0, targetSeq:0, relationError:'', targetError:'', accountError:'', operations:[] };
  const labels = { 'coach:true':'添加教练', 'student:true':'添加学员', 'friend:true':'添加好友',
    'coach:false':'解除此教练关系', 'student:false':'解除此学员关系', 'friend:false':'删除好友' };
  const perspectives = {
    learner:{ title:'作为学员', detail:'管理我的教练', relationship:'coach' },
    teacher:{ title:'作为教练', detail:'管理我的学员', relationship:'student' },
    friends:{ title:'管理好友', detail:'账号关系，不分身份', relationship:'friend' }
  };
  const name = user => user.nickname || user.username || user.userId;
  const accountLabel = user => user.username || name(user);
  const relationship = () => perspectives[state.perspective]?.relationship;
  const canCoach = user => state.peers.get(user.userId)?.coachApproved ?? (user.coachApproved ?? user.coachAuthorizationStatus === 'approved');
  const direction = (type, base, peer) => type === 'friend' ? `${accountLabel(base)} ↔ ${accountLabel(peer)}（好友）`
    : type === 'student' ? `${accountLabel(base)}（教练） → ${accountLabel(peer)}（学员）`
      : `${accountLabel(peer)}（教练） → ${accountLabel(base)}（学员）`;
  const inactive = user => ['disabled','merged','deleting','deleted'].includes(user.status);
  const checked = id => state.selected.has(id) ? 'checked' : '';
  async function apiCall(action, params) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 65000);
    try {
      const response = await fetch(apiURL, { method:'POST', headers:{'Content-Type':'application/json'},
        body:JSON.stringify({ action, ...params, adminKey }), cache:'no-store', signal:controller.signal });
      const data = await response.json();
      if (!data.success) throw Object.assign(new Error(data.error || '关系操作失败'), { code:data.code });
      return data.data;
    } catch (error) {
      if (error.name === 'AbortError') throw new Error('请求超时，操作可能已经生效。可刷新查看，或重试同一项。');
      throw error;
    } finally { clearTimeout(timer); }
  }
  panel.innerHTML = `
    <div class="rel-title"><div><h2>账号关系管理</h2><p class="rel-hint">先选账号，再选本次管理身份。同一账号的教练、学员关系分别管理。</p></div><span class="rel-live">操作会改变真实关系</span></div>
    <div class="rel-layout">
      <aside class="rel-box"><h3>1. 选择账号</h3>
        <form class="rel-search" data-form="accounts"><input id="rel-account-search" aria-label="搜索主账号" placeholder="姓名、账号、手机号或邮箱"><button class="btn btn-primary" type="submit">搜索</button></form>
        <div id="rel-accounts" class="rel-account-list"></div><div id="rel-account-pager" class="rel-pager"></div>
      </aside>
      <div><section class="rel-box"><div id="rel-base"></div><div id="rel-perspectives"></div><div id="rel-error" role="status"></div>
        <div id="rel-controls" hidden>
          <div id="rel-direction-hint" class="rel-direction-hint" role="status"></div>
          <form class="rel-search" data-form="targets"><input id="rel-target-search" aria-label="搜索要配置关系的账号" placeholder="搜索要添加关系的账号"><button type="submit" class="btn btn-primary">搜索账号</button><button type="button" class="btn" data-do="existing">相关账号</button></form>
          <div id="rel-selected"></div>
          <div class="rel-actions"><div class="rel-toolbar" id="rel-add-actions"></div><div class="rel-toolbar" id="rel-remove-actions"></div></div>
          <p class="rel-hint">两个师生方向可以同时存在，分别建立和解除。建立师生关系会同时成为好友；解除当前方向保留反向关系、好友和历史内容。</p>
          <div class="table-wrap"><table class="rel-table"><thead><tr><th><input type="checkbox" id="rel-select-page" aria-label="选择本页账号"></th><th>对方账号</th><th id="rel-current-column">本次管理的关系</th><th>其他关系（独立）</th></tr></thead><tbody id="rel-targets"></tbody></table></div>
          <div id="rel-target-pager" class="rel-pager"></div>
        </div>
      </section><section id="rel-preview" class="rel-box rel-preview" hidden></section>
      <section id="rel-results" class="rel-box" hidden aria-live="polite"></section>
      <section id="rel-history" class="rel-box" hidden></section></div>
    </div>`;
  function button(action, text, attrs = '') { return `<button type="button" class="btn btn-sm" data-do="${action}" ${attrs}>${text}</button>`; }
  function renderAccounts() {
    document.getElementById('rel-accounts').innerHTML = state.accountLoading ? '<p class="rel-hint">正在读取账号…</p>' :
      state.accountError ? `<p class="rel-error">${esc(state.accountError)}</p>` : state.accounts.map(user => `<button type="button" class="rel-user ${state.base?.userId === user.userId ? 'selected' : ''}" data-base="${esc(user.userId)}" ${state.busy ? 'disabled' : ''}><strong>${esc(name(user))}</strong><small>${esc(user.username || '')}${user.coachAuthorizationStatus === 'approved' ? ' · 已认证教练' : ''}</small><small>${esc(user.userId)}</small></button>`).join('') || '<p class="rel-hint">没有找到账号</p>';
    document.getElementById('rel-account-pager').innerHTML = `${button('account-prev','上一页',state.accountPage <= 1 || state.accountLoading ? 'disabled' : '')}<span>第 ${state.accountPage} 页 · 共 ${state.accountTotal} 人</span>${button('account-next','下一页',state.accountPage * 12 >= state.accountTotal || state.accountLoading ? 'disabled' : '')}`;
  }
  function status(value) { return value === 'active' ? '<span class="rel-label">已建立</span>' : `<span class="rel-muted">${value === 'disconnected' ? '已解除' : '未建立'}</span>`; }
  const friendLabels = { mutual:'双向好友已建立', outgoing:'仅当前账号添加了对方', incoming:'仅对方添加了当前账号', none:'未建立好友' };
  function friendStatus(row) {
    return `${esc(row ? friendLabels[row.imRelation] || '好友状态待确认' : '好友状态未加载')}${row?.friendSpace === 'disconnected' ? '<br><span class="rel-muted">好友空间已解除</span>' : ''}`;
  }
  function teachingStatus(type, user, row) {
    return `<span class="rel-direction">${esc(direction(type, state.base, user))}</span>${status(row?.[type])}`;
  }
  function visibleUsers() { return state.searching ? state.targets : [...state.peers.values()].map(row => row.user); }
  function render() {
    renderAccounts();
    const current = relationship(), baseLabel = state.base ? accountLabel(state.base) : '';
    document.getElementById('rel-base').innerHTML = state.base ? `<div class="rel-title"><div><h3>${esc(name(state.base))}的关系</h3><span class="rel-user-id">账号：${esc(state.base.username || state.base.userId)}</span></div>${button('refresh','刷新关系')}</div><p class="rel-hint">${state.base.coachApproved ? '学员身份 · 教练身份（已认证），可分别建立两个方向的师生关系。' : '学员身份可用；教练尚未认证，新增学员前请先到“教练认证”设置。'}</p>` : '<div class="rel-empty">从左侧选择一个账号，开始配置关系。</div>';
    document.getElementById('rel-perspectives').innerHTML = state.base ? `<h3 class="rel-step">2. 选择本次管理身份</h3><div class="rel-perspectives" role="group" aria-label="本次管理身份">${Object.entries(perspectives).map(([key, item]) => `<button type="button" class="rel-perspective" data-perspective="${key}" aria-pressed="${state.perspective === key}"><strong>${item.title}</strong><span>${item.detail}</span></button>`).join('')}</div>${!current ? '<p class="rel-hint">请选择上方一项，再搜索和勾选对方账号。</p>' : ''}` : '';
    document.getElementById('rel-controls').hidden = !state.base || !current;
    document.getElementById('rel-direction-hint').textContent = current === 'coach' ? `本次：${baseLabel} 是学员，对方是教练。反向的“${baseLabel} 教对方”独立显示、独立操作。`
      : current === 'student' ? `本次：${baseLabel} 是教练，对方是学员。反向的“对方教 ${baseLabel}”独立显示、独立操作。`
        : '本次只管理双方账号的好友关系，不区分教练或学员身份。删除好友保留两个方向的师生关系及历史内容。';
    document.getElementById('rel-current-column').textContent = current === 'coach' ? `当前方向：${baseLabel} 是学员` : current === 'student' ? `当前方向：${baseLabel} 是教练` : '当前：账号好友关系';
    document.getElementById('rel-target-search').placeholder = current === 'coach' ? '搜索要连接的教练账号' : current === 'student' ? '搜索要连接的学员账号' : '搜索好友账号';
    document.getElementById('rel-error').innerHTML = state.error ? `<p class="rel-error">${esc(state.error)}</p>` : '';
    document.getElementById('rel-selected').innerHTML = `<div class="rel-title"><strong>3. 勾选对方账号 · 已选 ${state.selected.size} 人</strong>${button('clear','清空选择')}</div><div class="rel-tags">${[...state.selected.values()].map(user => `<button class="rel-tag" type="button" data-remove="${esc(user.userId)}">${esc(name(user))} ×</button>`).join('')}</div>`;
    const actions = enabled => current ? `<button class="btn ${enabled ? 'btn-primary' : ''}" type="button" data-operation="${current}:${enabled}" ${!state.selected.size || state.loading || state.error || state.busy || (enabled && current === 'student' && !state.base?.coachApproved) ? 'disabled' : ''}>${labels[`${current}:${enabled}`]}</button>` : '';
    document.getElementById('rel-add-actions').innerHTML = actions(true);
    document.getElementById('rel-remove-actions').innerHTML = actions(false);
    document.getElementById('rel-targets').innerHTML = state.loading ? '<tr><td colspan="4" class="rel-empty">正在读取真实关系…</td></tr>' :
      visibleUsers().map(user => {
        const row = state.peers.get(user.userId);
        const currentStatus = current === 'friend' ? friendStatus(row) : teachingStatus(current, user, row);
        const other = current === 'friend'
          ? `${teachingStatus('coach', user, row)}<hr>${teachingStatus('student', user, row)}`
          : `<span class="rel-muted">反向师生</span>${teachingStatus(current === 'coach' ? 'student' : 'coach', user, row)}<hr><span class="rel-muted">账号好友：</span>${friendStatus(row)}`;
        return `<tr><td><input type="checkbox" data-peer="${esc(user.userId)}" aria-label="选择 ${esc(name(user))}" ${checked(user.userId)} ${state.busy ? 'disabled' : ''}></td><td><strong>${esc(name(user))}</strong><span class="rel-user-id">${esc(user.username || user.userId)}</span><span class="rel-muted">${canCoach(user) ? '学员 · 已认证教练' : '学员 · 教练未认证'}</span>${inactive(user) ? '<br><span class="rel-muted">账号不可用</span>' : ''}</td><td data-current-relation="${esc(user.userId)}">${currentStatus}</td><td class="rel-other-relations">${other}</td></tr>`;
      }).join('') || '<tr><td colspan="4" class="rel-empty">没有可显示的关系。可以在上方搜索账号并添加。</td></tr>';
    document.getElementById('rel-target-pager').innerHTML = state.searching ? `${button('target-prev','上一页',state.targetPage <= 1 ? 'disabled' : '')}<span>搜索结果 ${state.targetTotal} 人 · 第 ${state.targetPage} 页</span>${button('target-next','下一页',state.targetPage * 20 >= state.targetTotal ? 'disabled' : '')}` : `<span>已加载 ${state.peers.size} 个相关账号 · IM 好友总数 ${state.friendTotal}</span>${state.friendNextIndex !== null ? button('more-friends','加载更多好友') : ''}`;
    document.getElementById('rel-select-page').checked = visibleUsers().length > 0 && visibleUsers().every(user => state.selected.has(user.userId));
    const history = document.getElementById('rel-history');
    const operations = state.operations.filter(op => op.relationship === current);
    history.hidden = !operations.length;
    history.innerHTML = '<h3>当前身份的最近操作</h3>' + operations.map(op => `<div class="rel-result"><strong>${esc(labels[`${op.relationship}:${op.enabled}`])}</strong> · ${esc(direction(op.relationship, state.base, state.peers.get(op.peerId)?.user || { userId:op.peerId }))}<br><span class="rel-hint">${esc(new Date(op.createdAt).toLocaleString('zh-CN'))} · ${esc({complete:'已完成',working:'处理中',failed:'未完成'}[op.state] || op.state)}${op.error ? ` · ${esc(op.error)}` : ''}</span></div>`).join('');
    panel.querySelectorAll('input,button').forEach(element => { if (state.busy) element.disabled = true; });
    renderResults();
  }
  function renderResults() {
    const box = document.getElementById('rel-results'); box.hidden = !state.jobs.length || state.jobs[0].relationship !== relationship();
    if (!state.jobs.length) return;
    box.innerHTML = `<div class="rel-title"><h3>${state.busy ? '正在逐项执行…' : '本次操作结果'}</h3>${!state.busy && state.jobs.some(job => job.state === 'failed') ? button('retry','重试未完成项') : ''}</div>` +
      state.jobs.map(job => `<div class="rel-result ${job.state === 'failed' ? 'error' : job.state === 'complete' ? 'success' : ''}">${esc(direction(job.relationship, state.base, job.peer))} · ${esc(labels[`${job.relationship}:${job.enabled}`])} · ${esc({waiting:'等待执行',working:'处理中',complete:'已完成并核验',failed:'未完成'}[job.state])}${job.error ? `<br>${esc(job.error)}` : ''}</div>`).join('');
  }
  async function loadAccounts(page = 1) {
    const seq = ++state.accountSeq; state.accountLoading = true; state.accountPage = page; state.accountError = ''; renderAccounts();
    try {
      const data = await analyticsApi('getCoachManagementUsers', { page, pageSize:12, search:document.getElementById('rel-account-search').value.trim() });
      if (seq !== state.accountSeq) return;
      state.accounts = data.users || []; state.accountTotal = data.total || 0;
    } catch (error) { if (seq === state.accountSeq) state.accountError = `加载账号失败：${error.message}`; }
    finally { if (seq === state.accountSeq) { state.accountLoading = false; renderAccounts(); } }
  }
  async function loadRelations(more = false) {
    if (!state.base) return;
    const seq = ++state.baseSeq, baseId = state.base.userId;
    state.relationLoading = true; state.relationError = ''; render();
    try {
      const data = await apiCall('adminGetRelationships', { userId:baseId, friendStartIndex:more ? state.friendNextIndex : 0 });
      if (seq !== state.baseSeq || baseId !== state.base?.userId) return;
      state.base = data.user;
      if (!more) state.peers.clear();
      data.peers.forEach(row => state.peers.set(row.peerId, row));
      state.friendNextIndex = data.friendNextIndex; state.friendTotal = data.friendTotal; state.operations = data.operations || [];
    } catch (error) { if (seq === state.baseSeq) state.relationError = `关系读取失败：${error.message}`; }
    finally { if (seq === state.baseSeq) { state.relationLoading = false; render(); } }
  }
  async function searchTargets(page = 1) {
    const seq = ++state.targetSeq, baseId = state.base?.userId;
    state.searching = true; state.targetPage = page; state.targetLoading = true; state.targetError = ''; render();
    try {
      const data = await analyticsApi('getCoachManagementUsers', { page, pageSize:20, search:document.getElementById('rel-target-search').value.trim() });
      if (seq !== state.targetSeq || baseId !== state.base?.userId) return;
      state.targets = (data.users || []).filter(user => user.userId !== baseId); state.targetTotal = data.total || 0;
    } catch (error) { if (seq === state.targetSeq) state.targetError = `搜索失败：${error.message}`; }
    finally { if (seq === state.targetSeq) { state.targetLoading = false; render(); } }
  }
  function preview(operation) {
    if (!state.base || !state.selected.size || state.busy || state.loading || state.error) return;
    const [type, flag] = operation.split(':'), enabled = flag === 'true';
    if (type !== relationship()) return;
    const peers = [...state.selected.values()];
    state.preview = { userId:state.base.userId, relationship:type, enabled, peers };
    const box = document.getElementById('rel-preview'); box.hidden = false;
    box.innerHTML = `<h3>确认：${esc(labels[operation])} · ${peers.length} 项</h3><ol>${peers.map(peer => `<li>${esc(direction(type, state.base, peer))}</li>`).join('')}</ol><p class="rel-hint">${type !== 'friend' ? '只操作上面写明的师生方向，反向师生关系保留。' : '只操作账号好友关系，两个方向的师生关系保留。'}执行后真实生效。${enabled && type !== 'friend' ? '双方也会成为好友。' : !enabled ? '已有聊天、视频和讨论记录保留。' : ''}</p><div class="rel-toolbar"><button type="button" class="btn btn-primary" data-do="execute">执行这 ${peers.length} 项</button>${button('cancel','取消')}</div>`;
    box.scrollIntoView({ behavior:'smooth', block:'nearest' });
  }
  async function execute(retry = false) {
    if (state.busy || (!retry && !state.preview)) return;
    if (retry && state.jobs[0]?.relationship !== relationship()) return;
    if (!retry) {
      const selected = state.preview;
      state.jobs = selected.peers.map(peer => ({ peer, userId:selected.userId, relationship:selected.relationship, enabled:selected.enabled, requestId:crypto.randomUUID ? crypto.randomUUID() : Array.from(crypto.getRandomValues(new Uint8Array(16)), n => n.toString(16).padStart(2,'0')).join(''), state:'waiting' }));
    }
    state.preview = null; document.getElementById('rel-preview').hidden = true;
    state.busy = true; render();
    try {
      for (const job of state.jobs.filter(job => job.state !== 'complete')) {
        job.state = 'working'; job.error = ''; renderResults();
        try {
          await apiCall('adminSetRelationship', { userId:job.userId, peerId:job.peer.userId,
            relationship:job.relationship, enabled:job.enabled, requestId:job.requestId });
          job.state = 'complete';
        } catch (error) { job.state = 'failed'; job.error = error.message; }
        renderResults();
      }
    } finally {
      state.busy = false;
      // Re-enable static form elements too; render sets individual action availability.
      panel.querySelectorAll('input,button').forEach(element => { element.disabled = false; });
      await loadRelations();
    }
  }
  panel.addEventListener('submit', event => {
    event.preventDefault(); if (state.busy) return;
    if (event.target.dataset.form === 'accounts') loadAccounts(1);
    else searchTargets(1);
  });
  panel.addEventListener('change', event => {
    if (state.busy) return;
    state.preview = null; document.getElementById('rel-preview').hidden = true;
    const id = event.target.dataset.peer;
    const users = id ? visibleUsers().filter(user => user.userId === id) : event.target.id === 'rel-select-page' ? visibleUsers() : [];
    for (const user of users) {
      if (!event.target.checked) state.selected.delete(user.userId);
      else if (state.selected.size < 20) state.selected.set(user.userId, user);
      else { toast('每批最多选择 20 个账号，可以分批执行。', 'error'); break; }
    }
    render();
  });
  panel.addEventListener('click', event => {
    const element = event.target.closest('button'); if (!element || element.disabled || state.busy) return;
    if (element.dataset.base) {
      ++state.targetSeq; state.targetLoading = false; state.targetError = '';
      state.base = state.accounts.find(user => user.userId === element.dataset.base); state.perspective = null; state.selected.clear(); state.peers.clear(); state.jobs = []; state.operations = []; state.searching = false;
      document.getElementById('rel-target-search').value = '';
      state.preview = null; document.getElementById('rel-preview').hidden = true; loadRelations(); return;
    }
    if (element.dataset.perspective && perspectives[element.dataset.perspective]) {
      if (state.perspective === element.dataset.perspective) return;
      state.perspective = element.dataset.perspective;
      state.selected.clear(); state.preview = null; document.getElementById('rel-preview').hidden = true;
      render(); return;
    }
    if (element.dataset.remove) { state.selected.delete(element.dataset.remove); document.getElementById('rel-preview').hidden = true; state.preview = null; render(); return; }
    if (element.dataset.operation) { preview(element.dataset.operation); return; }
    switch (element.dataset.do) {
      case 'account-prev': loadAccounts(state.accountPage - 1); break;
      case 'account-next': loadAccounts(state.accountPage + 1); break;
      case 'target-prev': searchTargets(state.targetPage - 1); break;
      case 'target-next': searchTargets(state.targetPage + 1); break;
      case 'clear': state.selected.clear(); state.preview = null; document.getElementById('rel-preview').hidden = true; render(); break;
      case 'existing': ++state.targetSeq; state.targetLoading = false; state.targetError = ''; state.searching = false; loadRelations(); break;
      case 'refresh': loadRelations(); break;
      case 'more-friends': loadRelations(true); break;
      case 'cancel': state.preview = null; document.getElementById('rel-preview').hidden = true; break;
      case 'execute': execute(); break;
      case 'retry': execute(true); break;
    }
  });
  window.openRelationshipManager = () => {
    switchTab('relationships');
    if (!state.entered) { state.entered = true; render(); loadAccounts(); }
  };
})();
