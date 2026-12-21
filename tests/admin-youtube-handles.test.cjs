'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { randomUUID } = require('node:crypto');
const test = require('node:test');
const source = name => fs.readFileSync(path.join(__dirname,'../admin-server',name),'utf8');
const fixedId = 'UC' + 'x'.repeat(22);
const fixedUrl = 'https://www.youtube.com/channel/' + fixedId;
const handle = '@示例·É';
const handleUrl = new URL('/' + handle,'https://www.youtube.com').href;
const profile = {id:'synthetic-coach',name:'Synthetic coach',revision:2,
  externalLinks:[{platform:'youtube',url:handleUrl,displayName:'Synthetic'}]};

test('channel identities distinguish unresolved handles, fixed IDs and unrelated resources', () => {
  const window = {};
  vm.runInNewContext(source('daily-automation.js'),{window,URL});
  const {parse,sameLinks} = window.huibeiYouTubeChannel;
  for (const value of [handle,'@示例·E\u0301',handleUrl+'/shorts?feature=share','youtube.com/'+handle+'/videos']) {
    assert.equal(parse(value).url,handleUrl);
    assert.equal(parse(value).id,'');
  }
  for (const value of [fixedId,fixedUrl,fixedUrl+'/featured']) assert.equal(parse(value).id,fixedId);
  for (const value of ['https://youtube.com.invalid/@sample','https://youtube.com:8443/@sample',
    'https://youtube.com/watch?v=xxxxxxxxxxx','https://youtu.be/xxxxxxxxxxx','https://youtube.com/@a%2fb',
    'https://youtube.com/watch/../@sample','@a?b']) assert.equal(parse(value),null,value);
  const original = profile.externalLinks[0];
  assert.equal(sameLinks([original],[{...original,url:handle,label:'YouTube'}]),true);
  assert.equal(sameLinks([original],[{...original,displayName:'Changed'}]),false);
});

// The contracts above need only Node. For the two actual forms use a local jsdom installation.
let JSDOM;
try { ({JSDOM} = require(process.env.HUIBEI_JSDOM_PATH || 'jsdom')); }
catch (error) { if (error.code !== 'MODULE_NOT_FOUND') throw error; }
const formTest = (name,fn) => test(name,{skip:!JSDOM && 'Provide jsdom via NODE_PATH or HUIBEI_JSDOM_PATH to exercise the browser form'},fn);
async function until(check) {
  const end = Date.now()+4000;
  while (!check()) {
    if (Date.now() > end) assert.fail('Timed out waiting for the simulated page');
    await new Promise(resolve => setTimeout(resolve,5));
  }
}

formTest('owner coach form stores a pending handle and preserves the resolved link on a later name-only edit', async t => {
  const dom = new JSDOM(source('index.html'),{url:'https://test.invalid/plaza/index.html',runScripts:'dangerously'});
  const {window} = dom, doc = window.document;
  t.after(() => window.close());
  window.eval(source('daily-automation.js'));
  const rows = [], edits = [];
  window.fetch = async (_url,options) => {
    const input = JSON.parse(options.body);
    if (input.action === 'addCoach') rows.push(input);
    else if (input.action === 'updateCoach') { edits.push(input); Object.assign(rows[0],input); }
    else assert.equal(input.action,'adminListCoaches');
    return {ok:true,json:async () => ({success:true,coaches:structuredClone(rows)})};
  };
  window.openCoachModal();
  doc.querySelector('#f_coachId').value = profile.id;
  doc.querySelector('#f_coachName').value = profile.name;
  doc.querySelector('#f_youtubeChannel').value = handle;
  doc.querySelector('#modalConfirmBtn').click();
  await until(() => doc.querySelector('#daily-channels-admin').textContent.includes('待核对频道'));
  assert.equal(rows[0].externalLinks[0].url,handleUrl);
  assert.equal(doc.querySelector('#daily-channels-admin [data-cs=youtube-channel]'),null);
  window.openCoachModal(profile.id);
  // Only the independent resolver may promote a handle to a fixed channel identity.
  const resolvedChannels = new Map([[handleUrl,fixedUrl]]);
  rows[0].externalLinks[0].url = resolvedChannels.get(rows[0].externalLinks[0].url);
  doc.querySelector('#f_coachName').value = 'Renamed coach';
  doc.querySelector('#modalConfirmBtn').click();
  await until(() => doc.querySelector('#daily-channels-admin [data-cs=youtube-channel]'));
  assert.equal(Object.hasOwn(edits[0],'externalLinks'),false);
  assert.equal(rows[0].externalLinks[0].url,fixedUrl);
});

formTest('workbench author form retains the canonical ID while changing the display name', async t => {
  const dom = new JSDOM(source('content-workbench.html'),{url:'https://test.invalid/plaza/content-workbench.html#authors',runScripts:'outside-only'});
  const {window} = dom, doc = window.document;
  t.after(() => window.close());
  const row = structuredClone(profile);
  row.externalLinks[0].url = fixedUrl;
  const writes = [];
  window.sessionStorage.setItem('content_workbench_token',randomUUID());
  window.HTMLDialogElement.prototype.showModal = function(){this.open=true;};
  window.HTMLDialogElement.prototype.close = function(){this.open=false;};
  window.HTMLElement.prototype.scrollIntoView = function(){};
  window.fetch = async (url,options) => {
    assert.equal(url,'/plaza-api/videoPlaza');
    const payload = JSON.parse(options.body);
    let result;
    switch (payload.action) {
      case 'contentWorkbenchMe': result={staff:{role:'manager'}}; break;
      case 'contentWorkbenchGetOptions': result={coaches:[row],categories:[]}; break;
      case 'contentWorkbenchListCoaches': result={coaches:[row],total:1,page:1}; break;
      case 'contentWorkbenchSaveCoach': writes.push(payload); Object.assign(row,payload.coach); result={coach:row}; break;
      default: throw Error('Unexpected fixture action: '+payload.action);
    }
    return {ok:true,json:async () => structuredClone({success:true,...result})};
  };
  window.eval(source('daily-automation.js'));
  window.eval(source('content-workbench.js'));
  await until(() => doc.querySelector('[data-action=edit-author]'));
  doc.querySelector('[data-action=edit-author]').click();
  const form = doc.querySelector('#author-form');
  assert.equal(form.elements.link_youtube_url.type,'text');
  form.elements.link_youtube_name.value = 'Updated display';
  form.querySelector('[type=submit]').click();
  await until(() => writes.length === 1 && !doc.querySelector('#form-dialog').open);
  assert.equal(writes[0].expectedRevision,profile.revision);
  assert.equal(row.externalLinks[0].url,fixedUrl);
  assert.equal(row.externalLinks[0].displayName,'Updated display');
});

formTest('editing only the catalog title does not submit workflow or material fields',async t=>{
  const dom=new JSDOM(source('content-workbench.html'),{url:'https://test.invalid/plaza/content-workbench.html#library',runScripts:'outside-only'});
  const {window}=dom,doc=window.document;
  t.after(()=>window.close());
  window.sessionStorage.setItem('content_workbench_token',randomUUID());
  window.HTMLDialogElement.prototype.showModal=function(){this.open=true;};
  window.HTMLElement.prototype.scrollIntoView=function(){};
  const row={videoId:'fixture-video',title:'Original',workflowStatus:'pending_review',coachId:profile.id,
    categoryId:'child',parentCategoryId:'parent',vodURL:'https://test.invalid/demo.mp4',revision:1,
    rightsStatus:'authorized',youtubeImport:{autoPublishCatalog:true,privateReviewOnly:true}};
  const writes=[];
  window.fetch=async(_url,options)=>{
    const payload=JSON.parse(options.body);
    const actions={Me:{staff:{role:'manager'}},GetOptions:{coaches:[profile],categories:[{id:'parent',name:'Root'},{id:'child',parentId:'parent',name:'Child'}]},
      ListVideos:{videos:[row],total:1,page:1},VideoDetail:{video:row},SaveVideo:{video:row}};
    const name=payload.action.replace('contentWorkbench','');
    if(name==='SaveVideo')writes.push(payload.video);
    return {ok:true,json:async()=>structuredClone({success:true,...actions[name]})};
  };
  window.eval(source('content-workbench.js'));
  await until(()=>doc.querySelector('[data-action=open-video]'));
  doc.querySelector('[data-action=open-video]').click();
  await until(()=>doc.querySelector('#video-form'));
  const title=doc.querySelector('#video-form').elements.title;
  title.value='Edited';title.dispatchEvent(new window.Event('input',{bubbles:true}));
  doc.querySelector('[data-action=save-video]').click();
  await until(()=>writes.length>0 && doc.querySelector('#save-state')?.textContent==='整理结果已保存' && doc.querySelector('[data-action=open-video]'));
  assert.deepEqual(writes,[{title:'Edited'}]);
});
