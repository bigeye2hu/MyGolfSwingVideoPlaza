'use strict';
process.env.PLAZA_YOUTUBE_CHANNEL_ALIASES_JSON=JSON.stringify({['UC'+'a'.repeat(22)]:'@FixtureDriver',['UC'+'b'.repeat(22)]:'@FixtureSwing'});
const test=require('node:test');
const assert=require('node:assert/strict');
const {createPlazaTestDatabase}=require('../testSupport/plazaDatabase');
const {createYouTubeChannels,YOUTUBE_COLLECTIONS}=require('./youtubeChannels');

const channelId='UCaaaaaaaaaaaaaaaaaaaaaa', sourceVideoId='FitDriver01', coachId='fixture-driver';
const none={videos:false,shorts:false}, videos={videos:true,shorts:false}, both={videos:true,shorts:true};
const sample={sourceVideoId,kind:'videos'};
async function fixture(){
    const db=createPlazaTestDatabase();
    const manager={accountId:'m',capabilities:['ingestion.manage']}, worker={accountId:'w',capabilities:['youtube.import']};
    const authorize=(actor,c,fn)=>db.runTransaction(tx=>{
        if (!actor?.capabilities.includes(c)) throw Object.assign(new Error('forbidden'),{code:'STAFF_FORBIDDEN'});
        return fn(tx,actor);
    });
    const make=(orgId,uploadAvatar,options={})=>createYouTubeChannels(db,{orgId,now:()=>10,authorizedTransaction:authorize,uploadAvatar,...options});
    const api=make('isolated');
    async function coach(doc,id,url,extra={}) {
        await db.collection('plaza_coaches').doc(doc).set({id,externalLinks:[{platform:'youtube',url}],...extra});
    }
    await coach('ca',coachId,'https://www.youtube.com/@FixtureDriver/videos');
    await coach('ch','fixture-swing','https://www.youtube.com/channel/UCbbbbbbbbbbbbbbbbbbbbbb');
    for(const [id,parentId] of [['golf',''],['driver','golf'],['orphan','missing']])
        await db.collection('plaza_categories').doc(id).set({id,parentId});
    const call=(n,p={},actor=manager)=>api.handle(n,p,actor);
    const save=(scopes,authorizedNew,expectedRevision,categoryId='driver')=>
        call('SaveYouTubeChannelConfig',{coachId,scopes,authorizedNew,expectedRevision,categoryId});
    const select=(extra={})=>call('SelectYouTubeVideo',{coachId,...sample,...extra});
    const discover=(revision,extra={})=>call('ConfirmYouTubeDiscovery',{channelId,...sample,title:'Driver Accuracy',configRevision:revision,...extra},worker);
    const grant=()=>db.runTransaction(tx=>api.authorizedVideo(tx,{channelId,sourceVideoId}));
    const manifest=(params={})=>call('GetYouTubeCollectorManifest',params,worker);
    return {db,api,make,coach,call,save,select,discover,grant,manifest,manager,worker};
}

test('manual history selection requires a verified channel and tab; retries keep one pending task and one draft',async()=>{
    const f=await fixture();
    assert.equal((await f.call('GetYouTubeChannelConfig',{coachId})).config.revision,0);
    const twice=await Promise.all([f.select(),f.select()]);
    assert.equal(twice.filter(reply=>!reply.duplicate).length,1);
    assert.equal(twice[0].task.state,'awaiting_verification');
    await assert.rejects(f.grant(),{code:'YOUTUBE_NOT_AUTHORIZED'});
    await assert.rejects(f.discover(0,{kind:'shorts'}),{code:'YOUTUBE_SOURCE_CONFLICT'});
    assert.equal((await f.discover(0)).task.state,'authorized');
    assert.equal((await f.discover(0)).duplicate,true);
    assert.equal((await f.grant()).selection,'manual');
    assert.deepEqual((await f.manifest()).configs[0].scopes,none);
    await f.save(none,none,0);
    const grant=await f.grant();
    assert.equal(grant.categoryId,'driver');
    await f.db.runTransaction(tx=>f.api.markDraft(tx,grant,'draft-one'));
    await f.db.runTransaction(tx=>f.api.markDraft(tx,grant,'draft-one'));
    await assert.rejects(f.db.runTransaction(tx=>f.api.markDraft(tx,grant,'another')),{code:'MEDIA_IDENTITY_CONFLICT'});
    const list=await f.manifest();
    assert.equal(list.orgId,'isolated');assert.equal(list.total,1);
    assert.equal(list.tasks[0].state,'draft_created');assert.equal(list.tasks[0].resultVideoId,'draft-one');
});

test('channel-history permission binds ordered picks to their scope and purpose at selection, with revocation before publication',async()=>{
    const f=await fixture(),runId='manual_'+'a'.repeat(32);
    const api=f.make('isolated',null,{existingSource:async()=>false,catalogDemand:async()=>({runId,remaining:20})});
    const owner={...f.manager,accountId:'owner-id',role:'owner'};
    const save=(expectedRevision,grants={},actor=owner)=>api.handle('SaveYouTubeChannelConfig',
        {coachId,expectedRevision,scopes:both,authorizedNew:videos,...grants},actor);
    const pick=(id,kind,revision,extra={})=>api.handle('ConfirmYouTubeDiscovery',{channelId,sourceVideoId:id,kind,
        title:'Channel lesson',configRevision:revision,supportsCatalogSampling:true,supportsChannelSequence:true,selection:'catalog',catalogOrder:'channel_sequence',sourcePublishedBy:5,runId,...extra},f.worker);
    const allowed=id=>f.db.runTransaction(tx=>api.canAutoPublishCatalog(tx,{channelId,sourceVideoId:id}));
    const grant=id=>f.db.runTransaction(tx=>api.authorizedVideo(tx,{channelId,sourceVideoId:id}));
    const app={...videos,evidence:'Owner records channel agreement for hosted App playback and automatic publication'};
    const review={videos:false,shorts:true,evidence:'The shorts grant covers private testing only'};
    await assert.rejects(save(0,{appHistoryGrant:app},f.manager),{code:'STAFF_FORBIDDEN'});
    await assert.rejects(save(0,{appHistoryGrant:{...videos,evidence:' '}}),{code:'YOUTUBE_RIGHTS_EVIDENCE_REQUIRED'});
    await save(0);
    assert.equal((await pick('History0001','videos',1)).task.state,'awaiting_rights');
    await save(1,{appHistoryGrant:app,privateHistoryGrant:review});
    assert.equal((await save(1,{},f.manager)).config.revision,2);
    assert.equal(await allowed('History0001'),false);
    await assert.rejects(pick('History0002','videos',2,{catalogOrder:undefined}),{code:'YOUTUBE_COLLECTOR_UPDATE_REQUIRED'});
    await assert.rejects(pick('History0002','videos',2,{supportsChannelSequence:undefined}),{code:'YOUTUBE_COLLECTOR_UPDATE_REQUIRED'});
    assert.equal((await pick('History0003','videos',2)).task.state,'authorized');
    assert.equal((await grant('History0003')).rightsEvidence,app.evidence);
    assert.equal((await pick('History0004','shorts',2)).task.state,'authorized');
    assert.equal((await grant('History0004')).rightsEvidence,review.evidence);
    assert.equal(await allowed('History0004'),false);
    const pub=await grant('History0003');
    await f.db.runTransaction(tx=>api.markDraft(tx,pub,'pending-draft'));
    assert.equal(await allowed('History0003'),true);
    const fresh=await pick('History0005','videos',2,{observedNew:true,scopeEpoch:1,sourcePublishedBy:11});
    assert.equal(fresh.task.selection,'new');assert.equal(fresh.task.state,'authorized');
    assert.equal(await allowed('History0005'),false);
    await assert.rejects(pick('History0006','videos',2,{observedNew:true,scopeEpoch:0}),{code:'EDIT_CONFLICT'});
    const manifest=await api.handle('GetYouTubeCollectorManifest',{supportsCatalogSampling:true,supportsChannelSequence:true},f.worker);
    assert.equal(manifest.supportsChannelSequence,true);
    assert.equal(manifest.configs[0].appHistoryGrant.evidence,undefined);
    assert.ok(manifest.tasks.every(t=>!t.historyGrantProof));
    await f.db.collection(YOUTUBE_COLLECTIONS.TASKS).doc('legacy-random').set({
        orgId:'isolated',coachId,channelId,sourceVideoId:'Legacy00001',kind:'videos',title:'Old catalog reference',
        state:'awaiting_rights',selection:'catalog',verifiedAt:1});
    const older=await api.handle('GetYouTubeCollectorManifest',{supportsCatalogSampling:true},f.worker);
    assert.equal(older.catalogDemand,null);
    assert.ok(older.tasks.some(t=>t.sourceVideoId==='Legacy00001'));
    assert.ok(!older.tasks.some(t=>t.selection==='catalog' && t.catalogOrder==='channel_sequence'));
    assert.equal((await pick('History0007','videos',2)).task.state,'authorized');
    await save(2,{appHistoryGrant:{...none,evidence:''}});
    const [original]=(await f.db.collection(YOUTUBE_COLLECTIONS.TASKS).where({sourceVideoId:'History0003'}).get()).data;
    assert.equal(original.historyGrantProof.evidence,app.evidence);
    assert.equal(original.historyGrantProof.recordedBy,owner.accountId);
    assert.equal(await allowed('History0003'),false);
    await assert.rejects(grant('History0007'),{code:'YOUTUBE_NOT_AUTHORIZED'});
    await save(3,{appHistoryGrant:app});
    assert.equal(await allowed('History0003'),false);
    await assert.rejects(grant('History0007'),{code:'YOUTUBE_NOT_AUTHORIZED'});
    assert.equal((await grant('History0004')).rightsEvidence,review.evidence);
    // An imprecise timestamp extending past the grant, or no verified timestamp, cannot prove historical scope.
    for(const [id,date] of [['History0008',11],['History0009',undefined]]) {
        assert.equal((await pick(id,'videos',4,{sourcePublishedBy:date})).task.state,'awaiting_rights');
        assert.equal(await allowed(id),false);
    }
    assert.equal((await pick('History0010','videos',4,{sourcePublishedBy:10})).task.state,'authorized');
    await assert.rejects(save(4,{appHistoryGrant:{...app,includeFuture:true}},f.manager),{code:'STAFF_FORBIDDEN'});
    await save(4,{appHistoryGrant:{...app,includeFuture:true}});
    assert.equal((await pick('History0011','videos',5,{sourcePublishedBy:undefined,observedNew:true,scopeEpoch:1})).task.selection,'catalog');
    assert.equal(await allowed('History0011'),true);
    assert.equal(await allowed('History0009'),false);
    await save(5,{appHistoryGrant:app});
    assert.equal(await allowed('History0011'),false);
    assert.equal((await pick('History0012','videos',6,{sourcePublishedBy:11})).task.state,'awaiting_rights');
});

test('avatar collection spans pages, skips ambiguous identities, and requires a scoped collector',async()=>{
    const f=await fixture(),orgId='isolated',list=()=>f.call('ListYouTubeAvatarJobs',{orgId},f.worker);
    for(let i=0;i<107;i++)await f.coach('page'+i,'id'+i,'https://www.youtube.com/channel/UC'+String(i).padStart(22,'0'));
    await f.coach('ca',coachId,'https://www.youtube.com/@FixtureDriver',{avatarURL:'manual-image'});
    await f.coach('foreign','foreign','https://www.youtube.com/@FixtureDriver',{orgId:'other'});
    await f.coach('dup','other-fixture-swing','https://www.youtube.com/@FixtureSwing');
    const {jobs}=await list();
    assert.equal(jobs.length,107);
    assert.ok(jobs.every(job=>Object.keys(job).sort().join(',')==='channelId,coachId'));
    await assert.rejects(f.call('ListYouTubeAvatarJobs',{orgId}),{code:'STAFF_FORBIDDEN'});
    await assert.rejects(f.call('ListYouTubeAvatarJobs',{},f.worker),{code:'YOUTUBE_SCOPE_MISMATCH'});
});

test('a paired collector resolves a Unicode coach handle once, preserves display fields and gains only default discovery',async()=>{
    const f=await fixture(),api=f.make('isolated',null,{discoverLinkedChannels:true});
    const orgId='isolated', coachId='fresh', channelId='UC'+'z'.repeat(22),handle='@教練·É';
    const run=(n,p={},who=f.worker)=>api.handle(n,p,who);
    await f.coach('new',coachId,'unused',{revision:4,bio:'original',externalLinks:[
        {platform:'douyin',url:'https://example.test/douyin'},{platform:'youtube',url:'https://m.youtube.com/'+handle+'/videos?si=share',displayName:'展示账号'}]});
    await f.coach('other','other','@other',{orgId:'other-org'});
    await f.coach('removed','removed','@removed',{deleted:true});
    await f.coach('invalid','invalid','https://www.youtube.com.evil.example/@bad');
    const page=after=>run('ListYouTubeHandleJobs',{orgId,after,limit:1});
    await assert.rejects(run('ListYouTubeHandleJobs',{}),{code:'YOUTUBE_SCOPE_MISMATCH'});
    await assert.rejects(run('ListYouTubeHandleJobs',{orgId},f.manager),{code:'STAFF_FORBIDDEN'});
    await assert.rejects(run('ListYouTubeHandleJobs',{orgId,limit:101}),{code:'YOUTUBE_INPUT_INVALID'});
    const jobs=[];let cursor='';
    do {const batch=await page(cursor);jobs.push(...batch.jobs);cursor=batch.nextAfter;}while(cursor);
    assert.equal(jobs.length,1);
    const [job]=jobs,channelUrl='https://www.youtube.com/channel/'+channelId;
    assert.equal(job.handle,handle);
    assert.equal(job.sourceUrl,new URL('/'+handle,'https://www.youtube.com').href);
    const confirm=extra=>run('ResolveYouTubeHandle',{orgId,...job,channelId,channelUrl,verifiedHandle:'@教練·é',...extra});
    for(const extra of [{channelUrl:'https://youtu.be/test'}, {verifiedHandle:'@错'}, {sourceUrl:channelUrl}])
        await assert.rejects(confirm(extra),{code:'YOUTUBE_INPUT_INVALID'});
    await assert.rejects(confirm({orgId:'foreign'}),{code:'YOUTUBE_SCOPE_MISMATCH'});
    await assert.rejects(confirm({jobKey:'f'.repeat(32)}),{code:'YOUTUBE_BINDING_CONFLICT'});
    assert.equal((await confirm()).resolved,true);assert.equal((await confirm()).resolved,false);
    assert.deepEqual((await run('ListYouTubeHandleJobs',{orgId})).jobs,[]);
    const [coach]=(await f.db.collection('plaza_coaches').where({id:coachId}).get()).data;
    assert.equal(coach.bio,'original');assert.equal(coach.revision,5);
    assert.deepEqual(coach.externalLinks,[{platform:'douyin',url:'https://example.test/douyin'},{platform:'youtube',url:channelUrl,displayName:'展示账号'}]);
    const manifest=await run('GetYouTubeCollectorManifest',{orgId});
    assert.equal(manifest.supportsHandleResolution,true);
    const config=manifest.configs.find(c=>c.coachId===coachId);
    assert.equal(config.channelId,channelId);assert.deepEqual(config.scopes,videos);assert.deepEqual(config.authorizedNew,none);
    assert.equal(config.appHistoryGrant.videos,false);
    assert.equal(manifest.total,0);
});

test('handle resolution rejects changed or ambiguous bindings and serializes competing aliases on one stable channel',async()=>{
    const f=await fixture(),orgId='isolated',channelId='UC'+'k'.repeat(22);
    const jobs=async()=>(await f.call('ListYouTubeHandleJobs',{orgId},f.worker)).jobs;
    const resolve=(job,id=channelId)=>f.call('ResolveYouTubeHandle',{orgId,...job,verifiedHandle:job.handle,channelId:id,
        channelUrl:'https://www.youtube.com/channel/'+id},f.worker);
    await f.coach('c1','first','@Case');
    const [stale]=await jobs();
    await f.coach('c1','first','@Changed');
    await assert.rejects(resolve(stale),{code:'YOUTUBE_BINDING_CONFLICT'});
    await f.coach('c2','second','https://www.youtube.com/@CHANGED');
    const duplicate=(await jobs()).find(j=>j.coachId==='first');
    await assert.rejects(resolve(duplicate),{code:'YOUTUBE_BINDING_CONFLICT'});
    await f.coach('c2','second','@otherAlias');
    const next=await jobs();
    await assert.rejects(resolve(next[0],'UCbbbbbbbbbbbbbbbbbbbbbb'),{code:'YOUTUBE_BINDING_CONFLICT'});
    const results=await Promise.allSettled(next.map(j=>resolve(j)));
    assert.equal(results.filter(r=>r.status==='fulfilled'&&r.value.resolved).length,1);
    assert.equal(results.filter(r=>r.status==='rejected'&&r.reason.code==='YOUTUBE_BINDING_CONFLICT').length,1);
    const [pending]=await jobs();
    await f.db.collection('plaza_coaches').doc(pending.coachId==='first'?'c1':'c2').update({deleted:true});
    await assert.rejects(resolve(pending),{code:'YOUTUBE_BINDING_CONFLICT'});
});

test('rechecking the same verified coach keeps its explicit settings; a new alias cannot revive an unverified historical grant',async()=>{
    const f=await fixture(),orgId='isolated',id='UC'+'j'.repeat(22),owner={...f.manager,role:'owner'};
    const jobs=async()=>(await f.call('ListYouTubeHandleJobs',{orgId},f.worker)).jobs;
    const resolve=(job,channelId=id)=>f.call('ResolveYouTubeHandle',{orgId,...job,verifiedHandle:job.handle,channelId,
        channelUrl:'https://www.youtube.com/channel/'+channelId},f.worker);
    const app={...videos,evidence:'explicit coach agreement',includeFuture:true};
    const save=(coachId,expectedRevision)=>f.call('SaveYouTubeChannelConfig',{coachId,scopes:videos,authorizedNew:none,appHistoryGrant:app,expectedRevision},owner);
    await f.coach('new','accepted','@Favorite');
    await resolve((await jobs())[0]);
    const ref=f.db.collection('plaza_coaches').doc('new');
    assert.equal((await ref.get()).data[0].revision,1);
    await save('accepted',0);
    await ref.update({externalLinks:[{platform:'youtube',url:'https://m.youtube.com/@favorite/videos'}]});
    await resolve((await jobs())[0]);
    assert.equal((await ref.get()).data[0].revision,2);
    const config=(await f.call('GetYouTubeChannelConfig',{coachId:'accepted'})).config;
    assert.equal(config.revision,1);assert.deepEqual(config.appHistoryGrant,app);
    await save(coachId,0);
    await f.coach('ca',coachId,'@differentEntry');
    await assert.rejects(resolve((await jobs())[0],channelId),{code:'YOUTUBE_BINDING_CONFLICT'});
    assert.equal((await f.db.collection('plaza_coaches').doc('ca').get()).data[0].externalLinks[0].url,'@differentEntry');
});

test('avatar fill validates an image and rechecks the binding and manual avatar after storage',async()=>{
    const f=await fixture(),orgId='isolated';
    const png='iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+nmT8AAAAASUVORK5CYII=';
    const params={orgId,coachId,channelId,sourceUrl:'https://yt3.googleusercontent.com/ytc/photo',imageBase64:png};
    const ref=f.db.collection('plaza_coaches').doc('ca'),url='https://example.test/avatar.png';
    let calls=0,race;
    const api=f.make(orgId,async image=>{
        calls++;assert.equal(image.ext,'png');assert.equal(image.bytes.toString('base64'),png);
        if(race)await race();
        return url;
    });
    const fill=(p={})=>api.handle('FillYouTubeAvatar',{...params,...p},f.worker);
    await assert.rejects(fill({sourceUrl:'https://example.test/avatar.jpg'}),{code:'YOUTUBE_AVATAR_INVALID'});
    await assert.rejects(fill({imageBase64:Buffer.from('not an image').toString('base64')}),{code:'YOUTUBE_AVATAR_INVALID'});
    await assert.rejects(fill({channelId:channelId.slice(0,-1)+'x'}),{code:'YOUTUBE_BINDING_CONFLICT'});
    assert.equal(calls,0);
    race=()=>ref.update({avatarURL:'manual'});
    assert.equal((await fill()).filled,false);
    assert.equal((await ref.get()).data[0].avatarURL,'manual');
    await ref.update({avatarURL:''});
    race=()=>ref.update({externalLinks:[]});
    await assert.rejects(fill(),{code:'YOUTUBE_BINDING_CONFLICT'});
    await f.coach('ca',coachId,'https://www.youtube.com/@FixtureDriver',{bio:'previous'});
    race=()=>ref.update({bio:'edited during upload'});
    assert.equal((await fill()).filled,true);
    const saved=(await ref.get()).data[0];
    assert.equal(saved.avatarURL,url);assert.equal(saved.bio,'edited during upload');
    assert.equal((await fill()).filled,false);
    assert.equal(calls,3);
});
test('a new canonical stable channel appears in the collector manifest without changing a hardcoded registry',async()=>{
    const f=await fixture(),id='UC'+'k'.repeat(22);
    await f.coach('third','third','https://www.youtube.com/channel/'+id);
    const result=await f.call('SaveYouTubeChannelConfig',{coachId:'third',scopes:videos,authorizedNew:videos,expectedRevision:0,categoryId:'driver'});
    assert.equal(result.config.channelId,id);
    assert.equal((await f.manifest()).configs[0].channelUrl,'https://www.youtube.com/channel/'+id);
});

test('a production coach binding immediately enables discovery only and explicit scopes survive future polls',async()=>{
    const f=await fixture(),id='UC'+'n'.repeat(22),coach='new-coach',runId='2026-12-22';
    const api=f.make('isolated',null,{discoverLinkedChannels:true,existingSource:async()=>false,catalogDemand:async()=>({runId,remaining:1})});
    const manifest=()=>api.handle('GetYouTubeCollectorManifest',{supportsCatalogSampling:true,supportsChannelSequence:true},f.worker);
    const grant=()=>f.db.runTransaction(tx=>api.authorizedVideo(tx,{channelId:id,sourceVideoId}));
    await f.coach('new',coach,'https://www.youtube.com/channel/'+id);
    const linked=await manifest(),defaults=linked.configs.find(c=>c.channelId===id);
    assert.equal(defaults.coachId,coach);
    assert.deepEqual(defaults.scopes,videos);
    assert.deepEqual(defaults.authorizedNew,none);
    assert.equal(defaults.appHistoryGrant.videos,false);
    assert.equal((await f.db.collection(YOUTUBE_COLLECTIONS.CONFIG).where({}).count()).total,0);
    assert.ok(f.db.queries.filter(q=>q.name==='plaza_coaches').every(q=>q.filter.externalLinks||q.filter.id));
    const pick=await api.handle('ConfirmYouTubeDiscovery',{selection:'catalog',channelId:id,sourceVideoId,kind:'videos',
        catalogOrder:'channel_sequence',supportsCatalogSampling:true,supportsChannelSequence:true,configRevision:0,runId,title:'New lesson'},f.worker);
    assert.equal(pick.task.state,'awaiting_rights');
    await assert.rejects(grant,{code:'YOUTUBE_NOT_AUTHORIZED'});
    await api.handle('SaveYouTubeChannelConfig',{coachId:coach,expectedRevision:0,scopes:none,authorizedNew:none},f.manager);
    assert.deepEqual((await manifest()).configs.find(c=>c.channelId===id).scopes,none);
    await f.coach('second','other','https://www.youtube.com/channel/'+id);
    assert.ok(!(await manifest()).configs.some(c=>c.channelId===id));
    await assert.rejects(grant,{code:'YOUTUBE_BINDING_CONFLICT'});
    await f.coach('new',coach,'https://www.youtube.com/channel/UC'+'m'.repeat(22));
    const relinked=await manifest();
    assert.ok(!relinked.configs.some(c=>c.channelId===id));
    assert.equal(relinked.configs.find(c=>c.coachId===coach).channelId,'UC'+'m'.repeat(22));
    assert.equal(relinked.total,0);
});

test('periodic discovery honors independent scope and rights, revocation and explicit historical opt-in',async()=>{
    const f=await fixture();
    const saved=await f.save(both,videos,0);
    assert.equal(saved.config.revision,1);
    assert.equal((await f.save(both,videos,0)).config.revision,1);
    const h=await f.call('SaveYouTubeChannelConfig',{coachId:'fixture-swing',scopes:none,authorizedNew:none,expectedRevision:0});
    assert.deepEqual(h.config.scopes,none);
    assert.equal((await f.discover(1)).task.selection,'new');
    const shorts={sourceVideoId:'aaaaaaaaaaa',kind:'shorts'};
    assert.equal((await f.discover(1,shorts)).task.state,'awaiting_rights');
    await f.save(both,none,1);
    await assert.rejects(f.grant(),{code:'YOUTUBE_NOT_AUTHORIZED'});
    await f.save(both,both,2);
    await assert.rejects(f.grant(),{code:'YOUTUBE_NOT_AUTHORIZED'});
    assert.equal((await f.discover(3,shorts)).task.state,'awaiting_rights');
    assert.equal((await f.select(shorts)).task.state,'authorized');
    const pages=await Promise.all([f.manifest({page:1,pageSize:1}),f.manifest({page:2,pageSize:1})]);
    assert.equal(pages[0].total,2); assert.equal(pages[0].configs.length,2);
    assert.notEqual(pages[0].tasks[0].sourceVideoId,pages[1].tasks[0].sourceVideoId);
    await assert.rejects(f.discover(1,{sourceVideoId:'bbbbbbbbbbb'}),{code:'EDIT_CONFLICT'});
    await assert.rejects(f.save(videos,videos,0),{code:'EDIT_CONFLICT'});
    await f.save(none,none,3);
    await assert.rejects(f.discover(4,{sourceVideoId:'bbbbbbbbbbb'}),{code:'YOUTUBE_SCOPE_DISABLED'});
});

test('requires deployment scope, role, known coach links, valid real category and immutable work ownership',async()=>{
    const f=await fixture();
    await assert.rejects(f.make('').handle('SelectYouTubeVideo',{coachId,...sample},f.manager),{code:'YOUTUBE_DISABLED'});
    await assert.rejects(f.call('SelectYouTubeVideo',{coachId,...sample,orgId:'other'}),{code:'YOUTUBE_SCOPE_MISMATCH'});
    await assert.rejects(f.call('SaveYouTubeChannelConfig',{coachId},f.worker),{code:'STAFF_FORBIDDEN'});
    await assert.rejects(f.call('GetYouTubeCollectorManifest',{},f.manager),{code:'STAFF_FORBIDDEN'});
    await assert.rejects(f.save(none,videos,0),{code:'YOUTUBE_INPUT_INVALID'});
    for(const id of ['golf','missing','orphan']) await assert.rejects(f.save(videos,videos,0,id),{code:'CATEGORY_REQUIRED'});
    await f.select();
    assert.equal((await f.make('separate').handle('GetYouTubeCollectorManifest',{},f.worker)).total,0);
    await assert.rejects(f.select({coachId:'fixture-swing'}),{code:'YOUTUBE_SOURCE_CONFLICT'});
    await f.coach('duplicate','someone','https://www.youtube.com/@FixtureDriver');
    await assert.rejects(f.select({coachId:'someone'}),{code:'YOUTUBE_BINDING_CONFLICT'});
    await f.coach('cc','foreign','https://www.youtube.com/@FixtureDriver',{orgId:'other'});
    await assert.rejects(f.select({coachId:'foreign'}),{code:'YOUTUBE_COACH_INVALID'});
    await f.coach('ca',coachId,'https://youtube.com.invalid/@FixtureDriver');
    await assert.rejects(f.discover(0),{code:'YOUTUBE_CHANNEL_UNSUPPORTED'});
    await assert.rejects(f.grant(),{code:'YOUTUBE_CHANNEL_UNSUPPORTED'});
    await f.call('SelectYouTubeVideo',{coachId:'fixture-swing',kind:'videos',sourceVideoId:'bbbbbbbbbbb'});
    const rest=await f.manifest();
    assert.equal(rest.issues[0].channelId,channelId); assert.equal(rest.total,1);
    assert.equal(rest.tasks[0].coachId,'fixture-swing');
    assert.equal((await f.db.collection(YOUTUBE_COLLECTIONS.TASKS).where({}).count()).total,2);
});
