/* Owner-only account management embedded in the existing administration page. */
(() => {
  'use strict';
  const esc = value => String(value ?? '').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
  const roles = {editor:'内容编辑 · 简洁界面',manager:'高级管理员 · 高级内容工具',collector:'采集机 · 频道头像与私有草稿'};
  const passwordLogin = account => !account?.loginMethods || account.loginMethods.includes('password');
  const productionOrigin = 'https://www.mygolfai.com.cn';
  const collectorOrg = 'mygolfswingapp-9g2izywqa8ac3f5b';
  const collectorName = 'huibei-win-collector';
  let ownerToken = '', ownerExpires = 0, accounts = [], offset = 0, total = 0, busy = false, sessionEpoch = 0, pendingSession = null;
  const publicURL = () => location.protocol === 'https:' || ['localhost','127.0.0.1','::1'].includes(location.hostname)
    ? new URL('content-workbench.html',location.href).href : 'https://www.mygolfai.com.cn/plaza/content-workbench.html';
  function requireSecureOwner() {
    if (location.protocol === 'https:' || ['localhost','127.0.0.1','::1'].includes(location.hostname)) return;
    location.replace('https://www.mygolfai.com.cn/plaza/index.html#content-staff');
    throw new Error('正在前往安全的人员管理入口，请用原后台密码登录');
  }
  const panel = () => document.getElementById('panel-content-staff');
  async function token() {
    requireSecureOwner();
    if (ownerToken && ownerExpires > Date.now()+60000) return ownerToken;
    if(pendingSession)return pendingSession;
    const epoch=sessionEpoch;
    pendingSession=(async()=>{
      const result = await api('contentWorkbenchOwnerSession');
      if(epoch!==sessionEpoch){await revoke(result.token);throw new Error('登录已退出，请重新登录负责人后台');}
      ownerToken = result.token; ownerExpires = new Date(result.expiresAt).getTime();
      return ownerToken;
    })();
    try{return await pendingSession;}finally{if(epoch===sessionEpoch)pendingSession=null;}
  }
  async function request(action, params = {}) {
    const auth = await token();
    const response = await fetch(API_URL,{method:'POST',headers:{'Content-Type':'application/json',Authorization:`Bearer ${auth}`},body:JSON.stringify({action:`contentWorkbench${action}`,...params})});
    const result = await response.json();
    if (!response.ok || !result.success) {
      if (String(result.code).startsWith('STAFF_SESSION')) {ownerToken='';ownerExpires=0;}
      throw new Error(result.error || '操作未完成，请重试');
    }
    return result;
  }
  const date = value => value ? new Date(value).toLocaleString('zh-CN') : '尚未登录';
  function render(message='') {
    const root=panel(); if(!root)return;
    root.innerHTML=`<div class="cs-intro"><div><h2>内容人员管理</h2><p>选择可信的朋友和教练，分配网页或 App 内容管理权限。</p></div><div class="cs-actions"><button class="btn" data-cs="open">打开我的完整工作台</button><button class="btn" data-cs="app-grant">授权 App 账号</button>${location.origin===productionOrigin?'<button class="btn" data-cs="pair-device">绑定 Windows 采集机</button>':''}<button class="btn btn-primary" data-cs="create">新增网页人员</button></div></div>
      <div class="cs-role-grid"><div><strong>内容编辑</strong><p>简洁界面，专注收录、审看、分类和发布。</p></div><div><strong>高级管理员</strong><p>增加分类维护、采集管理与内容操作记录。</p></div><div><strong>YouTube 采集机</strong><p>为已绑定的频道补充空头像，导入私有待审核视频。</p></div><div><strong>你 · 负责人</strong><p>查看完整内容，管理人员账号与全部设置。</p></div></div>
      <p class="cs-error" role="alert">${esc(message)}</p>
      <div class="cs-table-scroll"><table><thead><tr><th>姓名 / 登录方式</th><th>等级与界面</th><th>状态</th><th>最近登录</th><th>管理</th></tr></thead><tbody>${accounts.map(a=>`<tr><td><strong>${esc(a.displayName)}</strong><div class="cs-secondary">${passwordLogin(a)?`网页：${esc(a.username)}`:'仅 App 登录'}${a.appUserId?'<br>App 账号已绑定':''}</div></td><td>${esc(roles[a.role]||a.role)}${a.canApproveClassificationExamples?'<div class="cs-secondary">可确认 AI 分类样例</div>':''}</td><td>${a.status==='active'?'可登录':'已停用'}</td><td>${esc(date(a.lastLoginAt))}</td><td class="cs-row-actions"><button class="btn btn-sm" data-cs="edit" data-id="${esc(a.accountId)}">编辑</button>${passwordLogin(a)?`<button class="btn btn-sm" data-cs="reset" data-id="${esc(a.accountId)}">重置密码</button>`:`<button class="btn btn-sm" data-cs="enable-web" data-id="${esc(a.accountId)}">开通网页登录</button>`}${a.role==='collector'?'':a.appUserId?`<button class="btn btn-sm" data-cs="app-unbind" data-id="${esc(a.accountId)}">解除 App 绑定</button>`:`<button class="btn btn-sm" data-cs="app-bind" data-id="${esc(a.accountId)}">绑定 App</button>`}<button class="btn btn-sm ${a.status==='active'?'btn-danger':''}" data-cs="status" data-id="${esc(a.accountId)}">${a.status==='active'?'停用':'恢复'}</button></td></tr>`).join('')||'<tr><td colspan="5">还没有人员账号。可以授权现有 App 账号，或新增网页人员。</td></tr>'}</tbody></table></div>
      <div class="cs-pagination"><span>共 ${total} 人</span><button class="btn btn-sm" data-cs="previous" ${offset===0?'disabled':''}>上一页</button><button class="btn btn-sm" data-cs="next" ${offset+accounts.length>=total?'disabled':''}>下一页</button></div>
      <div class="cs-link"><span>提供给朋友的登录地址</span><a href="${esc(publicURL())}" target="_blank" rel="noopener">${esc(publicURL())}</a><button class="btn btn-sm" data-cs="copy-url">复制地址</button></div>
      <dialog id="cs-dialog" class="cs-dialog"></dialog>`;
  }
  async function load() {
    switchTab('content-staff');
    try { const result=await request('ListStaff',{offset,limit:50});accounts=result.accounts;total=result.total;render(); }
    catch(e){render(e.message);}
  }
  function closeDialog(){document.getElementById('cs-dialog')?.close();}
  async function readDeviceRequest(text) {
    if(location.origin!==productionOrigin)throw Error('请在正式负责人后台绑定。');
    if(!text || text.length>8192)throw Error('请提供本机生成的配对申请 JSON 文件。');
    let r;
    try { r=JSON.parse(text.replace(/^\uFEFF/,'')); } catch { throw Error('申请 JSON 格式有误。'); }
    if(r?.type!=='huibei.collector.request.v1' || r.orgId!==collectorOrg || r.username!==collectorName ||
        typeof r.requestId!=='string'|| !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(r.requestId) ||
        !Number.isSafeInteger(r.expiresAt) || r.expiresAt>Date.now()+3600000 || typeof r.publicKey!=='string')
      throw Error('申请与正式组织、采集账号或有效期不匹配。');
    const pem=r.publicKey.trim().match(/^-----BEGIN PUBLIC KEY-----\s+([A-Za-z0-9+/=\r\n]+)\s+-----END PUBLIC KEY-----$/);
    if(!pem)throw Error('申请缺少有效的公钥。');
    const spki=Uint8Array.from(atob(pem[1].replace(/\s/g,'')),c=>c.charCodeAt(0));
    const key=await crypto.subtle.importKey('spki',spki,{name:'RSA-OAEP',hash:'SHA-256'},false,['encrypt']);
    if(![2048,3072,4096].includes(key.algorithm.modulusLength))throw Error('申请公钥规格不受支持。');
    const hash=new Uint8Array(await crypto.subtle.digest('SHA-256',spki));
    const fingerprint=Array.from(hash,b=>b.toString(16).padStart(2,'0')).join('');
    return {requestId:r.requestId,expiresAt:r.expiresAt,key,fingerprint};
  }
  function pairingDialog() {
    if(location.origin!==productionOrigin)return;
    const dialog=document.getElementById('cs-dialog');
    const epoch=sessionEpoch;
    dialog.innerHTML=`<div class="cs-dialog-header"><h3>绑定 Windows 采集机</h3><button type="button" class="btn btn-sm" data-cs="close">关闭</button></div>
      <p>选择你正在绑定的电脑生成的申请，核对申请编号后再开通采集账号。</p>
      <label>配对申请文件<input type="file" accept=".json,application/json"></label>
      <details><summary>输入公开申请 JSON</summary><label>公开申请 JSON<textarea id="cs-device-input" rows="5" maxlength="8192"></textarea></label></details>
      <button type="button" class="btn" id="cs-device-read">核对申请</button>
      <div id="cs-device-review"></div><p id="cs-device-error" role="alert" class="cs-error"></p>`;
    const text=dialog.querySelector('#cs-device-input'),file=dialog.querySelector('input[type=file]');
    const check=dialog.querySelector('#cs-device-read'),review=dialog.querySelector('#cs-device-review'),error=dialog.querySelector('#cs-device-error');
    let sequence=0,submitting=false;
    const active=id=>id===sequence && epoch===sessionEpoch && review.isConnected && dialog.open;
    function present(receipt,confirmed) {
      const data=JSON.stringify(receipt);
      review.innerHTML=`<p>${confirmed?'专用采集账号已创建。请在生成申请的 Windows 电脑导入回执。':'请在原 Windows 电脑导入回执并验证登录，以确认这次开通的结果。'}</p>
        <a class="btn btn-primary" download="huibei-collector-${esc(receipt.requestId)}.json" href="data:application/json;charset=utf-8,${encodeURIComponent(data)}">下载加密回执</a>
        <details><summary>查看加密回执</summary><label>加密回执 JSON<textarea readonly rows="5">${esc(data)}</textarea></label></details>`;
    }
    function clear(){sequence++;review.replaceChildren();error.textContent='';}
    async function inspect(fromFile) {
      if(submitting)return;
      clear();const id=sequence;
      try{
        if(fromFile){
          if(!file.files[0]||file.files[0].size>8192)throw Error('请选择不超过 8 KB 的配对申请文件。');
          const value=await file.files[0].text();if(!active(id))return;text.value=value;
        }
        const r=await readDeviceRequest(text.value);if(!active(id))return;
        const receiptKey='huibei.device.receipt.'+r.requestId;
        const saved=JSON.parse(localStorage.getItem(receiptKey)||'null');
        if(saved && saved.fingerprint===r.fingerprint && saved.receipt?.requestId===r.requestId){present(saved.receipt,saved.confirmed===true);return;}
        if(r.expiresAt<=Date.now())throw Error('申请已过期，请在 Windows 上重新生成。');
        if(accounts.some(a=>a.username===collectorName))throw Error('采集账号已存在，请在原电脑使用已有回执或登录绑定。');
        review.innerHTML=`<p>请与 Windows 上的申请编号核对，确认这是你自己的设备。</p><p>申请编号 <code>${esc(r.requestId)}</code></p>
          <p>公钥指纹 <code>${esc(r.fingerprint)}</code></p><p>采集账号 ${collectorName}，可补充频道头像、导入私有草稿。</p>
          <button type="button" class="btn btn-primary" id="cs-device-create">确认绑定并生成回执</button>`;
        const create=review.querySelector('button');
        create.onclick=async()=>{
          if(submitting||!active(id))return;
          if(Date.now()>=r.expiresAt){error.textContent='申请已过期，请重新生成。';create.disabled=true;return;}
          submitting=true;create.disabled=check.disabled=file.disabled=text.disabled=true;
          let receipt=null,sent=false;
          try {
            await token();
            if(!active(id))return;
            const password=btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(24))));
            const payload={requestId:r.requestId,orgId:collectorOrg,username:collectorName,password};
            const bytes=await crypto.subtle.encrypt({name:'RSA-OAEP'},r.key,new TextEncoder().encode(JSON.stringify(payload)));
            if(!active(id))return;
            receipt={type:'huibei.collector.receipt.v1',requestId:r.requestId,orgId:collectorOrg,username:collectorName,encrypted:btoa(String.fromCharCode(...new Uint8Array(bytes)))};
            // Keep only the encrypted envelope before sending the non-repeatable creation request.
            localStorage.setItem(receiptKey,JSON.stringify({fingerprint:r.fingerprint,receipt,confirmed:false}));
            sent=true;
            await request('CreateStaff',{username:collectorName,displayName:'Windows YouTube 采集机',role:'collector',password,canApproveClassificationExamples:false});
            localStorage.setItem(receiptKey,JSON.stringify({fingerprint:r.fingerprint,receipt,confirmed:true}));
            if(active(id))present(receipt,true);
          } catch(e) {
            if(active(id)){error.textContent=e.message;if(sent)present(receipt,false);else create.disabled=false;}
          } finally {submitting=false;check.disabled=file.disabled=text.disabled=false;}
        };
      }catch(e){if(active(id))error.textContent=e.message;}
    }
    text.oninput=clear;file.onchange=()=>inspect(true);check.onclick=()=>inspect(false);
    dialog.showModal();
  }
  function editDialog(account,reset=false) {
    const dialog=document.getElementById('cs-dialog'),creating=!account;
    dialog.innerHTML=`<form id="cs-form"><div class="cs-dialog-header"><h3>${reset?'重置密码':creating?'新增人员':'编辑人员'}</h3><button type="button" class="btn btn-sm" data-cs="close" aria-label="关闭">关闭</button></div>
      ${!reset?`<label>姓名<input name="displayName" value="${esc(account?.displayName)}" maxlength="60" required placeholder="例如：张教练"></label><label>用户名<input name="username" value="${esc(account?.username)}" ${creating?'required pattern="[a-zA-Z0-9][a-zA-Z0-9_.-]{2,39}"':'disabled'} autocomplete="off" placeholder="例如：coach.zhang"><small>3–40 位字母、数字、点、下划线或连字符，创建后固定。</small></label><label>账号角色<select name="role">${Object.entries(roles).filter(([role])=>creating || (account.role==='collector' ? role==='collector' : role!=='collector')).map(([role,label])=>`<option value="${role}" ${role===(account?.role||'editor')?'selected':''}>${esc(label)}</option>`).join('')}</select></label>`:`<p>为 ${esc(account.displayName)} 设置新密码，旧登录会立即失效。</p>`}
      ${!reset?`<label class="cs-check"><input type="checkbox" name="canApproveClassificationExamples" ${account?.canApproveClassificationExamples?'checked':''}>可以确认 AI 分类样例</label><small>与发布权限分开；只有指定人员确认的样例才会供后续 AI 分类参考。</small>`:''}
      ${creating||reset?'<label>初始密码<input type="password" name="password" minlength="10" maxlength="128" required autocomplete="new-password" placeholder="至少 10 位字符"></label><div class="cs-actions"><button type="button" class="btn btn-sm" data-cs="generate">生成密码</button><button type="button" class="btn btn-sm" data-cs="show-password">显示密码</button></div><p class="cs-secondary">请把用户名、密码和登录地址私下交给本人。保存后可重置密码。</p>':''}
      <p id="cs-form-error" class="cs-error" role="alert"></p><button type="submit" class="btn btn-primary">${reset?'重置密码':creating?'创建账号':'保存'}</button></form>`;
    dialog.showModal();
    const roleSelect=dialog.querySelector('[name=role]'), approval=dialog.querySelector('[name=canApproveClassificationExamples]');
    if(roleSelect && approval){
      const updatePermission=()=>{approval.disabled=roleSelect.value==='collector';if(approval.disabled)approval.checked=false;};
      roleSelect.addEventListener('change',updatePermission);updatePermission();
    }
    dialog.querySelector('form').onsubmit=async e=>{
      e.preventDefault();if(busy)return;busy=true;
      const data=new FormData(e.target),button=e.target.querySelector('[type=submit]');button.disabled=true;
      try {
        if(reset)await request('ResetStaffPassword',{accountId:account.accountId,newPassword:data.get('password')});
        else if(creating)await request('CreateStaff',{username:data.get('username'),displayName:data.get('displayName'),role:data.get('role'),password:data.get('password'),canApproveClassificationExamples:data.has('canApproveClassificationExamples')});
        else await request('UpdateStaff',{accountId:account.accountId,displayName:data.get('displayName'),role:data.get('role'),canApproveClassificationExamples:data.has('canApproveClassificationExamples'),expectedRevision:account.revision});
        closeDialog();await load();toast(reset?'密码已重置':creating?'账号已创建':'人员信息已更新');
      } catch(err){document.getElementById('cs-form-error').textContent=err.message;button.disabled=false;}
      finally{busy=false;}
    };
  }
  function appDialog(account) {
    const dialog=document.getElementById('cs-dialog');let selected=null,searchEpoch=0;
    dialog.innerHTML=`<div class="cs-dialog-header"><h3>${account?'绑定 App 账号':'授权 App 账号'}</h3><button type="button" class="btn btn-sm" data-cs="close">关闭</button></div><p>选择本人正常登录的 App 账号。授权后，无需另外输入后台密码。</p><form id="cs-app-search"><label>查找账号<input name="query" required minlength="2" maxlength="100" placeholder="输入账号编号、昵称或手机号"></label><button class="btn" type="submit">查找</button></form><div id="cs-app-results" class="cs-app-results" aria-live="polite"></div><form id="cs-app-grant">${!account?`<label>管理等级<select name="role"><option value="editor">内容编辑 · 简洁界面</option><option value="manager">高级管理员</option></select></label><label class="cs-check"><input name="canApproveClassificationExamples" type="checkbox">可以确认 AI 分类样例</label>`:`<p>管理等级沿用 ${esc(account.displayName)} 的现有设置。</p>`}<p id="cs-app-error" class="cs-error" role="alert"></p><button class="btn btn-primary" type="submit" disabled id="cs-app-submit">${account?'确认绑定':'确认授权'}</button></form>`;
    const results=dialog.querySelector('#cs-app-results'),error=dialog.querySelector('#cs-app-error');
    dialog.querySelector('#cs-app-search').onsubmit=async event=>{
      event.preventDefault();const epoch=++searchEpoch;selected=null;dialog.querySelector('#cs-app-submit').disabled=true;error.textContent='';results.textContent='正在查找…';
      try{const response=await request('SearchAppUsers',{query:new FormData(event.target).get('query'),limit:20});if(epoch!==searchEpoch||!dialog.open)return;
        const users=Array.isArray(response.users)?response.users:[];
        results.innerHTML=users.length?users.map((user,index)=>`<label class="cs-user-choice"><input name="app-user" type="radio" value="${index}"><span><strong>${esc(user.displayName||'未命名账号')}</strong><small>${esc(user.phoneMasked||'')} · ${esc(user.userId)}</small></span></label>`).join(''):'未找到符合条件的账号，请换一个关键词。';
        results.querySelectorAll('input').forEach(input=>input.onchange=()=>{selected=users[Number(input.value)];dialog.querySelector('#cs-app-submit').disabled=!selected;});
      }catch(e){if(epoch===searchEpoch){results.textContent='';error.textContent=e.message;}}
    };
    dialog.querySelector('#cs-app-grant').onsubmit=async event=>{
      event.preventDefault();if(busy||!selected)return;busy=true;const submit=dialog.querySelector('#cs-app-submit');submit.disabled=true;
      try{const values=new FormData(event.target);await request(account?'BindAppAccount':'GrantAppAccess',account?{accountId:account.accountId,appUserId:selected.userId,expectedRevision:account.revision}:{appUserId:selected.userId,displayName:selected.displayName,role:values.get('role'),canApproveClassificationExamples:values.has('canApproveClassificationExamples')});closeDialog();await load();toast(account?'App 账号已绑定':'App 管理权限已开通');}
      catch(e){error.textContent=e.message;submit.disabled=false;}finally{busy=false;}
    };
    dialog.showModal();
  }
  function enableWebDialog(account) {
    const dialog=document.getElementById('cs-dialog');
    dialog.innerHTML=`<form id="cs-form"><div class="cs-dialog-header"><h3>开通网页登录</h3><button class="btn btn-sm" type="button" data-cs="close">关闭</button></div><p>为 ${esc(account.displayName)} 设置网页登录信息，App 权限与网页权限保持一致。</p><label>用户名<input name="username" required pattern="[a-zA-Z0-9][a-zA-Z0-9_.-]{2,39}" maxlength="40" autocomplete="off"></label><label>初始密码<input name="password" type="password" minlength="10" maxlength="128" autocomplete="new-password" required></label><div class="cs-actions"><button type="button" class="btn btn-sm" data-cs="generate">生成密码</button><button type="button" class="btn btn-sm" data-cs="show-password">显示密码</button></div><p class="cs-error" id="cs-form-error" role="alert"></p><button type="submit" class="btn btn-primary">确认开通</button></form>`;
    dialog.querySelector('form').onsubmit=async event=>{event.preventDefault();if(busy)return;busy=true;const submit=event.target.querySelector('[type=submit]');submit.disabled=true;try{const data=new FormData(event.target);await request('EnableStaffPasswordLogin',{accountId:account.accountId,username:data.get('username'),newPassword:data.get('password'),expectedRevision:account.revision});closeDialog();await load();toast('网页登录已开通');}catch(e){dialog.querySelector('#cs-form-error').textContent=e.message;submit.disabled=false;}finally{busy=false;}};
    dialog.showModal();
  }
  async function openWorkbench(videoId, youtubeCoachId) {
    try { requireSecureOwner(); } catch(e) { toast(e.message); return; }
    const tab=window.open('about:blank','_blank');
    try {
      const auth=await token();
      if(!tab)throw new Error('请允许打开工作台窗口后重试');
      tab.sessionStorage.clear();tab.sessionStorage.setItem('content_workbench_token',auth);tab.opener=null;
      const url=new URL('content-workbench.html',location.href);
      if (youtubeCoachId) url.hash='authors?youtube='+encodeURIComponent(youtubeCoachId);
      else if (videoId) url.hash='library?preview='+encodeURIComponent(videoId);
      tab.location.href=url.href;
    }
    catch(e){tab?.close();toast(e.message,'error');}
  }
  document.addEventListener('click',async e=>{
    const button=e.target.closest('[data-cs]');if(!button)return;
    const action=button.dataset.cs,account=accounts.find(a=>a.accountId===button.dataset.id);
    if(action==='pair-device')return pairingDialog();
    if(action==='create')return editDialog(null);
    if(action==='edit')return editDialog(account);
    if(action==='reset')return editDialog(account,true);
    if(action==='close')return closeDialog();
    if(action==='open')return openWorkbench();
    if(action==='preview-draft' && button.dataset.id)return openWorkbench(button.dataset.id);
    if(action==='youtube-channel' && button.dataset.id)return openWorkbench(null,button.dataset.id);
    if(action==='app-grant')return appDialog(null);
    if(action==='app-bind' && account && account.role!=='collector')return appDialog(account);
    if(action==='enable-web')return enableWebDialog(account);
    if(action==='generate'){const chars='ABCDEFGHJKLMNPQRSTUVWXYZabcdefghjkmnpqrstuvwxyz23456789!@';const bytes=crypto.getRandomValues(new Uint8Array(16));const field=document.querySelector('#cs-form [name=password]');field.value=[...bytes].map(b=>chars[b%chars.length]).join('');field.type='text';return;}
    if(action==='show-password'){const field=document.querySelector('#cs-form [name=password]');field.type=field.type==='password'?'text':'password';return;}
    try {
      if(action==='copy-url'){await navigator.clipboard.writeText(publicURL());toast('登录地址已复制');}
      if(action==='app-unbind'){if(!confirm(`解除 ${account.displayName} 的 App 绑定？当前 App 管理会话会立即失效。`))return;button.disabled=true;await request('UnbindAppAccount',{accountId:account.accountId,expectedRevision:account.revision});await load();}
      if(action==='status'){if(!confirm(`${account.status==='active'?'停用':'恢复'} ${account.displayName} 的账号？${account.status==='active'?'停用后当前登录会立即失效。':''}`))return;button.disabled=true;await request('SetStaffStatus',{accountId:account.accountId,status:account.status==='active'?'disabled':'active'});await load();}
      if(action==='previous'){offset=Math.max(0,offset-50);await load();}
      if(action==='next'){offset+=50;await load();}
    } catch(err){toast(err.message,'error');button.disabled=false;}
  });
  async function revoke(previous) {
    if(previous)try{await fetch(API_URL,{method:'POST',headers:{'Content-Type':'application/json',Authorization:`Bearer ${previous}`},body:JSON.stringify({action:'contentWorkbenchLogout'})});}catch(_){/* The UI is cleared even if the network is unavailable. */}
  }
  async function logout() {
    const previous=ownerToken;sessionEpoch++;ownerToken='';ownerExpires=0;pendingSession=null;
    await revoke(previous);
    accounts=[];panel()?.replaceChildren();
  }
  window.contentStaffAdmin={load,openWorkbench,logout,request};
})();
