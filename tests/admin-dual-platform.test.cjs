'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const source=name=>fs.readFileSync(path.join(__dirname,'../admin-server',name),'utf8');
let JSDOM;
try{({JSDOM}=require(process.env.HUIBEI_JSDOM_PATH||'jsdom'));}
catch(e){if(e.code!=='MODULE_NOT_FOUND')throw e;}
const domTest=(name,fn)=>test(name,{skip:!JSDOM&&'jsdom required for DOM regression tests'},fn);
const day=Date.now(),coaches=[
  {id:'larry',name:'Larry',autoFillEnabled:true,douyinId:'fixture',externalLinks:[{platform:'douyin',url:'https://www.douyin.com/user/fixture'}]},
  {id:'louis',name:'Louis',externalLinks:[{platform:'youtube',url:'https://www.youtube.com/channel/UCaaaaaaaaaaaaaaaaaaaaaa'}]}
];
const videos=[
  {videoId:'v1',title:'Grip',sourcePlatform:'douyin',isAuthorized:true,status:'published',addedAt:day,coachId:'larry'},
  {videoId:'v2',title:'Driver',sourcePlatform:'youtube',isAuthorized:true,status:'published',addedAt:day,coachId:'louis',mediaIntegrityStatus:'verified'},
  {videoId:'v3',title:'Wedge',sourcePlatform:'youtube',isAuthorized:false,status:'unpublished',addedAt:day,coachId:'louis',mediaIntegrityStatus:'pending',youtubeImport:{privateReviewOnly:true,kind:'shorts'}},
  {videoId:'v4',title:'Old film',sourcePlatform:'douyin',isAuthorized:false,status:'offline',addedAt:day-9*86400000,coachId:'larry'},
  {videoId:'v5',title:'Unknown source',isAuthorized:false,status:'unpublished',mediaIntegrityStatus:'failed',addedAt:day},
  {videoId:'v6',title:'Restricted',sourcePlatform:'youtube',status:'published',isAuthorized:true,rightsStatus:'restricted',addedAt:day,coachId:'louis'}
];
function owner(t){
  const dom=new JSDOM(source('index.html'),{url:'https://fixture.invalid/plaza/index.html',runScripts:'dangerously'});
  t.after(()=>dom.window.close());
  const {window}=dom,doc=window.document;
  window.eval(source('daily-automation.js'));
  window.fetch=async(_url,options)=>{
    const {action}=JSON.parse(options.body);
    const result={adminListVideos:{videos,total:videos.length},adminListCoaches:{coaches}}[action];
    assert.ok(result,'Unexpected fixture action '+action);
    return {json:async()=>({success:true,...result})};
  };
  return {window,doc};
}
domTest('new coach form sends one capture selection and only an explicitly recorded public use record',async t=>{
  const {window:w,doc}=owner(t),writes=[];
  w.fetch=async(_url,options)=>{
    const payload=JSON.parse(options.body);
    if(payload.action==='addCoach')writes.push(payload);
    else assert.equal(payload.action,'adminListCoaches');
    return {json:async()=>({success:true,coaches:[]})};
  };
  w.openCoachModal();
  doc.querySelector('#f_coachId').value='new';doc.querySelector('#f_coachName').value='New';
  const field=doc.querySelector('#f_youtubeChannel');field.value='@fixture';field.dispatchEvent(new w.Event('input'));
  const area=doc.querySelector('[data-youtube-enrollment]');assert.equal(area.hidden,false);
  area.querySelector('[name=yt_enroll_videos]').checked=false;area.querySelector('[name=yt_enroll_shorts]').checked=true;
  doc.querySelector('#modalConfirmBtn').click();await new Promise(r=>setTimeout(r,0));
  assert.deepEqual(writes[0].youtubeEnrollment,{captureScopes:{videos:false,shorts:true}});
  w.openCoachModal();doc.querySelector('#f_coachId').value='recorded';doc.querySelector('#f_coachName').value='Recorded';
  const field2=doc.querySelector('#f_youtubeChannel');field2.value='@recorded';field2.dispatchEvent(new w.Event('input'));
  doc.querySelector('[name=yt_enroll_evidence]').value='synthetic recorded source';doc.querySelector('[name=yt_enroll_future]').checked=true;
  doc.querySelector('#modalConfirmBtn').click();await new Promise(r=>setTimeout(r,0));
  assert.deepEqual(writes[1].youtubeEnrollment,{captureScopes:{videos:true,shorts:false},publicRecord:{evidence:'synthetic recorded source',includeFuture:true}});
});
domTest('coach table queues one missing channel avatar and keeps an existing manual avatar',async t=>{
  const {window:w,doc}=owner(t);
  const rows=[{...coaches[1],avatarURL:''},{...coaches[1],id:'other',avatarURL:'https://fixture.invalid/manual.jpg'}];
  const calls=[];
  w.fetch=async(_url,options)=>{
    const {action}=JSON.parse(options.body);assert.equal(action,'adminListCoaches');
    return {json:async()=>({success:true,coaches:rows})};
  };
  w.contentStaffAdmin={request:async(action,p)=>{
    calls.push([action,p]);rows[0].avatarImport={state:'queued'};return {success:true,state:'queued'};
  }};
  const importAvatar=w.huibeiYouTubeAvatar.import;
  w.huibeiYouTubeAvatar.import=(request,id)=>importAvatar(request,id,{polls:0});
  await w.loadCoaches();
  const button=doc.querySelector('[data-avatar-coach=louis]');
  assert.ok(button);assert.equal(doc.querySelector('[data-avatar-coach=other]'),null);
  button.click();await new Promise(resolve=>setTimeout(resolve,0));
  assert.equal(calls.length,1);assert.equal(calls[0][0],'RequestYouTubeAvatar');assert.equal(calls[0][1].coachId,'louis');
  assert.match(doc.querySelector('[data-avatar-coach=louis]').parentElement.textContent,/已排队/);
  rows[0].avatarURL='https://fixture.invalid/imported.jpg';await w.refreshCoachRows();
  assert.equal(doc.querySelector('[data-avatar-coach=louis]'),null);
  assert.ok(doc.querySelector('img[src="https://fixture.invalid/imported.jpg"]'));
});
domTest('browser avatar import waits for verified metadata and uses the existing authenticated upload',async t=>{
  const {window:w}=owner(t),calls=[];
  const thumbnail={url:'https://yt3.googleusercontent.com/ytc/photo',width:900,height:900},channelId='UC'+'a'.repeat(22);
  const request=async(action,p)=>{calls.push([action,p]);return {RequestYouTubeAvatar:{state:'queued'},GetYouTubeAvatarImport:{state:'retrying',channelId,thumbnail},CompleteYouTubeAvatar:{state:'completed',avatarURL:'https://fixture.invalid/imported.jpg'}}[action];};
  const result=await w.huibeiYouTubeAvatar.import(request,'louis',{wait:async()=>{},load:async t=>{assert.equal(t.url,thumbnail.url);return 'fixture-bytes';}});
  assert.equal(result.state,'completed');
  assert.deepEqual(calls.map(([action])=>action),['RequestYouTubeAvatar','GetYouTubeAvatarImport','CompleteYouTubeAvatar']);
  assert.equal(calls[2][1].channelId,channelId);assert.equal(calls[2][1].sourceUrl,thumbnail.url);
  calls.length=0;
  const failed=await w.huibeiYouTubeAvatar.import(request,'louis',{wait:async()=>{},load:async()=>{throw Error('offline');}});
  assert.equal(failed.browserFailed,true);assert.equal(calls.length,2);
});
domTest('inventory filters real rows, distinguishes publication from media checks and resets selection',async t=>{
  const {window:w,doc}=owner(t);
  await w.loadCoaches();
  await w.loadVideos();
  const count=()=>doc.querySelectorAll('#videoTableBody .row-check').length;
  assert.equal(count(),6);
  assert.match(doc.querySelector('[data-inventory-platform="youtube"]').textContent,/3.*公开 1/);
  w.changeVideoFilters('youtube');
  assert.equal(count(),3);
  assert.match(doc.querySelector('#videoTableBody').textContent,/自动处理中/);
  assert.match(doc.querySelector('#videoTableBody').textContent,/未公开/);
  w.toggleSelectAll(true);
  assert.equal(doc.querySelector('#batchCount').textContent,'3');
  doc.querySelector('#videoStateFilter').value='published';
  w.changeVideoFilters();
  assert.equal(count(),1);
  assert.equal(doc.querySelector('#batchCount').textContent,'0');
  w.resetVideoFilters();
  doc.querySelector('#videoSearch').value='Larry';
  w.changeVideoFilters();
  assert.equal(count(),2);
  doc.querySelector('#videoRangeFilter').value='7d';
  w.changeVideoFilters();
  assert.equal(count(),1);
  w.toggleVideoTechnical(true);
  assert.ok(doc.querySelector('.video-table').classList.contains('show-technical'));
});

domTest('daily plan uses old and new receipt schemas without inventing a publication count',async t=>{
  const dom=new JSDOM('<div id="daily"></div>',{url:'https://fixture.invalid',runScripts:'outside-only'});
  t.after(()=>dom.window.close());
  const w=dom.window,root=w.document.querySelector('#daily');
  w.eval(source('daily-automation.js'));
  const response={settings:{revision:1,enabled:true,douyinCount:3,youtubeCount:2,startTime:'09:00'},
    day:{date:'2026-12-22',didRun:true,state:'running',goal:{douyin:3,youtube:2},completed:{douyin:2,youtube:0},inFlight:{douyin:1,youtube:1},catalogSelected:1},windowsOnline:false};
  const reads=[];
  const request=async(action,p)=>{reads.push(action);return response;};
  await w.huibeiDailyAutomation.mount(root,request);
  assert.match(root.textContent,/未返回 Linux 启用状态/);
  assert.match(root.textContent,/未就绪/);
  assert.match(root.textContent,/不代表发布数为零/);
  assert.match(root.textContent,/候选来源 1 条/);
  response.discoveryOwner='linux';
  response.discoveryReport={state:'selected',seenAt:Date.now()};
  response.windowsSupportsLinuxDiscovery=false;
  response.day.published={douyin:1,youtube:0};
  await w.huibeiDailyAutomation.mount(root,request);
  assert.match(root.textContent,/已选入/);
  assert.match(root.textContent,/采集软件需更新后切换 Linux/);
  assert.doesNotMatch(root.textContent,/不代表发布数为零/);
  assert.deepEqual(reads,['GetDailyPlan','GetDailyPlan']);
});

domTest('YouTube publication target stays incomplete even after the material quota is verified',async t=>{
  const dom=new JSDOM('<div id="daily"></div>',{url:'https://fixture.invalid',runScripts:'outside-only'});
  t.after(()=>dom.window.close());
  const w=dom.window,root=w.document.querySelector('#daily');
  w.eval(source('daily-automation.js'));
  const response={settings:{revision:1,enabled:true,douyinCount:0,youtubeCount:2,startTime:'09:00'},
    itemsStatus:'available',windowsOnline:true,
    day:{date:'2026-12-22',didRun:true,state:'running',youtubePublicationTarget:true,
      goal:{douyin:0,youtube:2},targetCompleted:{douyin:0,youtube:0},completed:{douyin:0,youtube:2},
      published:{douyin:0,youtube:0},inFlight:{douyin:0,youtube:1},stalled:{douyin:0,youtube:1},shortfall:2,catalogSelected:3,
      items:[{platform:'youtube',source:'Fixture0003',phase:'uploading',uploadStalled:true,taskState:'authorized'}]}};
  await w.huibeiDailyAutomation.mount(root,async()=>response);
  assert.match(root.querySelector('.daily-overview').textContent,/今日 YouTube 已发布0 \/ 2已验素材 2 条/);
  assert.equal(root.querySelector('[aria-label="YouTube 发布完成率"]').getAttribute('aria-valuenow'),'0');
  assert.match(root.textContent,/上传超时，无入库回执/);
  assert.doesNotMatch(root.textContent,/今日目标已达成/);
  response.day.items[0].deliveryReceipt={phase:'committing',code:'VOD_COMMIT_TIMEOUT',attempts:2,retryAt:Date.now()+300000};
  await w.huibeiDailyAutomation.mount(root,async()=>response);
  assert.match(root.textContent,/自动恢复上传回执/);
  assert.match(root.textContent,/VOD_COMMIT_TIMEOUT/);
  assert.match(root.textContent,/连续失败 2 次.*下次重试/);
  Object.assign(response.day,{state:'settled',published:{douyin:0,youtube:3},targetCompleted:{douyin:0,youtube:3},shortfall:0,
    settlement:{shortfall:2,targetCompleted:{douyin:0,youtube:0}}});
  await w.huibeiDailyAutomation.mount(root,async()=>response);
  assert.match(root.querySelector('.daily-overview').textContent,/今日 YouTube 已发布3 \/ 2/);
  assert.match(root.textContent,/22:00 结算时缺额 2 条 · 结算后已补发 3 条/);
});

domTest('daily public total shows the source preference, fallback allocation and only public completions',async t=>{
  const dom=new JSDOM('<div id="daily"></div>',{url:'https://fixture.invalid',runScripts:'outside-only'});
  t.after(()=>dom.window.close());
  const w=dom.window,root=w.document.querySelector('#daily');
  w.eval(source('daily-automation.js'));
  const settings={revision:1,enabled:true,douyinCount:2,youtubeCount:10,startTime:'04:00'};
  const response={settings,dailyCompletionPolicy:'published_total',independentRunSupported:true,windowsOnline:false,
    day:{date:'2026-12-27',didRun:true,state:'running',completionPolicy:'published_total',youtubePublicationTarget:true,
      goal:{douyin:2,youtube:10},allocated:{douyin:6,youtube:6},completed:{douyin:7,youtube:8},published:{douyin:6,youtube:6},
      targetCompleted:{douyin:6,youtube:6},shortfall:0},recentDays:[]};
  await w.huibeiDailyAutomation.mount(root,async()=>response);
  assert.match(root.querySelector('.daily-overview').textContent,/今日目标已达成.*今日 App 已公开12 \/ 12/);
  const [douyin,youtube]=root.querySelectorAll('.daily-platform');
  assert.match(douyin.textContent,/来源偏好2当前名额6.*已发布6.*含 4 条跨平台补位名额/);
  assert.match(youtube.textContent,/来源偏好10当前名额6.*已发布6/);
  assert.match(root.querySelector('[data-daily=count-hint]').textContent,/App 公开 12 条.*来源偏好/);
  assert.match(root.querySelector('[data-daily=run-hint]').textContent,/严格按平台/);
  response.day={...response.day,state:'settled',published:{douyin:7,youtube:6},
    settlement:{published:{douyin:6,youtube:5},shortfall:1}};
  response.recentDays=[response.day,{date:'2026-12-25',goal:{douyin:1,youtube:1},completed:{douyin:1,youtube:0},shortfall:1}];
  await w.huibeiDailyAutomation.mount(root,async()=>response);
  assert.match(root.querySelector('.daily-overview').textContent,/今日 App 已公开13 \/ 12/);
  assert.match(root.textContent,/结算时缺额 1 条 · 结算后已补发 2 条/);
  const history=Array.from(root.querySelectorAll('[data-daily=history] tbody tr'),r=>Array.from(r.cells,c=>c.textContent));
  assert.deepEqual(history[0].slice(1,6),['12','App 已公开','6','5','1']);
  assert.deepEqual(history[1].slice(1,6),['2','已验素材','1','0','1']);
  response.day={goal:{douyin:2,youtube:10},completionPolicy:'published_total',published:{douyin:2,youtube:null}};
  await w.huibeiDailyAutomation.mount(root,async()=>response);
  assert.match(root.querySelector('.daily-overview').textContent,/今日 App 已公开— \/ 12/);
});

domTest('current batch distinguishes actual start, blocked sources and older independent history',async t=>{
  const dom=new JSDOM('<div id="daily"></div>',{url:'https://fixture.invalid',runScripts:'outside-only'});
  t.after(()=>dom.window.close());
  const w=dom.window,root=w.document.querySelector('#daily');
  w.eval(source('daily-automation.js'));
  const start=Date.parse('2026-12-22T03:01:26+08:00'),old=Date.parse('2026-12-21T01:24:20+08:00');
  const response={settings:{revision:9,enabled:true,douyinCount:0,youtubeCount:2,startTime:'09:00'},
    itemsStatus:'available',windowsOnline:true,discoveryOwner:'linux',discoveryReport:{state:'idle',seenAt:Date.now()},
    day:{date:'2026-12-22',didRun:true,startedAt:start,trigger:'manual',state:'running',goal:{douyin:0,youtube:2},
      catalogSelected:2,completed:{douyin:0,youtube:0},inFlight:{douyin:0,youtube:0},published:{douyin:0,youtube:0},shortfall:2,
      items:[{platform:'youtube',source:'Fixture0001',title:'<img src=x>',taskState:'awaiting_rights',phase:'selected',updatedAt:start},
        {platform:'youtube',source:'Fixture0002',title:'Lesson Two',taskState:'awaiting_rights',phase:'selected',updatedAt:start}]},
    manualRun:{runId:'manual_old',startedAt:old,state:'exhausted',goal:{douyin:0,youtube:2},catalogSelected:2,completed:{douyin:0,youtube:0}}};
  await w.huibeiDailyAutomation.mount(root,async(action,params)=>{
    assert.equal(action,'GetDailyPlan');assert.equal(params.includeItems,true);return response;
  });
  const current=root.querySelector('[data-daily-batch="daily"]'),history=root.querySelector('[data-daily="manual"]');
  assert.match(current.textContent,/实际启动.*03:01:26/);
  assert.match(current.textContent,/立即执行/);
  assert.match(root.querySelector('.daily-overview').textContent,/等待素材范围确认/);
  assert.equal(current.querySelectorAll('tbody tr').length,2);
  assert.match(current.textContent,/未进入下载队列/);
  assert.match(current.textContent,/不是内容待审核/);
  assert.equal(current.querySelector('img'),null);
  assert.match(history.querySelector('summary').textContent,/历史独立批次.*01:24:20/);
  Object.assign(response.day.items[0],{phase:'verified',publishedAtDelivery:false,publicationIssue:'质量初筛未通过',qualityScore:28});
  Object.assign(response.day.items[1],{phase:'reserved',taskState:'authorized',downloadReceiptOverdue:true});
  response.manualRun.state='running';response.manualRun.items=[];
  await w.huibeiDailyAutomation.mount(root,async()=>response);
  assert.match(root.textContent,/质量初筛未通过（初始评分 28 \/ 100）/);
  assert.match(root.textContent,/领取超时 · 无上传回执/);
  for(const [phase,label] of [['download_queued','下载排队中'],['download_submitted','已提交哆来咪'],['downloading','正在下载']]){
    Object.assign(response.day.items[1],{reservedAt:start,deliveryReceipt:{phase,seenAt:start+1000},downloadReceiptOverdue:false});
    await w.huibeiDailyAutomation.mount(root,async()=>response);
    assert.ok(root.textContent.includes(label));
  }
  Object.assign(response.day.items[1],{phase:'released',downloadIssue:'needs_reconcile'});
  await w.huibeiDailyAutomation.mount(root,async()=>response);
  assert.match(root.textContent,/单条已隔离/);
  assert.ok(root.querySelector('[data-daily-batch="independent"]'));
  assert.equal(root.querySelector('[data-daily="manual"]'),null);
});

domTest('channel table reads real configured scopes, not live upstream or downloads',async t=>{
  const dom=new JSDOM('<div id="channels"></div>',{url:'https://fixture.invalid',runScripts:'outside-only'});
  t.after(()=>dom.window.close());
  const w=dom.window,root=w.document.querySelector('#channels');
  w.eval(source('daily-automation.js'));
  const reads=[];
  await w.huibeiDailyAutomation.mountChannels(root,coaches,async(action,p)=>{
    reads.push([action,p]);
    return {config:{coachId:p.coachId,scopes:{videos:true,shorts:true}},total:12};
  },()=>'<button>设置</button>');
  assert.match(root.textContent,/已开启/);
  assert.match(root.textContent,/普通视频 \+ Shorts/);
  assert.match(root.textContent,/12/);
  assert.equal(reads.length,1);
  assert.equal(reads[0][0],'GetYouTubeChannelConfig');
  assert.deepEqual(reads[0][1].pageSize,1);
});

domTest('automatically followed catalogs are distinct from the material-use settings',async t=>{
  const dom=new JSDOM('<div id="channels"></div>',{url:'https://fixture.invalid',runScripts:'outside-only'});
  t.after(()=>dom.window.close());
  const w=dom.window,root=w.document.querySelector('#channels');
  w.eval(source('daily-automation.js'));
  await w.huibeiDailyAutomation.mountChannels(root,coaches,async()=>({config:{automaticCatalogDiscovery:true,
    discoveryScopes:{videos:true,shorts:true},scopes:{videos:false,shorts:false},
    appHistoryGrant:{videos:true,shorts:true},authorizedNew:{videos:false,shorts:false}},total:2}),()=>'<button>任务</button>');
  assert.match(root.textContent,/自动目录 · 普通视频 \+ Shorts/);
  assert.match(root.textContent,/仅目录收录/);
  assert.doesNotMatch(root.textContent,/已配置 App 公开许可/);
});

domTest('automatic catalog modal keeps material controls collapsed and a category save preserves them',async t=>{
  const dom=new JSDOM(source('content-workbench.html'),{url:'https://fixture.invalid/plaza/content-workbench.html#authors?youtube=louis',runScripts:'outside-only'});
  t.after(()=>dom.window.close());
  const w=dom.window,doc=w.document;
  w.sessionStorage.setItem('content_workbench_token','fixture-token');
  w.HTMLDialogElement.prototype.showModal=function(){this.setAttribute('open','');};
  w.HTMLDialogElement.prototype.close=function(){this.removeAttribute('open');};
  const off={videos:false,shorts:false},both={videos:true,shorts:true};
  let config={coachId:'louis',revision:1,automaticCatalogDiscovery:true,discoveryScopes:both,scopes:off,authorizedNew:off,
    privateHistoryGrant:{...off,includeFuture:false,evidence:''},appHistoryGrant:{...both,includeFuture:false,evidence:'fixture dormant grant'},categoryId:''};
  const saves=[];
  w.fetch=async (_url,options)=>{
    const {action,...body}=JSON.parse(options.body),name=action.replace('contentWorkbench','');
    const optionsData={coaches,categories:[{id:'swing',name:'挥杆'},{id:'slice',name:'右曲',parentId:'swing'}]};
    let result={Me:{staff:{role:'owner',username:'fixture'}},GetOptions:optionsData,ListCoaches:{coaches,total:2},
      GetYouTubeChannelConfig:{config,tasks:[],total:0}}[name];
    if(name==='SaveYouTubeChannelConfig'){
      saves.push(body);config={...config,revision:2,categoryId:body.categoryId};result={config};
    }
    assert.ok(result,'unexpected API '+name);
    return {ok:true,json:async()=>({success:true,...result})};
  };
  w.eval(source('content-workbench.js'));
  await new Promise(resolve=>setTimeout(resolve,0));
  const form=doc.querySelector('#youtube-scopes');
  assert.ok(form);
  assert.match(form.textContent,/采集视频类型/);
  assert.equal(doc.querySelector('#youtube-material-settings').open,false);
  assert.equal(form.elements['capture-videos'].checked,true);
  assert.equal(form.elements['capture-shorts'].checked,true);
  form.elements.categoryId.value='slice';
  form.dispatchEvent(new w.Event('submit',{bubbles:true,cancelable:true}));
  await new Promise(resolve=>setTimeout(resolve,0));
  assert.equal(saves.length,1);
  assert.deepEqual(saves[0].scopes,off);
  assert.deepEqual(saves[0].authorizedNew,off);
  assert.equal(Object.hasOwn(saves[0],'appHistoryGrant'),false);
  assert.equal(saves[0].categoryId,'slice');
});

domTest('capture choices save independently and a public-use record does not require duplicate internal entry',async t=>{
  const dom=new JSDOM(source('content-workbench.html'),{url:'https://fixture.invalid/plaza/content-workbench.html#authors?youtube=louis',runScripts:'outside-only'});
  t.after(()=>dom.window.close());
  const w=dom.window,doc=w.document;
  w.sessionStorage.setItem('content_workbench_token','fixture-token');
  w.HTMLDialogElement.prototype.showModal=function(){this.setAttribute('open','');};
  w.HTMLDialogElement.prototype.close=function(){this.removeAttribute('open');};
  const off={videos:false,shorts:false},both={videos:true,shorts:true},videos={videos:true,shorts:false};
  const existing={...videos,evidence:'fixture existing public record',includeFuture:true};
  let config={coachId:'louis',revision:1,automaticCatalogDiscovery:true,discoveryScopes:both,scopes:videos,authorizedNew:off,
    privateHistoryGrant:{...off,includeFuture:false,evidence:''},appHistoryGrant:existing,categoryId:''};
  const saves=[];
  w.fetch=async(_url,options)=>{
    const {action,...body}=JSON.parse(options.body),name=action.replace('contentWorkbench','');
    let result={Me:{staff:{role:'owner'}},GetOptions:{coaches,categories:[]},ListCoaches:{coaches,total:2},GetYouTubeChannelConfig:{config,tasks:[],total:0}}[name];
    if(name==='SaveYouTubeChannelConfig'){
      saves.push(body);config={...config,...body,revision:config.revision+1,discoveryScopes:body.captureScopes||config.discoveryScopes};result={config};
    }
    assert.ok(result,'unexpected API '+name);
    return {ok:true,json:async()=>({success:true,...result})};
  };
  w.eval(source('daily-automation.js'));w.eval(source('content-workbench.js'));
  await new Promise(resolve=>setTimeout(resolve,0));
  const form=doc.querySelector('#youtube-scopes');
  assert.match(doc.querySelector('#youtube-scope-summary').textContent,/普通视频：自动发布.*Shorts：仅目录/);
  const change=(field,value)=>{if(field.type==='checkbox')field.checked=value;else field.value=value;field.dispatchEvent(new w.Event('change',{bubbles:true}));};
  const submit=async()=>{form.dispatchEvent(new w.Event('submit',{bubbles:true,cancelable:true}));await new Promise(resolve=>setTimeout(resolve,0));};
  change(form.elements['capture-videos'],false);await submit();
  assert.deepEqual(saves[0].captureScopes,{videos:false,shorts:true});
  assert.deepEqual(saves[0].scopes,videos);
  assert.equal(Object.hasOwn(saves[0],'appHistoryGrant'),false);
  assert.equal(Object.hasOwn(saves[0],'privateHistoryGrant'),false);
  assert.deepEqual(config.appHistoryGrant,existing);
  change(form.elements['appHistoryGrant-shorts'],true);change(form.elements['appHistoryGrant-evidence'],'fixture new public record');
  await submit();
  assert.deepEqual(saves[1].appHistoryGrant,{...both,evidence:'fixture new public record',includeFuture:true});
  assert.deepEqual(saves[1].scopes,both);
  assert.equal(Object.hasOwn(saves[1],'privateHistoryGrant'),false);
  assert.equal(Object.hasOwn(saves[1],'captureScopes'),false);
});

domTest('top run control uses separate extra counts even while daily settings are edited',async t=>{
  const dom=new JSDOM('<div id="daily"></div>',{url:'https://fixture.invalid',runScripts:'outside-only'});
  t.after(()=>dom.window.close());
  const w=dom.window,root=w.document.querySelector('#daily');
  w.eval(source('daily-automation.js'));
  const settings={revision:1,enabled:true,douyinCount:2,youtubeCount:3,startTime:'09:00'};
  const response={settings,independentRunSupported:true,day:{date:'2026-12-22',didRun:false,state:'waiting',goal:{douyin:2,youtube:3}}};
  const calls=[];
  await w.huibeiDailyAutomation.mount(root,async(action,p)=>{
    calls.push([action,p]);
    if(action==='RunDailyPlan')return {...response,manualRun:{runId:'manual_fixture',runMode:'extra',state:'running',startedAt:Date.now(),
      goal:{douyin:p.douyinCount,youtube:p.youtubeCount}},execution:{kind:'manual',runId:'manual_fixture'}};
    return response;
  });
  const run=root.querySelector('[data-daily=run]'),count=root.querySelector('[name=youtubeCount]'),extra=root.querySelector('[data-daily=extra-youtube]');
  assert.equal(run.disabled,false);
  count.value='4';count.dispatchEvent(new w.Event('input',{bubbles:true}));
  assert.equal(run.disabled,false);
  assert.equal(extra.value,'3');
  extra.value='1';extra.dispatchEvent(new w.Event('input',{bubbles:true}));
  run.click();
  await new Promise(resolve=>setTimeout(resolve,0));
  assert.equal(calls[1][0],'RunDailyPlan');
  assert.match(calls[1][1].requestId,/^[a-f0-9]{32}$/);
  assert.equal(calls[1][1].mode,'independent');
  assert.equal(calls[1][1].douyinCount,2);assert.equal(calls[1][1].youtubeCount,1);
  assert.equal(count.value,'4');
  assert.match(root.textContent,/额外批次已启动，独立于每日计划/);
  assert.match(root.textContent,/今日计划状态等待启动/);
  assert.ok(root.querySelector('[data-daily-batch=independent]'));
  assert.equal(run.textContent,'查看追加批次');
  run.click();assert.equal(calls.length,2);
});

domTest('ambiguous extra request retries the same ID and original counts',async t=>{
  const dom=new JSDOM('<div id="daily"></div>',{url:'https://fixture.invalid',runScripts:'outside-only'});
  t.after(()=>dom.window.close());
  const w=dom.window,root=w.document.querySelector('#daily'),calls=[];
  w.eval(source('daily-automation.js'));
  await w.huibeiDailyAutomation.mount(root,async(action,params)=>{
    if(action==='RunDailyPlan'){calls.push(params);throw Error('fixture interruption');}
    return {independentRunSupported:true,settings:{revision:1,enabled:true,douyinCount:0,youtubeCount:2,startTime:'09:00'},day:{state:'waiting',date:'2026-12-22'}};
  });
  const run=root.querySelector('[data-daily=run]'),extra=root.querySelector('[data-daily=extra-youtube]');
  run.click();await new Promise(resolve=>setTimeout(resolve,0));
  extra.value='5';extra.dispatchEvent(new w.Event('input',{bubbles:true}));
  run.click();await new Promise(resolve=>setTimeout(resolve,0));
  assert.equal(calls.length,2);
  assert.deepEqual(calls[0],calls[1]);
  assert.equal(calls[1].youtubeCount,2);
});
