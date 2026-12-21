/* Shared classification review UI. Credentials remain in the workbench request layer. */
(() => {
  'use strict';
  const esc = value => String(value ?? '').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
  const labels={pending:'待确认',approved:'已确认',revoked:'已撤回',invalidated:'已失效',disputed:'待核对',evaluation:'独立评测'};
  const count=value=>value!=null&&Number.isFinite(Number(value))?String(Number(value)):'—';
  const rate=value=>value!=null&&Number.isFinite(Number(value))?`${(Number(value)*100).toFixed(1)}%`:'—';
  const date=value=>value?new Date(value).toLocaleString('zh-CN'):'尚无记录';
  const rows=result=>Array.isArray(result.feedback)?result.feedback:[];
  window.createContentClassificationUI = options => {
    const {api,canApprove,advanced,categoryName,isCurrent,toast,confirm}=options;
    let status='pending',page=1,renderEpoch=0,evaluationRequestID='';
    const requests=new Map();
    const requestID=key=>{if(!requests.has(key))requests.set(key,globalThis.crypto?.randomUUID?.()||`${Date.now()}-${Math.random().toString(36).slice(2)}`);return requests.get(key);};
    const category=id=>categoryName(id)||'未分类';
    function feedbackHTML(entry) {
      const id=entry.feedbackId||entry.id, approved=entry.status==='approved';
      return `<article class="card padded learning-entry"><div class="section-heading"><h3>${esc(entry.title||'分类确认记录')}</h3><span class="badge ${approved?'green':'amber'}">${esc(labels[entry.status]||'状态待确认')}${approved&&entry.usage==='evaluation'?' · 独立评测':''}</span></div><p>${esc(category(entry.previousCategoryId))} → <strong>${esc(category(entry.categoryId))}</strong></p>${entry.contentSummary?`<p class="notice">${esc(entry.contentSummary)}</p>`:''}<p class="small muted">${esc(entry.actor?.displayName||'内容人员')} · ${esc(date(entry.createdAt))}</p><div class="button-row" style="margin-top:14px"><button type="button" data-action="open-video" data-id="${esc(entry.videoId)}">审看视频</button>${canApprove()&&entry.status==='pending'?`<button type="button" class="primary" data-learning="approve" data-id="${esc(id)}" data-usage="learning">确认供分类参考</button><button type="button" data-learning="approve" data-id="${esc(id)}" data-usage="evaluation">留作独立评测</button>`:''}${canApprove()&&approved?`<button type="button" class="danger" data-learning="revoke" data-id="${esc(id)}">撤回样例</button>`:''}</div>${entry.status==='invalidated'?'<p class="hint">分类、摘要、素材或分类体系已变化，请重新审看并提交当前结论。</p>':''}</article>`;
    }
    function reportHTML(evaluation) {
      const report=evaluation.report;if(!report)return `<p class="muted">${esc({queued:'等待评测',processing:'正在评测',completed:'评测完成',failed:'评测失败'}[evaluation.status]||'等待处理')}${evaluation.error?`：${esc(evaluation.error?.message || evaluation.error)}`:''}</p>`;
      return `<p>独立评测 ${count(report.sampleCount)} 条内容。评测样例不参与分类参考。</p><div class="table-scroll"><table><thead><tr><th>方法</th><th>一级准确率</th><th>二级准确率</th><th>待分类率</th></tr></thead><tbody>${[['baseline','不带样例'],['enhanced','参考已确认样例']].map(([key,label])=>`<tr><td>${label}</td><td>${rate(report[key]?.parentAccuracy)}</td><td>${rate(report[key]?.categoryAccuracy)}</td><td>${rate(report[key]?.pendingRate)}</td></tr>`).join('')}</tbody></table></div>${Array.isArray(report.byParent)&&report.byParent.length?`<details><summary>查看各一级分类表现</summary><div class="table-scroll"><table><thead><tr><th>分类</th><th>样例数</th><th>不带样例二级准确率</th><th>带样例二级准确率</th></tr></thead><tbody>${report.byParent.map(item=>`<tr><td>${esc(category(item.parentCategoryId||item.parentId))}</td><td>${count(item.sampleCount)}</td><td>${rate(item.baseline?.categoryAccuracy)}</td><td>${rate(item.enhanced?.categoryAccuracy)}</td></tr>`).join('')}</tbody></table></div></details>`:''}`;
    }
    async function renderPage(root,version) {
      const epoch=++renderEpoch;
      const [listing,summary]=await Promise.all([api('ListClassificationFeedback',{status:status==='all'?'':status,page,pageSize:15}),api('GetClassificationMetrics')]);
      if(!isCurrent(version)||epoch!==renderEpoch)return;
      const metrics=summary.metrics||{}, feedback=rows(listing),evaluations=Array.isArray(summary.evaluations)?summary.evaluations:[];
      root.innerHTML=`<section id="classification-panel"><div class="page-head"><div><span class="eyebrow">挥呗 · 内容工作台</span><h1>AI 分类优化</h1><p class="muted">把看过、确认过的分类经验，变成后续 AI 的参考。</p></div><button type="button" data-learning="refresh">刷新</button></div><div class="summary-grid">${[['feedbackTotal','人工分类反馈'],['pending','等待确认'],['approved','已确认样例'],['evaluation','独立评测样例']].map(([key,label])=>`<div class="card summary-card"><span>${label}</span><strong>${count(metrics[key])}</strong></div>`).join('')}</div><p class="notice">正式样例只由指定人员确认。确认后立即供新分类参考；不会覆盖已人工确认的分类。独立评测样例用于比较效果，不进入参考样例库。</p><div class="tabs">${[['pending','待确认'],['approved','已确认'],['evaluation','独立评测'],['invalidated','已失效'],['revoked','已撤回'],['all','全部']].map(([key,label])=>`<button type="button" data-learning="filter" data-status="${key}" class="${status===key?'selected':''}">${label}</button>`).join('')}</div><div class="form-stack">${feedback.length?feedback.map(feedbackHTML).join(''):'<div class="empty"><h3>还没有这类分类反馈</h3><p>审看视频，修改分类或确认原分类正确后，就会留下反馈。</p></div>'}</div><div class="pagination"><button type="button" data-learning="page" data-page="${page-1}" ${page<=1?'disabled':''}>上一页</button><span>第 ${page} 页 · 共 ${count(listing.total)} 条</span><button type="button" data-learning="page" data-page="${page+1}" ${page*15>=Number(listing.total||0)?'disabled':''}>下一页</button></div><section class="card padded" style="margin-top:24px"><div class="section-heading"><h2>分类效果对比</h2>${canApprove()?'<button type="button" data-learning="evaluate">运行一次对比评测</button>':''}</div><p class="hint">使用同一组独立样例、同样的输入，对比带样例与不带样例的分类结果。样本不足或尚未执行时不展示估算成绩。</p><div id="learning-evaluations">${evaluations.length?evaluations.map(item=>`<article class="learning-evaluation"><h3>${esc(date(item.createdAt))}</h3><div data-evaluation-report="${esc(item.evaluationId||item.id)}">${reportHTML(item)}</div><button type="button" data-learning="evaluation" data-id="${esc(item.evaluationId||item.id)}">读取评测结果</button></article>`).join(''):'<p class="muted">尚未运行评测。先确认一些样例，并将其中一部分留作独立评测。</p>'}</div></section><p id="learning-error" class="inline-error" role="alert" hidden></p></section>`;
      const panel=root.querySelector('#classification-panel');
      panel.addEventListener('click',async event=>{
        const button=event.target.closest('[data-learning]');if(!button||button.disabled)return;
        const action=button.dataset.learning,error=panel.querySelector('#learning-error');error.hidden=true;
        if(action==='filter'){status=button.dataset.status;page=1;return renderPage(root,version).catch(e=>showError(e));}
        if(action==='page'){page=Math.max(1,Number(button.dataset.page)||1);return renderPage(root,version).catch(e=>showError(e));}
        if(action==='refresh')return renderPage(root,version).catch(e=>showError(e));
        button.disabled=true;
        try{
          if(action==='evaluation'){
            const result=await api('GetClassificationEvaluation',{evaluationId:button.dataset.id});if(!isCurrent(version))return;
            const target=[...panel.querySelectorAll('[data-evaluation-report]')].find(node=>node.dataset.evaluationReport===button.dataset.id);if(target)target.innerHTML=reportHTML(result.evaluation||{});
          }else if(action==='evaluate'){
            if(!await confirm('安排一次分类评测？','评测会调用现有分类服务，只生成对比报告，不修改视频。','开始评测'))return;
            evaluationRequestID=evaluationRequestID||requestID('evaluation:'+Date.now());
            await api('CreateClassificationEvaluation',{clientMutationId:evaluationRequestID});evaluationRequestID='';toast('评测任务已安排');await renderPage(root,version);
          }else{
            const entry=feedback.find(item=>(item.feedbackId||item.id)===button.dataset.id);if(!entry)return;
            if(!await confirm(action==='revoke'?'撤回这个样例？':'确认这条人工分类？',action==='revoke'?'撤回后，新的 AI 分类不再参考它。':button.dataset.usage==='evaluation'?'它将留作独立评测，不加入分类参考。':'新的 AI 分类会参考这条样例，请确认实际内容与分类一致。','确认'))return;
            await api(action==='revoke'?'RevokeClassificationExample':'ApproveClassificationExample',{feedbackId:entry.feedbackId||entry.id,expectedRevision:entry.revision,usage:button.dataset.usage||'learning'});toast(action==='revoke'?'样例已撤回':'分类样例已确认');await renderPage(root,version);
          }
        }catch(e){showError(e);}finally{if(button.isConnected)button.disabled=false;}
        function showError(e){if(isCurrent(version)){error.textContent=e.message||'操作未完成，请重试。';error.hidden=false;}}
      });
    }
    function renderDetail(response,container) {
      const video=response.video;if(!video)return;
      const summary=container.querySelector('[name=description]')?.closest('label');
      if(summary&&!container.querySelector('[name=contentSummary]'))summary.insertAdjacentHTML('afterend',`<label>内容要点（标题不清楚时再补）<textarea name="contentSummary" rows="2" maxlength="2000" placeholder="例如：用靠墙练习纠正下杆时髋部提前向球移动">${esc(video.contentSummary)}</textarea><small class="field-hint">描述视频实际讲什么。第一版只优化一级、二级分类。</small></label>`);
      if(video.legacyCandidate)return;
      const section=document.createElement('section');section.className='form-section';section.innerHTML='<h3>分类学习样例</h3><p class="hint">分类正确也值得确认。先保存整理结果，再提交当前分类。</p><button type="button" data-learning-confirm>确认当前分类并提交样例</button><div class="learning-detail-feedback"></div><p class="inline-error" role="alert" hidden></p>';container.appendChild(section);
      const feedback=response.latestClassificationFeedback||(response.classificationFeedback||[])[0];
      const target=section.querySelector('.learning-detail-feedback');if(feedback)target.innerHTML=feedbackHTML(feedback);
      section.addEventListener('click',async event=>{
        const button=event.target.closest('[data-learning-confirm],[data-learning]');if(!button||button.disabled)return;
        event.preventDefault();event.stopPropagation();
        if(!options.detailReady()){toast('请先保存当前修改，再确认分类样例。',true);return;}
        if(button.dataset.learning&&!canApprove())return;
        button.disabled=true;const error=section.querySelector('.inline-error');error.hidden=true;
        try{
          if(button.hasAttribute('data-learning-confirm')){
            await api('ConfirmClassification',{videoId:video.videoId,expectedRevision:video.revision,clientMutationId:requestID(`confirm:${video.videoId}:${video.revision}`)});toast('分类结论已提交，等待指定人员确认');
          }else{
            if(!feedback)return;
            const revoke=button.dataset.learning==='revoke';
            if(!await confirm(revoke?'撤回这个样例？':'确认这条人工分类？',revoke?'新的分类将不再参考它。':button.dataset.usage==='evaluation'?'保留为独立评测样例。':'确认后供后续 AI 分类参考。','确认'))return;
            await api(revoke?'RevokeClassificationExample':'ApproveClassificationExample',{feedbackId:feedback.feedbackId||feedback.id,expectedRevision:feedback.revision,usage:button.dataset.usage||'learning'});toast(revoke?'样例已撤回':'样例已确认');
          }
          if(container.isConnected)await options.reloadVideo(video.videoId);
        }catch(e){if(section.isConnected){error.textContent=e.message||'操作未完成，请重试。';error.hidden=false;}}finally{if(button.isConnected)button.disabled=false;}
      });
    }
    return {renderPage,renderDetail};
  };
})();
