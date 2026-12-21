/* Shared by the owner administration page and the staff workbench. */
(() => {
  'use strict';

  const escape = value => String(value ?? '').replace(/[&<>"']/g, character =>
    ({'&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;'})[character]);
  const kinds = [['douyin', '抖音'], ['youtube', 'YouTube']];
  const noticeLabels = {pending:'等待发送', sending:'发送中', sent:'已发送', failed:'发送失败', unknown:'送达待核对', none:'无需通知', skipped:'无需通知'};
  const states = {waiting:'等待启动', running:'执行中', settled:'已结算', not_run:'今日未运行'};
  const sum = counts => kinds.reduce((n, [key]) => n + Number(counts?.[key] || 0), 0);
  const goalReached = day => !!day?.didRun && (day.shortfall === 0 ||
    (sum(day.goal) > 0 && kinds.every(([key]) => (day.completed?.[key] || 0) >= (day.goal[key] || 0))));
  const beijing = date => new Date(date).toLocaleString('zh-CN', {timeZone:'Asia/Shanghai', hour12:false});
  const pendingKey = 'huibei.dailyPlan.pendingRun';
  let pendingRunId = '';
  function runRequestId() {
    try { pendingRunId = sessionStorage.getItem(pendingKey) || pendingRunId; } catch (_) { /* Storage is optional. */ }
    if (!pendingRunId) {
      pendingRunId = Array.from(crypto.getRandomValues(new Uint8Array(16)), n => n.toString(16).padStart(2,'0')).join('');
      try { sessionStorage.setItem(pendingKey,pendingRunId); } catch (_) { /* Keep it for this page. */ }
    }
    return pendingRunId;
  }
  function acknowledgeRun(id) {
    if (pendingRunId !== id) return;
    pendingRunId = '';
    try { if (sessionStorage.getItem(pendingKey) === id) sessionStorage.removeItem(pendingKey); } catch (_) { /* Storage is optional. */ }
  }

  function historySummary(recentDays) {
    if (!recentDays?.length) return '';
    const rows = recentDays.map(day => '<tr><th scope="row">' + escape(day.date) + '</th><td>' +
      escape(sum(day.goal)) + '</td><td>' + escape(day.completed?.douyin ?? 0) + '</td><td>' +
      escape(day.completed?.youtube ?? 0) + '</td><td>' + escape(day.shortfall ?? 0) + '</td><td>' +
      escape(noticeLabels[day.notice] || day.notice || '无需通知') + '</td></tr>').join('');
    return '<details><summary>最近结算记录</summary><table class="daily-table"><thead><tr><th>日期</th><th>目标</th>' +
      '<th>抖音已验素材</th><th>YouTube 已验素材</th><th>缺额</th><th>邮件</th></tr></thead><tbody>' + rows + '</tbody></table></details>';
  }

  function platformTable(totals, caption) {
    const rows = kinds.map(([key, name]) => '<tr><th scope="row">' + name + '</th>' +
      ['goal','inFlight','completed','published'].map(field => '<td>' +
        escape(totals[field]?.[key] ?? '—') + '</td>').join('') + '</tr>').join('');
    const legacyCount = totals.legacySubstitutionCount;
    const legacyNote = Number.isInteger(legacyCount) && legacyCount > 0 ?
      '<p>其中 ' + legacyCount + ' 条在规则更新前由其他平台补齐，已保留原记录。</p>' : '';
    return '<table class="daily-table"><caption>' + escape(caption) +
      '</caption><thead><tr><th>平台</th><th>目标条数</th><th>处理中</th><th>素材检查通过</th><th>已确认发布（交付时）</th></tr></thead><tbody>' +
      rows + '</tbody></table>' + legacyNote + (totals.catalogSelected > 0 ?
        '<p>YouTube 从频道目录选入 ' + escape(totals.catalogSelected) + ' 条。可在「采集设置与任务」查看逐条进度。</p>' : '');
  }

  function manualSummary(batch) {
    if (!batch) return '';
    const status = {running:sum(batch.inFlight) ? '处理中' : '等待采集机处理',
      completed:'素材目标已达成',exhausted:batch.catalogSelected ? '可处理作品不足，批次已结束' : '候选不足，批次已结束'}[batch.state] || batch.state;
    return '<section data-daily="manual"><h4>最近的手动批次</h4><p>' +
      escape(batch.runId||'') + ' · ' + escape(beijing(batch.startedAt)) + ' 开始 · ' + escape(status) + ' · 已验素材 ' +
      sum(batch.completed) + ' / ' + sum(batch.goal) + ' 条</p>' + platformTable(batch, '独立批次进度') +
      (['running','exhausted'].includes(batch.state) && batch.reason ? '<p>' + escape(batch.reason) + '</p>' : '') + '</section>';
  }

  function planSummary(response) {
    const {settings, day, windowsOnline} = response;
    const active = day || {};
    const goal = active.goal ? sum(active.goal) : settings.douyinCount + settings.youtubeCount;
    const confirmed = active.didRun && Number.isInteger(active.shortfall) ? Math.max(0, goal - active.shortfall) : sum(active.completed);
    const status = !settings.revision ? '待启用' : !settings.enabled ? '已暂停' :
      active.state === 'running' && goalReached(active) ? '今日素材目标已达成' : states[active.state] || '等待启动';
    const discovery=response.discoveryReport;
    const labels={idle:'等待批次',scanning:'正在查找作品',selected:'已选入作品',exhausted:'本轮目录已查完',failed:'目录检查失败'};
    return '<div class="daily-overview"><div><span>当日已验素材</span><strong>' + confirmed + ' / ' + escape(goal) +
      '</strong></div><div><span>计划状态</span><strong>' + status + '</strong></div><div><span>Windows 采集机</span><strong>' +
      (windowsOnline === true ? '可领取' : '未就绪') + '</strong>' +
      (response.latestHeartbeatAt ? '<small>最近联系 ' + escape(beijing(response.latestHeartbeatAt)) + '</small>' : '') + '</div></div>' +
      (response.discoveryOwner==='linux'?'<p>Linux 目录：'+escape(labels[discovery?.state]||'尚无回执')+
        (discovery?.seenAt?' · '+escape(beijing(discovery.seenAt)):'')+'</p>':'') +
      platformTable(active, (active.date || '今日') + ' · 北京时间 22:00 结算') +
      (['running','settled'].includes(active.state) && !goalReached(active) && active.shortfall !== 0 && active.reason ? '<p>' + escape(active.reason) + '</p>' : '') +
      (active.state === 'settled' ? '<p>当日缺额 ' + escape(active.shortfall ?? 0) + ' 条' +
        (active.notice ? ' · 邮件' + escape(noticeLabels[active.notice] || active.notice) : '') + '</p>' : '') +
      manualSummary(response.manualRun) + historySummary(response.recentDays);
  }

  function mount(root, request) {
    root.innerHTML = `<section class="daily-plan"><div class="daily-heading"><h3>每日计划</h3>
      <button type="button" data-daily="refresh">刷新状态</button></div>
      <form class="daily-form"><fieldset disabled><div class="daily-fields">
        <label>抖音（条）<input name="douyinCount" type="number" min="0" max="200" step="1" required></label>
        <label>YouTube（条）<input name="youtubeCount" type="number" min="0" max="200" step="1" required></label>
        <label>开始时间（北京时间）<input name="startTime" type="time" min="00:00" max="21:59" required></label>
      </div>
      <p class="daily-hint" data-daily="count-hint"></p><div class="daily-actions">
        <button type="submit">保存计划</button><button type="button" data-daily="toggle">启用每日计划</button>
        <button type="button" data-daily="run" class="daily-primary">立即执行</button>
      </div><p class="daily-hint" data-daily="run-hint"></p></fieldset></form>
      <p data-daily="message" role="status">正在读取每日计划…</p><p data-daily="error" role="alert" hidden></p>
      <div data-daily="summary"></div></section>`;
    const form = root.querySelector('form'), fields = form.elements;
    const part = key => root.querySelector('[data-daily="' + key + '"]');
    const fieldset = root.querySelector('fieldset');
    let current = null, busy = false;
    const connected = () => form.isConnected;
    const values = () => ({douyinCount:fields.douyinCount.valueAsNumber, youtubeCount:fields.youtubeCount.valueAsNumber,
      startTime:fields.startTime.value});
    const dirty = () => current && Object.entries(values()).some(([key, value]) => value !== current.settings[key]);

    function validateCounts() {
      const {douyinCount, youtubeCount} = values();
      const total = douyinCount + youtubeCount;
      const validCounts = [douyinCount, youtubeCount].every(n => Number.isInteger(n) && n >= 0 && n <= 200);
      const rangeError = validCounts && (total < 1 || total > 200) ? '两个平台合计应为 1 至 200 条。' : '';
      fields.youtubeCount.setCustomValidity(rangeError);
      part('count-hint').textContent = rangeError || (validCounts ?
        '每日共 ' + total + ' 条。填 0 可跳过该平台，缺额保留在原平台。' : '请为每个平台填写 0 至 200 的整数。');
      return validCounts && !rangeError;
    }

    function controls() {
      const changed = dirty();
      fieldset.disabled = busy || !current;
      part('refresh').disabled = busy;
      if (!current) return;
      const valid = validateCounts();
      part('run').disabled = busy || !current.settings.revision || changed || !valid;
      const independent = current.runWindowClosed || !current.settings.enabled || current.day?.state === 'settled' || goalReached(current.day);
      part('run-hint').textContent = !current.settings.revision || !valid ? '先保存两个平台的目标条数，再点「立即执行」。' :
        changed ? '请先保存或还原修改，再点「立即执行」。' :
        independent && current.manualRun?.state === 'running' ? '独立批次正在执行。再次点击可查看同一批次的进度。' :
        !current.settings.enabled ? '每日计划已暂停。点「立即执行」可按已保存的目标单独执行一批。' :
        current.runWindowClosed ? '已过北京时间 22:00。现在点「立即执行」会按已保存的目标另开一批，明天的每日计划照常。' :
        goalReached(current.day) ? '今日计划已完成。点「立即执行」会按已保存的条数单独运行一批。' :
        independent ? '现在点「立即执行」会按已保存的目标启动独立批次。' :
        '点「立即执行」可马上启动今天的计划，已开始的计划会继续使用今天剩余的名额。';
      // A pause must remain available even when a form edit is unfinished.
      part('toggle').textContent = current.settings.enabled ? '暂停自动采集' :
        current.settings.revision ? '恢复自动采集' : '启用每日计划';
      part('toggle').hidden = !current.settings.revision;
      form.querySelector('[type=submit]').textContent = current.settings.revision ? '保存计划' : '启用并保存每日计划';
      part('toggle').disabled = !current.settings.enabled && (changed || !valid);
    }
    async function update(action, params = {}, message = '', fill = true) {
      if (busy || !connected()) return;
      busy = true; controls();
      part('error').hidden = true;
      if (action === 'RunDailyPlan') part('message').textContent = '正在提交执行请求…';
      try {
        const response = await request(action, params);
        if (!connected()) return;
        if (!response?.settings || typeof response.settings.enabled !== 'boolean') throw Error('后台没有返回每日计划配置。');
        if (![response.settings.douyinCount,response.settings.youtubeCount].every(Number.isInteger))
          throw Error('后台尚未返回两个平台的条数，请刷新后重试。');
        if (action === 'RunDailyPlan') {
          const execution = response.execution;
          if (!execution?.runId || !['manual','daily'].includes(execution.kind)) {
            throw Error('工作台未确认此次执行，请刷新状态后重试。');
          }
          if (execution.kind === 'manual') {
            message = response.manualRun?.runId !== execution.runId ? '上次请求的手动批次已受理，下表显示最近的批次。' :
              execution.reused ? '已找到同一手动批次，进度见下表。' : '独立批次已入队，进度见下表。';
          } else {
            message = execution.runId !== response.day?.date ? execution.runId + ' 的每日计划已受理。' :
              goalReached(response.day) ? '今天的素材目标已完成，本次新增任务 0 条。' :
              '今天的计划已启动，进度见下表。';
          }
          acknowledgeRun(params.requestId);
        }
        if (!fill && action === 'GetDailyPlan' && current.settings.revision !== response.settings.revision) {
          message = '计划已在其他页面更改，已载入最新设置。请核对后再编辑。';
          fill = true;
        }
        current = response;
        if (fill) {
          for (const key of ['douyinCount','youtubeCount','startTime']) fields[key].value = response.settings[key];
        }
        part('summary').innerHTML = planSummary(response);
        part('message').textContent = message || (!response.settings.revision ?
          '首次启用后，每日计划将接管抖音原有定时排程。' : '');
      } catch (error) {
        if (connected()) {
          part('error').textContent = error.message || '操作未完成，请刷新状态后重试。';
          part('error').hidden = false; part('message').textContent = '';
        }
      } finally { busy = false; if (connected()) controls(); }
    }
    form.addEventListener('input', () => {
      controls();
      part('message').textContent = '';
    });
    form.addEventListener('submit', event => {
      event.preventDefault();
      if (!current) return;
      validateCounts();
      if (!form.reportValidity()) return;
      update('SaveDailyPlan', {...values(), enabled:current.settings.revision ? current.settings.enabled : true,
        expectedRevision:current.settings.revision}, '计划已保存。');
    });
    part('refresh').addEventListener('click', () => update('GetDailyPlan', {}, '', !dirty()));
    part('toggle').addEventListener('click', () => {
      if (!current) return;
      const {enabled, douyinCount, youtubeCount, startTime, revision} = current.settings;
      update('SaveDailyPlan', {enabled:!enabled, douyinCount, youtubeCount, startTime, expectedRevision:revision},
        enabled ? '已暂停分配新名额。' : '每日计划已启用。', !dirty());
    });
    part('run').addEventListener('click', () => {
      if (part('run').disabled) return;
      update('RunDailyPlan', {requestId:runRequestId()});
    });
    return update('GetDailyPlan');
  }
  const youtubeHome = 'https://www.youtube.com';
  function parseChannel(value) {
    const input = String(value || '').trim();
    let id = /^UC[\w-]{22}$/.test(input) ? input : '', handle = '';
    if (!id) {
      try {
        if (input.startsWith('@')) handle = input;
        else {
          if (/[\s\\]|(?:^|\/)(?:\.|%2e){1,2}(?=\/|[?#]|$)/i.test(input)) return null;
          const address = /^(?:www\.|m\.)?youtube\.com\//i.test(input) ? 'https://' + input : input;
          const url = new URL(address);
          if (url.protocol !== 'https:' || url.username || url.password || url.port ||
              !['www.youtube.com','m.youtube.com','youtube.com'].includes(url.hostname)) return null;
          const path = url.pathname.replace(/\/$/, '').replace(/\/(?:videos|shorts|featured|streams|playlists)$/, '');
          id = path.match(/^\/channel\/(UC[\w-]{22})$/)?.[1];
          if (!id) handle = decodeURIComponent(path.slice(1));
        }
        if (!id) {
          handle = handle.normalize('NFC');
          if (!/^@[\p{L}\p{M}\p{N}_.·-]{1,100}$/u.test(handle)) return null;
        }
      } catch (_) { return null; }
    }
    return {url: id ? youtubeHome+'/channel/'+id : new URL('/'+handle,youtubeHome).href, id: id || '', handle};
  }
  // Ignore labels added by the server and the different platform order used by the two forms.
  function sameLinks(before,after) {
    const fields = list => list.map(link => JSON.stringify([
      link.platform, link.platform === 'youtube' ? (parseChannel(link.url)?.url || link.url || '') : link.url || '',
      link.displayName || link.displayId || ''
    ])).sort();
    return JSON.stringify(fields(before)) === JSON.stringify(fields(after));
  }
  window.huibeiYouTubeChannel = {parse:parseChannel,sameLinks,
    pending:'待核对频道。目录服务同步后，请刷新查看采集设置。'};
  window.huibeiDailyAutomation = {mount};
})();
