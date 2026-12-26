/* Shared by the owner administration page and the staff workbench. */
(() => {
  'use strict';

  const escape = value => String(value ?? '').replace(/[&<>"']/g, character =>
    ({'&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;'})[character]);
  const kinds = [['douyin', '抖音'], ['youtube', 'YouTube']];
  const noticeLabels = {pending:'等待发送', sending:'发送中', sent:'已发送', failed:'发送失败', unknown:'送达待核对', none:'无需通知', skipped:'无需通知'};
  const states = {waiting:'等待启动', running:'执行中', settled:'已结算', not_run:'今日未运行'};
  const sum = counts => kinds.reduce((n, [key]) => n + Number(counts?.[key] || 0), 0);
  const targetCounts = day => day?.targetCompleted || day?.completed;
  const publishedTotal = batch => batch?.completionPolicy === 'published_total';
  const publicCount = counts => kinds.every(([key])=>Number.isInteger(counts?.[key])) ? sum(counts) : null;
  const goalReached = day => !!day?.didRun && (Number.isInteger(day.shortfall) ? day.shortfall===0 :
    (sum(day.goal) > 0 && kinds.every(([key]) => (targetCounts(day)?.[key] || 0) >= (day.goal[key] || 0))));
  const beijing = date => new Date(date).toLocaleString('zh-CN', {timeZone:'Asia/Shanghai', hour12:false});
  const timeLabel = date => date&&Number.isFinite(new Date(date).getTime())?beijing(date):'—';
  const pendingKey = 'huibei.extraPlan.pendingRun.v1';
  let pendingRun = null;
  function validTarget({douyinCount,youtubeCount}) {
    return [douyinCount,youtubeCount].every(n=>Number.isInteger(n)&&n>=0&&n<=200)&&douyinCount+youtubeCount>=1&&douyinCount+youtubeCount<=200;
  }
  function runRequest(target) {
    try {
      const saved=JSON.parse(sessionStorage.getItem(pendingKey)||'null');
      if(saved&&/^[a-f0-9]{32}$/.test(saved.requestId)&&validTarget(saved))pendingRun=saved;
    }catch (_) { /* Storage is optional. */ }
    if(!pendingRun){
      const requestId=Array.from(crypto.getRandomValues(new Uint8Array(16)), n=>n.toString(16).padStart(2,'0')).join('');
      pendingRun={requestId,...target};
      try { sessionStorage.setItem(pendingKey,JSON.stringify(pendingRun)); } catch (_) { /* Keep it for this page. */ }
    }
    return {...pendingRun,mode:'independent'};
  }
  function acknowledgeRun(id) {
    if (pendingRun?.requestId !== id) return;
    pendingRun = null;
    try { if (JSON.parse(sessionStorage.getItem(pendingKey)||'null')?.requestId === id) sessionStorage.removeItem(pendingKey); } catch (_) { /* Storage is optional. */ }
  }

  function historySummary(recentDays) {
    if (!recentDays?.length) return '';
    const rows = recentDays.map(day => {
      const usePublic = publishedTotal(day);
      const values = usePublic ? day.settlement?.published || day.published : day.completed;
      const shortfall = usePublic ? day.settlement?.shortfall ?? day.shortfall : day.shortfall;
      return '<tr><th scope="row">' + escape(day.date) + '</th><td>' + escape(sum(day.goal)) + '</td><td>' +
        (usePublic ? 'App 已公开' : '已验素材') + '</td><td>' + escape(values?.douyin ?? '—') + '</td><td>' +
        escape(values?.youtube ?? '—') + '</td><td>' + escape(shortfall ?? '—') + '</td><td>' +
        escape(noticeLabels[day.notice] || day.notice || '无需通知') + '</td></tr>';
    }).join('');
    return '<details><summary>最近结算记录</summary><table class="daily-table"><thead><tr><th>日期</th><th>目标</th>' +
      '<th>数量口径</th><th>抖音</th><th>YouTube</th><th>缺额</th><th>邮件</th></tr></thead><tbody>' + rows + '</tbody></table></details>';
  }

  function platformTable(totals, caption) {
    const cards = kinds.map(([key,name])=>{
      const byTotal=publishedTotal(totals);
      const publicationTarget=byTotal || key==='youtube'&&totals.youtubePublicationTarget===true;
      const preferred=totals.goal?.[key],goal=byTotal ? totals.allocated?.[key] ?? preferred : preferred;
      const done=byTotal ? totals.published?.[key] : targetCounts(totals)?.[key];
      const pct=goal>0&&Number.isFinite(done)?Math.min(100,Math.max(0,Math.round(done/goal*100))):0;
      const stalled=totals.stalled?.[key]||0,processing=Number.isFinite(totals.inFlight?.[key])?Math.max(0,totals.inFlight[key]-stalled):'—';
      const goals=byTotal ? [['来源偏好',preferred??'—'],['当前名额',goal??'—']] : [[publicationTarget?'发布目标':'目标',goal??'—']];
      const metrics=[...goals,['处理中',processing],['已验素材',totals.completed?.[key]??'—'],['已发布',totals.published?.[key]??'—']];
      return '<div class="daily-platform"><div class="daily-platform-head"><strong><span class="daily-platform-dot '+key+'"></span>'+name+'</strong><span>'+escape(goal===0?'未安排':goal==null?'未启动':pct+'%')+'</span></div>'+
        '<div class="daily-progress" role="progressbar" aria-label="'+name+(publicationTarget?' 发布完成率':' 素材完成率')+'" aria-valuenow="'+pct+'" aria-valuemin="0" aria-valuemax="100"><span style="width:'+pct+'%"></span></div>'+
        '<div class="daily-metrics">'+metrics.map(([label,value])=>'<div><span>'+label+'</span><strong>'+escape(value)+'</strong></div>').join('')+'</div>'+
        (byTotal&&goal>preferred?'<small class="daily-catalog-count">含 '+escape(goal-preferred)+' 条跨平台补位名额</small>':'')+
        (key==='youtube'?'<small class="daily-catalog-count">候选来源 '+escape(totals.catalogSelected??'—')+' 条'+(stalled?' · 上传超时 '+stalled+' 条':'')+'</small>':'')+'</div>';
    }).join('');
    const legacyCount = totals.legacySubstitutionCount;
    const legacyNote = Number.isInteger(legacyCount) && legacyCount > 0 ?
      '<p>其中 ' + legacyCount + ' 条在规则更新前由其他平台补齐，已保留原记录。</p>' : '';
    return '<h4 class="daily-progress-title">'+escape(caption)+'</h4><div class="daily-platforms">'+cards+'</div>'+legacyNote;
  }

  function manualSummary(batch) {
    if (!batch || batch.state==='running') return '';
    const status = {running:sum(batch.inFlight) ? '处理中' : '等待分配 / 领取',
      completed:batch.youtubePublicationTarget?'目标达成':'素材目标达成',exhausted:batch.catalogSelected ? '可处理作品不足，批次已结束' : '候选不足，批次已结束'}[batch.state] || batch.state;
    return '<details data-daily="manual" class="daily-manual"><summary>'+(batch.runMode==='extra'?'历史额外批次':'历史独立批次')+' · '+escape(timeLabel(batch.startedAt))+' · '+escape(status)+' · '+(batch.youtubePublicationTarget?'目标进度 ':'已验 ')+sum(targetCounts(batch))+' / '+sum(batch.goal)+'</summary><p>实际启动 '+
      escape(timeLabel(batch.startedAt)) + (batch.endedAt?' · 结束 '+escape(timeLabel(batch.endedAt)):'')+'</p>'+ platformTable(batch, '独立批次进度') +
      (['running','exhausted'].includes(batch.state) && batch.reason ? '<p>' + escape(batch.reason) + '</p>' : '') + '</details>';
  }

  function itemProgress(item,online,automatic=false) {
    const good=(label,reason)=>({label,reason,tone:'good'}),warn=(label,reason)=>({label,reason,tone:'warn'}),neutral=(label,reason)=>({label,reason,tone:'neutral'});
    if(item.phase==='verified'){
      const score=Number.isFinite(item.qualityScore)?'（初始评分 '+item.qualityScore+' / 100）':'';
      if(item.publishedAtDelivery===false&&item.publicationIssue)return warn('已验素材 · 未发布',item.publicationIssue+score);
      return good('素材检查通过',item.publishedAtDelivery===true?'交付时已发布':item.publishedAtDelivery===false?'交付时未公开'+score:'旧回执未记录公开状态');
    }
    if(item.mediaState==='failed')return warn('素材检查失败','素材检查未通过，需查看对应视频任务。');
    if(item.checkStalled)return warn('云端检查超时','已保留云端素材，其他作品可以补足本批缺额。');
    if(item.phase==='checking')return neutral('已入库，检查中','等待素材校验及分类结果。');
    const delivery=item.platform==='youtube'?item.deliveryReceipt:null;
    if(item.downloadIssue==='reservation_timed_out')return warn('下载领取超时','一小时未收到新的下载进度，其他作品可以补位。');
    if(item.downloadIssue==='needs_reconcile')return warn('单条已隔离','上次提交需要核对，已允许其他作品补位。');
    if(item.phase==='reserved'&&delivery?.seenAt>=item.reservedAt){
      const progress={download_queued:'下载排队中',download_submitted:'已提交哆来咪',downloading:'正在下载'};
      if(progress[delivery.phase])return neutral(progress[delivery.phase],'Windows 最近回执 '+timeLabel(delivery.seenAt));
    }
    if(delivery?.code){
      const explanations={VOD_CLIENT_MISSING:'点播上传组件不可用',VOD_BROWSER_LAUNCH_FAILED:'上传进程启动失败',
        VOD_RECOVERY_RECHECK:'等待再次确认腾讯云没有旧文件',VOD_RECOVERY_PENDING:'正在查找可能迟到的点播回执',
        VOD_RECOVERY_CONFLICT:'点播文件回执不一致',VOD_RECOVERY_UNAVAILABLE:'腾讯云回执查询暂不可用',
        VOD_RECOVERY_INCOMPLETE:'点播回执查询不完整',LOCAL_MEDIA_UNAVAILABLE:'当前本机成片不可读取',
        WORKBENCH_UNAVAILABLE:'暂时无法连接工作台'};
      const explanation=explanations[delivery.code]||(delivery.code.startsWith('VOD_COMMIT_')?'点播最终确认失败':delivery.code.startsWith('VOD_')?'腾讯云上传步骤失败':'采集任务暂未完成');
      const reason=explanation+'（'+delivery.code+'）'+(delivery.attempts?' · 连续失败 '+delivery.attempts+' 次':'')+
        (delivery.retryAt?' · '+(delivery.retryAt>Date.now()?'下次重试 '+timeLabel(delivery.retryAt):'等待下一轮采集机重试'):'');
      return warn(delivery.phase==='committing'?'自动恢复上传回执':'等待自动重试',reason);
    }
    if(item.phase==='uploading')return item.uploadStalled?warn('上传超时，无入库回执','原任务保留，其他候选可以补位；不代表已上传。'):neutral('等待上传回执','已分配上传任务，尚未收到腾讯云入库回执。');
    if(item.phase==='reserved'){
      if(item.downloadReceiptOverdue)return warn('领取超时 · 无上传回执','Windows 已领取超过 60 分钟，尚未收到本地成片交付回执；需检查采集机下载状态。');
      return neutral('已领取',item.platform==='youtube'?'等待下载、校验或上传回执。':'抖音任务已领取，等待素材处理结果。');
    }
    if(item.taskState==='awaiting_rights')return automatic?neutral('仅目录收录','来源已登记；暂无适用的素材接入范围，不计入已验素材。'):warn('未进入下载队列','尚未匹配该作品的素材下载范围；仅登记了来源，不是内容待审核。');
    if(item.taskState==='binding_unavailable')return warn('频道配置待核对','该作品的频道绑定可能已变更或失效。');
    if(item.taskState==='awaiting_verification')return warn('来源待核对','尚未确认作品及频道身份。');
    if(item.taskState==='authorized')return neutral('待领取',online===false?'Windows 采集机尚未就绪。':'等待 Windows 领取任务。');
    if(item.taskState==='draft_created')return neutral('已登记素材','本批次尚无素材验收回执。');
    if(item.taskState==='failed')return warn('处理失败','请在采集任务中查看失败详情。');
    if(item.taskStage==='existing_content')return neutral('已有作品','已查重，本批次不重复上传。');
    if(item.phase==='released')return warn('未计入完成','本次名额已释放，等待其他候选。');
    return neutral('待核对实际进度','尚无可确认的下载或上传回执。');
  }

  function batchDetails(batch,response,independent=false) {
    if(!batch)return '';
    const name=independent?(batch.runMode==='extra'?'当前额外采集批次':'当前独立批次'):batch.state==='running'?'当前批次 · 今日计划':'今日批次';
    const head='<section class="daily-batch" data-daily-batch="'+(independent?'independent':'daily')+'"><h4>'+name+'</h4><div class="daily-batch-meta"><span>实际启动 <strong>'+escape(timeLabel(batch.startedAt))+'</strong></span><span>发起方式 <strong>'+escape(batch.trigger==='manual'?'立即执行':batch.startedAt?'定时计划':'尚未启动')+'</strong></span><span>批次 <strong>'+escape(batch.runId||batch.date||'—')+'</strong></span></div>';
    if(!batch.startedAt&&!batch.didRun&&!batch.catalogSelected&&!sum(batch.inFlight)&&!sum(batch.completed))return head+'<p>尚未启动。</p></section>';
    if(response.itemsStatus!=='available'||!Array.isArray(batch.items))return head+'<p>逐条任务回执暂不可用，请刷新状态。</p></section>';
    if(!batch.items.length)return head+'<p>尚无已登记作品。</p></section>';
    const rows=batch.items.map(item=>{
      const progress=itemProgress(item,response.windowsOnline,response.automaticCatalogDiscovery===true);
      const platform=kinds.find(([key])=>key===item.platform)?.[1]||'其他';
      return '<tr><td><strong>'+escape(item.title||item.source||'未返回标题')+'</strong><small>'+escape(item.source||'—')+'</small></td><td data-label="平台">'+escape(platform)+'</td><td data-label="当前阶段"><span class="daily-item-state '+progress.tone+'">'+escape(progress.label)+'</span></td><td data-label="阻塞或进度说明">'+escape(progress.reason)+'</td><td data-label="最近更新">'+escape(timeLabel(item.updatedAt))+'</td></tr>';
    }).join('');
    return head+'<div class="daily-item-scroll"><table class="daily-table daily-item-table"><thead><tr><th>作品 / 来源 ID</th><th>平台</th><th>当前阶段</th><th>阻塞或进度说明</th><th>最近更新</th></tr></thead><tbody>'+rows+'</tbody></table></div>'+(batch.itemsLimited?'<p>本次最多返回 200 条抖音任务回执。</p>':'')+'</section>';
  }

  function planSummary(response) {
    const {settings, day, windowsOnline} = response;
    const active = day || {};
    const goal = active.goal ? sum(active.goal) : settings.douyinCount + settings.youtubeCount;
    const publicationTarget=active.youtubePublicationTarget===true&&active.goal?.youtube>0;
    const byTotal=publishedTotal(active);
    const confirmed=byTotal?(publicCount(active.published)??'—'):publicationTarget&&!active.goal.douyin?(active.targetCompleted?.youtube??active.published?.youtube??0):
      active.didRun&&Number.isInteger(active.shortfall)?Math.max(0,goal-active.shortfall):sum(targetCounts(active));
    const nowPublished=byTotal?publicCount(active.published):active.targetCompleted?.youtube;
    const settledPublished=byTotal?publicCount(active.settlement?.published):active.settlement?.targetCompleted?.youtube;
    const latePublished=Number.isFinite(nowPublished)&&Number.isFinite(settledPublished)?Math.max(0,nowPublished-settledPublished):0;
    const progressLabel=byTotal?'今日 App 已公开':publicationTarget?(active.goal.douyin>0?'今日目标进度':'今日 YouTube 已发布'):'今日已验素材';
    const progressNote=byTotal?'抖音与 YouTube 合计':publicationTarget?(active.goal.douyin>0?'抖音验收 · YouTube 发布':'已验素材 '+(active.completed?.youtube||0)+' 条'):'不等于 App 已发布';
    let status = !settings.revision ? '待启用' : !settings.enabled ? '已暂停' :
      active.state === 'running' && goalReached(active) ? '今日目标已达成' : states[active.state] || '等待启动';
    if(settings.enabled&&active.state==='running'&&!goalReached(active)&&sum(active.inFlight)===sum(active.stalled)&&response.itemsStatus==='available'){
      const waiting=(active.items||[]).filter(i=>i.phase==='selected'&&i.taskState==='awaiting_rights');
      const ready=(active.items||[]).some(i=>i.phase==='selected'&&i.taskState==='authorized');
      if(waiting.length&&!ready)status=response.automaticCatalogDiscovery?'暂无可交付作品':'等待素材范围确认';
      else if(response.discoveryReport?.runId===active.date&&response.discoveryReport.state==='scanning')status='目录扫描中';
      else if(ready)status='等待采集机领取';
      else if(sum(active.stalled))status='上传超时，等待补位';
    }
    const directory=response.discoveryOwner;
    const receipt=response.discoveryReport;
    const last=receipt?.seenAt==null?NaN:new Date(receipt.seenAt).getTime();
    const recent=Number.isFinite(last)&&Date.now()-last<=5*60000&&Date.now()>=last;
    const directoryStatus=directory==='linux'?
      (!receipt?.seenAt?'尚无回执':!recent?'回执已过期':({idle:'空闲',scanning:'扫描中',selected:'已选入',exhausted:'本轮查完',failed:'检查失败'}[receipt.state]||'待核对')):
      directory==='windows'?'Windows 负责':'现网未返回 Linux 启用状态';
    const windowsStatus=windowsOnline===true?'采集机就绪':windowsOnline===false?'未就绪':'状态待核对';
    const windowsColor=windowsOnline===true?'good':windowsOnline===false?'warn':'neutral';
    const compatibility=Object.hasOwn(response,'windowsSupportsLinuxDiscovery')?
      '<small class="'+(response.windowsSupportsLinuxDiscovery===false?'warn':'neutral')+'">'+
      (response.windowsSupportsLinuxDiscovery===true?'版本已兼容 Linux 目录':response.windowsSupportsLinuxDiscovery===false?'采集软件需更新后切换 Linux':'等待兼容版本回执')+'</small>':'';
    const extra=response.manualRun?.state==='running'?'<div class="daily-extra-active">'+platformTable(response.manualRun,'额外批次进度（独立于每日计划）')+batchDetails(response.manualRun,response,true)+'</div>':'';
    return extra+'<div class="daily-overview"><div><span>今日计划状态</span><strong>'+escape(status)+'</strong><small>实际启动 '+escape(timeLabel(active.startedAt))+'</small><small>计划时间 '+escape(settings.startTime||'—')+'（北京时间）</small></div>'+
      '<div><span>'+progressLabel+'</span><strong>' + confirmed + ' / ' + escape(goal) + '</strong><small>'+escape(progressNote)+'</small></div>'+
      '<div><span>YouTube 来源发现</span><strong class="'+(directory==='linux'&&recent&&receipt?.state!=='failed'?'good':'neutral')+'">'+escape(directoryStatus)+'</strong>'+
      (receipt?.seenAt?'<small>最近回执 '+escape(beijing(receipt.seenAt))+'</small>':'<small>以云端实际配置为准</small>')+'</div>'+
      '<div><span>Windows 下载 / 上传</span><strong class="'+windowsColor+'">'+escape(windowsStatus)+'</strong>'+
      (response.latestHeartbeatAt ? '<small>最近联系 ' + escape(beijing(response.latestHeartbeatAt)) + '</small>' : '<small>尚无联系记录</small>') + compatibility + '</div></div>' +
      platformTable(active, (active.date || '今日') + ' · 北京时间 22:00 结算') +
      (settings.douyinEnabled===false?'<p class="daily-muted">抖音原有采集总开关已关闭。</p>':'')+
      (kinds.some(([key])=>active.published?.[key]==null)?'<p class="daily-muted">— 表示当前云端没有提供对应发布回执，不代表发布数为零；App 当前公开状态见视频管理。</p>':'')+
      (['running','settled'].includes(active.state) && !goalReached(active) && active.shortfall !== 0 && active.reason ? '<p>' + escape(response.automaticCatalogDiscovery?active.reason.replace('YouTube 已选入频道作品，等待核对素材使用范围','YouTube 已登记频道作品，自动查找可交付素材；仅目录记录不计入交付目标'):active.reason) + '</p>' : '') +
      (active.state === 'settled' ? '<p>当前缺额 ' + escape(active.shortfall ?? 0) + ' 条' +
        (active.settlement? ' · 22:00 结算时缺额 '+escape(active.settlement.shortfall??0)+' 条'+(latePublished?' · 结算后已补发 '+escape(latePublished)+' 条':''):'')+
        (active.notice ? ' · 邮件' + escape(noticeLabels[active.notice] || active.notice) : '') + '</p>' : '')+
      batchDetails(day,response);
  }

  function mount(root, request) {
    root.innerHTML = `<section class="daily-plan"><div class="daily-heading"><h3>采集进度</h3>
      <div class="daily-heading-actions"><small data-daily="updated"></small><button type="button" data-daily="refresh">刷新状态</button></div></div>
      <div class="daily-extra-controls"><strong>额外采集</strong><label>抖音（条）<input data-daily="extra-douyin" type="number" min="0" max="200" step="1" required disabled></label>
        <label>YouTube（条）<input data-daily="extra-youtube" type="number" min="0" max="200" step="1" required disabled></label>
        <button type="button" data-daily="run" class="daily-primary" disabled>立即执行</button><p class="daily-hint" data-daily="run-hint">额外批次使用独立名额，不占用每日计划。</p></div>
      <div data-daily="summary"><p>正在读取计划和采集状态…</p></div>
      <div class="daily-settings-title"><h3>每日计划设置</h3></div>
      <form class="daily-form"><fieldset disabled><div class="daily-fields">
        <label>抖音（条）<input name="douyinCount" type="number" min="0" max="200" step="1" required></label>
        <label>YouTube（条）<input name="youtubeCount" type="number" min="0" max="200" step="1" required></label>
        <label>开始时间（北京时间）<input name="startTime" type="time" min="00:00" max="21:59" required></label>
      </div>
      <p class="daily-hint" data-daily="count-hint"></p><div class="daily-actions">
        <button type="submit">保存计划</button><button type="button" data-daily="toggle">启用每日计划</button>
      </div></fieldset></form>
      <p data-daily="message" role="status">正在读取每日计划…</p><p data-daily="error" role="alert" hidden></p>
      <div data-daily="history"></div></section>`;
    const form = root.querySelector('form'), fields = form.elements;
    const part = key => root.querySelector('[data-daily="' + key + '"]');
    const fieldset = root.querySelector('fieldset');
    let current = null, busy = false, extraDraft = null;
    const connected = () => form.isConnected;
    const values = () => ({douyinCount:fields.douyinCount.valueAsNumber, youtubeCount:fields.youtubeCount.valueAsNumber,
      startTime:fields.startTime.value});
    const dirty = () => current && Object.entries(values()).some(([key, value]) => value !== current.settings[key]);
    const extraValues = () => ({douyinCount:part('extra-douyin').valueAsNumber,youtubeCount:part('extra-youtube').valueAsNumber});
    const showExtra = target => {
      part('extra-douyin').value=target.douyinCount;
      part('extra-youtube').value=target.youtubeCount;
    };

    function validateCounts() {
      const {douyinCount, youtubeCount} = values();
      const total = douyinCount + youtubeCount;
      const validCounts = [douyinCount, youtubeCount].every(n => Number.isInteger(n) && n >= 0 && n <= 200);
      const rangeError = validCounts && (total < 1 || total > 200) ? '两个平台合计应为 1 至 200 条。' : '';
      fields.youtubeCount.setCustomValidity(rangeError);
      const totalFirst=current?.dailyCompletionPolicy==='published_total' || publishedTotal(current?.day);
      const countHint=totalFirst ? '每日以 App 公开 ' + total + ' 条为目标。以上数量为来源偏好。Windows 离线或 YouTube 候选不足时，已启用的抖音采集可补缺。' :
        '每日共 ' + total + ' 条。填 0 可跳过该平台，缺额保留在原平台。';
      part('count-hint').textContent = rangeError || (validCounts ? countHint : '请为每个平台填写 0 至 200 的整数。');
      return validCounts && !rangeError;
    }

    function controls() {
      const changed = dirty();
      fieldset.disabled = busy || !current;
      part('refresh').disabled = busy;
      if (!current) return;
      const valid = validateCounts();
      const activeExtra=current.manualRun?.state==='running';
      const supported=current.independentRunSupported===true&&!!current.settings.revision;
      const target=extraValues(), targetValid=validTarget(target);
      part('run').disabled=busy||!supported||(!activeExtra&&!targetValid);
      part('run').textContent=activeExtra?'查看追加批次':'立即执行';
      for(const key of ['extra-douyin','extra-youtube'])part(key).disabled=busy||!supported||activeExtra;
      part('run-hint').textContent = current.independentRunSupported!==true?'后台尚未支持独立追加，请刷新后重试。':
        !current.settings.revision?'请先保存一份每日计划。':
        activeExtra?'当前额外批次正在执行，完成后可再追加。':
        !targetValid?'两平台额外数量合计须为 1 至 200 条。':
        '本次额外 '+(target.douyinCount+target.youtubeCount)+' 条，严格按平台条数执行，独立于 '+current.settings.startTime+' 的每日计划。';
      // A pause must remain available even when a form edit is unfinished.
      part('toggle').textContent = current.settings.enabled ? '暂停自动采集' :
        current.settings.revision ? '恢复自动采集' : '启用每日计划';
      part('toggle').hidden = !current.settings.revision;
      form.querySelector('[type=submit]').textContent = current.settings.revision ? '保存计划' : '启用并保存每日计划';
      part('toggle').disabled = !current.settings.enabled && (changed || !valid);
    }
    async function update(action, params = {}, message = '', fill = true, background = false) {
      if (busy || !connected()) return;
      busy = true; controls();
      part('error').hidden = true;
      if (action === 'RunDailyPlan') part('message').textContent = '正在提交执行请求…';
      try {
        const response = await request(action, {...params,includeItems:true});
        if (!connected()) return;
        if (!response?.settings || typeof response.settings.enabled !== 'boolean') throw Error('后台没有返回每日计划配置。');
        if (![response.settings.douyinCount,response.settings.youtubeCount].every(Number.isInteger))
          throw Error('后台尚未返回两个平台的条数，请刷新后重试。');
        if (action === 'RunDailyPlan') {
          const execution = response.execution;
          if (!execution?.runId || execution.kind!=='manual')throw Error('工作台没有确认独立额外批次，请刷新状态。');
          message = response.manualRun?.runId !== execution.runId ? '上次额外批次已受理，下表显示最近的独立批次。' :
            execution.reused ? '已找到同一额外批次，没有重复下单。' : '额外批次已启动，独立于每日计划。';
          acknowledgeRun(params.requestId);
        }
        if (!fill && action === 'GetDailyPlan' && current.settings.revision !== response.settings.revision) {
          message = '计划已在其他页面更改，已载入最新设置。请核对后再编辑。';
          fill = true;
        }
        const previouslyActive=current?.manualRun?.state==='running';
        if(!extraDraft){extraDraft={douyinCount:response.settings.douyinCount,youtubeCount:response.settings.youtubeCount};showExtra(extraDraft);}
        if(response.manualRun?.state==='running')showExtra({douyinCount:response.manualRun.goal?.douyin??0,youtubeCount:response.manualRun.goal?.youtube??0});
        else if(previouslyActive)showExtra(extraDraft);
        current = response;
        if (fill) {
          for (const key of ['douyinCount','youtubeCount','startTime']) fields[key].value = response.settings[key];
        }
        part('summary').innerHTML = planSummary(response);
        const previousManual=part('history').querySelector('[data-daily="manual"]');
        const previousOpen=previousManual?.open,historyOpen=part('history').querySelector('details:last-child:not([data-daily])')?.open;
        part('history').innerHTML=manualSummary(response.manualRun)+historySummary(response.recentDays);
        const manual=part('history').querySelector('[data-daily="manual"]');
        if(manual&&background&&previousOpen!=null)manual.open=previousOpen;
        const history=part('history').querySelector('details:last-child:not([data-daily])');
        if(history&&historyOpen)history.open=true;
        part('updated').textContent = '更新于 '+beijing(Date.now());
        if(!background||message)part('message').textContent = message || (!response.settings.revision ?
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
      if(current.manualRun?.state==='running'){
        root.querySelector('[data-daily-batch="independent"]')?.scrollIntoView?.({block:'start'});
        return;
      }
      const target=extraValues();if(!validTarget(target))return;
      const params=runRequest(target);
      extraDraft={douyinCount:params.douyinCount,youtubeCount:params.youtubeCount};
      showExtra(extraDraft);
      update('RunDailyPlan', params,'',false);
    });
    for(const key of ['extra-douyin','extra-youtube'])part(key).addEventListener('input',()=>{extraDraft=extraValues();controls();});
    const timer=setInterval(()=>{
      if(!connected()){clearInterval(timer);return;}
      if(document.hidden||!current||busy||dirty()||form.contains(document.activeElement))return;
      const parent=root.closest('.tab-panel');
      if(parent&&!parent.classList.contains('active'))return;
      if(root.closest('#app')?.style.display==='none')return;
      if(current.day?.state==='running'||current.manualRun?.state==='running')
        update('GetDailyPlan',{},'',true,true);
    },30000);
    return update('GetDailyPlan');
  }
  const youtubeHome='https://www.youtube.com';
  function parseChannel(value) {
    const input=String(value||'').trim();
    let id=/^UC[\w-]{22}$/.test(input)?input:'',handle='';
    if(!id){
      try{
        if(input.startsWith('@'))handle=input;
        else{
          if(/[\s\\]|(?:^|\/)(?:\.|%2e){1,2}(?=\/|[?#]|$)/i.test(input))return null;
          const address=/^(?:www\.|m\.)?youtube\.com\//i.test(input)?'https://'+input:input;
          const url=new URL(address);
          if(url.protocol!=='https:'||url.username||url.password||url.port||!['www.youtube.com','m.youtube.com','youtube.com'].includes(url.hostname))return null;
          const path=url.pathname.replace(/\/$/,'').replace(/\/(?:videos|shorts|featured|streams|playlists)$/,'');
          id=path.match(/^\/channel\/(UC[\w-]{22})$/)?.[1];
          if(!id)handle=decodeURIComponent(path.slice(1));
        }
        if(!id){handle=handle.normalize('NFC');if(!/^@[\p{L}\p{M}\p{N}_.·-]{1,100}$/u.test(handle))return null;}
      }catch{return null;}
    }
    return {url:id?youtubeHome+'/channel/'+id:new URL('/'+handle,youtubeHome).href,id:id||'',handle};
  }
  function sameLinks(before,after){
    const fields=list=>list.map(link=>JSON.stringify([link.platform,link.platform==='youtube'?(parseChannel(link.url)?.url||link.url||''):link.url||'',link.displayName||link.displayId||''])).sort();
    return JSON.stringify(fields(before))===JSON.stringify(fields(after));
  }
  window.huibeiYouTubeChannel={parse:parseChannel,sameLinks,pending:'待核对频道 · 自动解析后可设置采集类型'};
  function enrollmentMarkup({owner=false}={}){
    return '<div data-youtube-enrollment hidden style="margin:12px 0;padding:12px;border:1px solid #dce5dc;border-radius:8px">'+
      '<strong>采集视频类型</strong><div style="display:flex;gap:16px;flex-wrap:wrap;margin-top:8px">'+
      '<label style="display:inline-flex;flex-direction:row;align-items:center;gap:6px;font-weight:500"><input type="checkbox" name="yt_enroll_videos" checked style="width:18px;height:18px;min-height:0">普通视频</label>'+
      '<label style="display:inline-flex;flex-direction:row;align-items:center;gap:6px;font-weight:500"><input type="checkbox" name="yt_enroll_shorts" style="width:18px;height:18px;min-height:0">Shorts</label></div>'+
      '<div data-enrollment-state class="form-hint" style="margin-top:6px">仅目录收录 · 未登记公开使用范围</div>'+
      (owner?'<details style="margin-top:10px"><summary>已有公开使用记录（选填）</summary><label style="margin-top:8px">所选类型的使用依据<textarea name="yt_enroll_evidence" rows="2" maxlength="1000" placeholder="记录适用的书面或开放许可出处"></textarea></label><label style="display:flex;flex-direction:row;align-items:center;gap:6px;margin-top:8px"><input type="checkbox" name="yt_enroll_future" style="width:18px;height:18px;min-height:0">该记录明确覆盖后续作品</label></details>':'')+'</div>';
  }
  function bindEnrollment(root,input){
    const panel=root?.querySelector('[data-youtube-enrollment]');if(!panel||!input)return;
    const update=()=>{
      panel.hidden=!input.value.trim();
      const chosen=panel.querySelector('[name=yt_enroll_videos]').checked||panel.querySelector('[name=yt_enroll_shorts]').checked;
      const evidence=panel.querySelector('[name=yt_enroll_evidence]')?.value.trim();
      panel.querySelector('[data-enrollment-state]').textContent=!chosen?'未选择采集类型':evidence?'已填写公开使用记录 · '+(panel.querySelector('[name=yt_enroll_future]').checked?'历史及新增':'历史作品'):'仅目录收录 · 未登记公开使用范围';
    };input.addEventListener('input',update);panel.addEventListener('input',update);panel.addEventListener('change',update);update();
  }
  function readEnrollment(root){
    const panel=root?.querySelector('[data-youtube-enrollment]');if(!panel||panel.hidden)return undefined;
    const captureScopes={videos:panel.querySelector('[name=yt_enroll_videos]').checked,shorts:panel.querySelector('[name=yt_enroll_shorts]').checked};
    const evidence=panel.querySelector('[name=yt_enroll_evidence]')?.value.trim();
    return {captureScopes,...(evidence?{publicRecord:{evidence,includeFuture:panel.querySelector('[name=yt_enroll_future]').checked}}:{})};
  }
  window.huibeiYouTubeEnrollment={markup:enrollmentMarkup,bind:bindEnrollment,read:readEnrollment};
  const avatarRequests=new Map();
  async function readPublicAvatar(thumbnail){
    const u=new URL(thumbnail.url),limit=2*1024*1024;
    if(u.protocol!=='https:'||u.username||u.password||u.port||!['yt3.googleusercontent.com','yt3.ggpht.com'].includes(u.hostname))throw Error('头像来源无效');
    const response=await fetch(u.href,{credentials:'omit',referrerPolicy:'no-referrer',mode:'cors',redirect:'error',signal:AbortSignal.timeout(15000)});
    if(!response.ok||Number(response.headers.get('content-length'))>limit)throw Error('头像暂时无法获取');
    const blob=await response.blob();
    if(!['image/jpeg','image/png'].includes(blob.type)||!blob.size||blob.size>limit)throw Error('头像格式或大小无效');
    const bitmap=await createImageBitmap(blob);
    let compressed;
    try{
      if(bitmap.width!==thumbnail.width||bitmap.height!==thumbnail.height)throw Error('头像尺寸未匹配频道来源');
      const canvas=document.createElement('canvas'),size=Math.min(300,bitmap.width);
      canvas.width=canvas.height=size;
      const ctx=canvas.getContext('2d',{alpha:false});ctx.fillStyle='#fff';ctx.fillRect(0,0,size,size);ctx.drawImage(bitmap,0,0,size,size);
      for(const quality of [.8,.65,.45,.25]){
        compressed=await new Promise(resolve=>canvas.toBlob(resolve,'image/jpeg',quality));
        if(compressed&&compressed.size<=32*1024)break;
      }
      if(!compressed||compressed.size>32*1024)throw Error('头像压缩后仍超出上传限制');
    }finally{bitmap.close();}
    return new Promise((resolve,reject)=>{const reader=new FileReader();reader.onerror=reject;reader.onload=()=>resolve(String(reader.result).split(',')[1]);reader.readAsDataURL(compressed);});
  }
  function importYouTubeAvatar(request,coachId,{onProgress=()=>{},wait=ms=>new Promise(resolve=>setTimeout(resolve,ms)),load=readPublicAvatar,polls=24}={}){
    if(avatarRequests.has(coachId))return avatarRequests.get(coachId);
    const task=(async()=>{
      let result=await request('RequestYouTubeAvatar',{coachId});
      for(let attempt=0;result.state!=='completed'&&!result.thumbnail&&attempt<polls;attempt++){
        onProgress(result.state);await wait(4000);result=await request('GetYouTubeAvatarImport',{coachId});
      }
      if(result.state==='completed'||!result.thumbnail)return result;
      onProgress('fetching');
      let imageBase64;
      try{imageBase64=await load(result.thumbnail);}catch{return {...result,browserFailed:true};}
      return request('CompleteYouTubeAvatar',{coachId,channelId:result.channelId,sourceUrl:result.thumbnail.url,imageBase64});
    })().finally(()=>avatarRequests.delete(coachId));
    avatarRequests.set(coachId,task);return task;
  }
  window.huibeiYouTubeAvatar={import:importYouTubeAvatar,isBusy:id=>avatarRequests.has(id)};
  function mountChannels(root,coaches,request,actionMarkup) {
    const rows=[];
    const matches=(coach,platform)=>Array.isArray(coach.externalLinks)&&coach.externalLinks.find(l=>l.platform===platform&&l.url);
    for(const coach of coaches) {
      const douyin=matches(coach,'douyin'),youtube=matches(coach,'youtube');
      if(douyin||coach.douyinId||coach.douyinUrl)rows.push({coach,platform:'douyin',link:douyin?.url||coach.douyinUrl||''});
      if(youtube)rows.push({coach,platform:'youtube',link:youtube.url});
    }
    rows.sort((a,b)=>a.platform.localeCompare(b.platform)||String(a.coach.name||a.coach.id).localeCompare(String(b.coach.name||b.coach.id),'zh-CN'));
    root.innerHTML='<div class="daily-channel-filters"><select aria-label="频道平台" data-channels="platform"><option value="">全部平台</option><option value="douyin">抖音</option><option value="youtube">YouTube</option></select><input type="search" data-channels="query" placeholder="搜索教练 / 频道" aria-label="搜索频道"><button type="button" data-channels="refresh">刷新频道</button></div>'+
      '<div class="daily-channel-scroll"><table class="daily-table daily-channel-table"><thead><tr><th>作者</th><th>平台</th><th>跟踪配置</th><th>已发现来源</th><th>操作</th></tr></thead><tbody data-channels="rows"></tbody></table></div><div class="daily-channel-pagination"><button type="button" data-channels="prev">上一页</button><span data-channels="count"></span><button type="button" data-channels="next">下一页</button></div>';
    const part=key=>root.querySelector('[data-channels="'+key+'"]');
    const body=part('rows'),active=()=>body.isConnected;
    const cache=new Map(),pageSize=10;
    let page=1,generation=0,queryTimer;
    const lookupKey=row=>row.coach.id;
    function safeLink(row) {
      try{
        const u=new URL(row.link);
        const hosts=row.platform==='youtube'?['www.youtube.com','youtube.com','m.youtube.com']:['www.douyin.com','douyin.com','v.douyin.com'];
        if(['https:','http:'].includes(u.protocol)&&hosts.includes(u.hostname)&&!u.username&&!u.password&&!u.port)return u.href;
      }catch{}
      return '';
    }
    function renderRow(row) {
      const {coach,platform}=row,result=cache.get(lookupKey(row)),config=result?.config;
      let info,tag,task='—';
      const identity=platform==='youtube'?parseChannel(row.link):null;
      if(platform==='douyin') {
        tag=coach.autoFillEnabled===false?'neutral':coach.autoFillEnabled===true?'good':'neutral';
        info=(coach.autoFillEnabled===false?'已暂停':coach.autoFillEnabled===true?'已开启':'默认 / 待核对')+(row.link?' · 主页已登记':' · 未登记主页链接');
      } else if(identity&&!identity.id&&!config) {tag='neutral';info='待核对频道';}
      else if(result?.error) {tag='warn';info='读取失败';}
      else if(config) {
        const scope=config.discoveryScopes||config.scopes;
        const scopes=[scope?.videos?'普通视频':'',scope?.shorts?'Shorts':''].filter(Boolean);
        info=scopes.length?(config.automaticCatalogDiscovery?'自动目录 · ':'')+scopes.join(' + '):'未开启栏目';
        tag=scopes.length?'good':'neutral';
        task=Number.isInteger(result.total)?String(result.total):'—';
      } else {tag='neutral';info='正在读取';}
      const link=safeLink(row);
      return '<tr><td><strong>'+escape(coach.name||coach.id)+'</strong>'+(link?'<br><a href="'+escape(link)+'" target="_blank" rel="noopener noreferrer">原频道 ↗</a>':'')+'</td>'+
        '<td><span class="daily-platform-dot '+platform+'"></span>'+ (platform==='youtube'?'YouTube':'抖音')+'</td><td><span class="daily-channel-state '+tag+'">'+escape(info)+'</span>'+
        (platform==='youtube'&&config?'<small class="daily-muted daily-channel-sub">'+escape(['videos','shorts'].filter(k=>(config.discoveryScopes||config.scopes)?.[k]).map(k=>{
          const label=k==='videos'?'普通视频':'Shorts';
          return label+'：'+(config.scopes?.[k]&&config.appHistoryGrant?.[k]&&config.appHistoryGrant?.evidence?.trim()?'自动公开':config.scopes?.[k]&&(config.privateHistoryGrant?.[k]||config.authorizedNew?.[k])?'仅组织内预览':'仅目录收录');
        }).join(' · '))+'</small>':'')+'</td>'+
        '<td>'+escape(task)+'</td><td>'+(identity&&!identity.id&&!config?escape(window.huibeiYouTubeChannel.pending):actionMarkup(row))+'</td></tr>';
    }
    async function render(){
      const epoch=++generation,filter=part('platform').value,q=part('query').value.trim().toLowerCase();
      const list=rows.filter(row=>(!filter||row.platform===filter)&&(!q||[row.coach.id,row.coach.name,row.link].some(x=>String(x||'').toLowerCase().includes(q))));
      const pages=Math.max(1,Math.ceil(list.length/pageSize));
      page=Math.max(1,Math.min(pages,page));
      const visible=list.slice((page-1)*pageSize,page*pageSize);
      const draw=()=>{if(active()&&epoch===generation)body.innerHTML=visible.map(renderRow).join('')||'<tr><td colspan="5">未找到已登记频道</td></tr>';};
      part('count').textContent='第 '+page+' / '+pages+' 页 · '+list.length+' 个平台频道';
      part('prev').disabled=page<=1;part('next').disabled=page>=pages;
      draw();
      const pending=visible.filter(row=>row.platform==='youtube'&&!cache.has(lookupKey(row)));
      // Only look up the visible channels. No third-party requests; this is
      // a bounded read of saved CloudBase configurations and task totals.
      for(let i=0;i<pending.length;i+=3){
        if(!active()||epoch!==generation)return;
        await Promise.all(pending.slice(i,i+3).map(async row=>{
          let value;
          try{const res=await request('GetYouTubeChannelConfig',{coachId:row.coach.id,page:1,pageSize:1});
            if(!res?.config||res.config.coachId&&res.config.coachId!==row.coach.id)throw Error('频道配置不匹配');
            value={config:res.config,total:res.total};
          }catch{value={error:true};}
          if(active()&&epoch===generation)cache.set(lookupKey(row),value);
        }));
        draw();
      }
    }
    part('platform').addEventListener('change',()=>{page=1;render();});
    part('query').addEventListener('input',()=>{clearTimeout(queryTimer);page=1;queryTimer=setTimeout(render,250);});
    part('prev').addEventListener('click',()=>{page--;render();});
    part('next').addEventListener('click',()=>{page++;render();});
    part('refresh').addEventListener('click',()=>{cache.clear();render();});
    return render();
  }
  window.huibeiDailyAutomation = {mount,mountChannels};
})();
