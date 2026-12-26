'use strict';
process.env.PLAZA_MEDIA_REPAIR_ALLOWLIST_FILE=require.resolve('../testSupport/repair-cohort.fixture.json');
process.env.PLAZA_YOUTUBE_CHANNEL_ALIASES_JSON=JSON.stringify({['UC'+'a'.repeat(22)]:'@FixtureDriver',['UC'+'b'.repeat(22)]:'@FixtureSwing'});

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const { createPlazaTestDatabase } = require('../testSupport/plazaDatabase');
const { createContentStaffService } = require('./contentStaff');
const { createContentWorkbench, COLLECTIONS } = require('./contentWorkbench');
const { isPublicVideo } = require('./publicSource');
const { isEligible } = require('./recommendationPolicy');
const {ENTRIES:REPAIR_ALLOWLIST}=require('./mediaRepairAllowlist');

async function fixture(options={}) {
    let time = Date.UTC(2026,10,26);
    const db = createPlazaTestDatabase();
    const staff = createContentStaffService(db,{now:()=>time,ownerSecret:'owner-test-key'});
    const owner = await staff.issueOwnerSession({ownerSecret:'owner-test-key'});
    for(const role of ['editor','manager'])await staff.createAccount({token:owner.token,username:role,displayName:role,password:'correct-password',role});
    const editor = await staff.login({username:'editor',password:'correct-password'});
    const manager = await staff.login({username:'manager',password:'correct-password'});
    await db.collection('plaza_categories').doc('root').set({id:'swing',name:'挥杆',parentId:''});
    await db.collection('plaza_categories').doc('child').set({id:'slice',name:'右曲球',parentId:'swing'});
    await db.collection('plaza_coaches').doc('coach').set({id:'coach-one',name:'示范教练',tier:'curated',autoFillEnabled:false});
    const mediaInfo = async ({fileId})=>({success:true,mediaInfo:{vodURL:`https://1000000001.vod-qcloud.com/${fileId}.mp4`,coverURL:`https://1000000001.vod-qcloud.com/${fileId}.jpg`,duration:60}});
    const service = createContentWorkbench(db,staff,{now:()=>time,workerKey:'worker-test-key',mediaInfo,uploadSignature:async()=>({success:true,signature:'test'}),...options});
    const call = (name,params={},token=editor.token)=>service.handle(name,params,token);
    const worker = (name,params={})=>call(name,{workerKey:'worker-test-key',...params},null);
    const proofFor=(target,extra={})=>({schemaVersion:1,checkVersion:'media-integrity-v1',status:'verified',scope:'vod',
        sourceId:target.sourceId,vodFileId:target.vodFileId,urlSha256:target.urlSha256,sha256:'a'.repeat(64),fileBytes:12345,
        expectedDuration:target.expectedDuration,decodedDuration:target.expectedDuration||60,containerDuration:target.expectedDuration||60,
        videoFrames:1800,width:1080,height:1920,videoCodec:'h264',audioCodec:'aac',verifiedAt:new Date(time).toISOString(),evidenceSha256:'b'.repeat(64),...extra});
    const importDraft=async(claim,draft)=>{
        const target=await worker('ResolveTaskMedia',{taskId:claim.task.taskId,leaseToken:claim.leaseToken,vodFileId:draft.vodFileId,sourceId:draft.sourceAwemeId,expectedDuration:60});
        return worker('UpdateTask',{taskId:claim.task.taskId,leaseToken:claim.leaseToken,status:'completed',
            checkpoint:{mediaIntegrity:proofFor(target.mediaTarget),verifiedAsset:target.asset},draft:{...draft,vodURL:target.asset.vodURL}});
    };
    const completeMedia=async(youtubePredictionId)=>{
        const claim=await worker('ClaimTask');assert.equal(claim.task.kind,'verify_media');
        const target=await worker('ResolveTaskMedia',{taskId:claim.task.taskId,leaseToken:claim.leaseToken});
        return worker('UpdateTask',{taskId:claim.task.taskId,leaseToken:claim.leaseToken,status:'completed',youtubePredictionId,
            checkpoint:{mediaIntegrity:proofFor(target.mediaTarget),verifiedAsset:target.asset}});
    };
    const rows = async name=>(await db.collection(name).where({}).get()).data;
    const seed = async (videoId,extra={})=>{
        const row={videoId,title:'挥杆示范',vodURL:'https://1000000001.vod-qcloud.com/old.mp4',vodFileId:`file-${videoId}`,
            coachId:'coach-one',categoryId:'slice',parentCategoryId:'swing',isAuthorized:true,
            publishTime:'2026-01-01T00:00:00Z',stats:{likes:2,favorites:3,views:4,comments:5},...extra};
        await db.collection('plaza_videos').doc(videoId).set(row); return row;
    };
    return {db,staff,service,owner,editor,manager,call,worker,rows,seed,proofFor,importDraft,completeMedia,advance:ms=>{time+=ms;},now:()=>time};
}

async function youtubeFixture({enabled=true,requireManagedYouTube=false,coverURL='',linuxDiscoveryKey='',automaticCatalogDiscovery=false,uploadRecovery,requestYoutubeCover}={}) {
    const channelId='UCaaaaaaaaaaaaaaaaaaaaaa', sourceVideoId='FitDriver01', orgId='test-org';
    let context='', bytes=12345;
    const f=await fixture({youtubeOrgId:enabled?orgId:'',requireManagedYouTube,linuxDiscoveryKey,automaticCatalogDiscovery,uploadRecovery,requestYoutubeCover,uploadSignature:async options=>{
        context=options.sourceContext;return {success:true,signature:'test'};
    },mediaInfo:async({fileId})=>({success:true,mediaInfo:{vodURL:'https://1000000001.vod-qcloud.com/'+fileId+'.mp4',
        size:bytes,duration:60,sourceContext:context,coverURL}})});
    await f.staff.createAccount({token:f.owner.token,username:'receiver',displayName:'采集专用',password:'collector-fixture-password',role:'collector'});
    const {token}=await f.staff.login({username:'receiver',password:'collector-fixture-password'});
    await f.db.collection('plaza_coaches').doc('coach').update({externalLinks:[{platform:'youtube',url:'https://www.youtube.com/@FixtureDriver'}]});
    const identity={channelId,sourceVideoId};
    const params={...identity,vodFileId:'test-yt-file',title:'Driver accuracy',sha256:'a'.repeat(64),bytes,seconds:60,categoryId:'slice'};
    const call=(name,p=identity)=>f.call(name,p,token);
    const grant=async(categoryId='slice')=>{
        const off={videos:false,shorts:false};
        const {config}=await f.call('SaveYouTubeChannelConfig',{coachId:'coach-one',expectedRevision:0,scopes:off,authorizedNew:off,categoryId},f.manager.token);
        await f.call('SelectYouTubeVideo',{coachId:'coach-one',sourceVideoId,kind:'videos'},f.manager.token);
        await call('ConfirmYouTubeDiscovery',{...identity,kind:'videos',title:params.title,configRevision:config.revision});
    };
    return {f,call,params,identity,grant,setContext:value=>{context=value;},setBytes:value=>{bytes=value;},setCover:value=>{coverURL=value;}};
}

test('recovery and diagnostic receipts belong only to the selected source and never advance publication',async()=>{
    let searched;
    const {f,call,identity,grant,params}=await youtubeFixture({requireManagedYouTube:true,uploadRecovery:async input=>{
        searched=input;return {status:'found',fileId:'recovered-fixture'};
    }});
    await grant();
    const orgId='test-org',op=(name,p)=>f.call(name,p,f.owner.token);
    await op('SaveDailyPlan',{enabled:true,douyinCount:0,youtubeCount:1,startTime:'00:00',expectedRevision:0});
    await op('RunDailyPlan',{requestId:'fixture-recovery'});
    const proof={...identity,sha256:params.sha256,bytes:params.bytes,seconds:params.seconds};
    await assert.rejects(call('RecoverYouTubeUpload',proof),{code:'DAILY_SLOT_REQUIRED'});
    await call('HeartbeatYouTubeCollector',{orgId,ready:true,scanned:true,available:1});
    assert.equal((await call('ClaimYouTubeDailySlot',{...identity,orgId})).permitted,true);
    const signed=await call('GetYouTubeUploadSignature',identity);
    assert.equal((await call('GetYouTubeDraft',identity)).uploadRecoverySupported,true);
    assert.equal((await call('RecoverYouTubeUpload',proof)).recovery.fileId,'recovered-fixture');
    assert.equal(searched.sourceContext,signed.sourceContext);assert.equal(searched.firstRequestedAt,f.now());
    await assert.rejects(op('RecoverYouTubeUpload',proof),{code:'STAFF_FORBIDDEN'});
    await assert.rejects(call('ReportYouTubeDelivery',{...identity,orgId:'other',phase:'committing',code:'VOD_COMMIT_TIMEOUT',attempts:1,retryAt:f.now()+60000}),{code:'YOUTUBE_SCOPE_MISMATCH'});
    await call('ReportYouTubeDelivery',{...identity,orgId,phase:'committing',code:'VOD_COMMIT_TIMEOUT',attempts:1,retryAt:f.now()+60000});
    const status=await op('GetDailyPlan',{includeItems:true});
    assert.equal(status.day.items[0].deliveryReceipt.code,'VOD_COMMIT_TIMEOUT');
    assert.equal(status.day.published.youtube,0);
    assert.equal((await f.rows('plaza_videos')).length,0);
});

test('registered authors have both public catalogs followed automatically without expanding material permissions',async()=>{
    const {f,call,identity}=await youtubeFixture({requireManagedYouTube:true,automaticCatalogDiscovery:true,linuxDiscoveryKey:'catalog-fixture'});
    const off={videos:false,shorts:false},shorts={videos:false,shorts:true},both={videos:true,shorts:true};
    const orgId='test-org',sourceVideoId='Shorts00001',other={channelId:identity.channelId,sourceVideoId};
    const caps={supportsCatalogSampling:true,supportsChannelSequence:true,supportsEligibleScopes:true,supportsLinuxDiscovery:true};
    const op=(name,p={})=>f.call(name,p,f.owner.token);
    const linux=(name,p={})=>f.call(name,{...p,orgId,discoveryKey:'catalog-fixture',...caps},null);
    await op('SaveYouTubeChannelConfig',{coachId:'coach-one',expectedRevision:0,scopes:off,authorizedNew:off});
    const {config}=await op('GetYouTubeChannelConfig',{coachId:'coach-one'});
    assert.deepEqual(config.scopes,off);
    assert.deepEqual(config.discoveryScopes,both);
    await op('SaveDailyPlan',{enabled:true,douyinCount:0,youtubeCount:1,startTime:'09:00',expectedRevision:0});
    const {execution}=await op('RunDailyPlan',{requestId:'auto-catalog-all'});
    const manifest=await linux('LinuxDiscoveryPlan');
    assert.deepEqual(manifest.configs[0].scopes,both);
    assert.deepEqual(manifest.configs[0].authorizedNew,off);
    const selected=await linux('LinuxDiscoveryItem',{...other,kind:'shorts',title:'Public reference',sourcePublishedBy:f.now()-1000,
        configRevision:1,selection:'catalog',catalogOrder:'channel_sequence',runId:execution.runId,catalogScopeKey:manifest.catalogDemand.scopeKey});
    assert.equal(selected.task.state,'awaiting_rights');
    await assert.rejects(call('ClaimYouTubeDailySlot',{orgId,...other}),{code:'YOUTUBE_NOT_AUTHORIZED'});
    await op('SaveYouTubeChannelConfig',{coachId:'coach-one',expectedRevision:1,scopes:shorts,authorizedNew:off,
        appHistoryGrant:{...shorts,includeFuture:false,evidence:'verified synthetic fixture license'}});
    assert.equal((await linux('LinuxDiscoveryPlan')).tasks[0].state,'authorized');
    await call('HeartbeatYouTubeCollector',{orgId,...caps,ready:true,scanned:true,available:1});
    const claimed=await call('ClaimYouTubeDailySlot',{orgId,...other});
    assert.equal(claimed.permitted,true);
    const [stored]=await f.rows('plaza_youtube_tasks');
    assert.equal(stored.historyGrantField,'appHistoryGrant');
    assert.equal(stored.historyGrantProof.evidence,'verified synthetic fixture license');
    await op('SaveYouTubeChannelConfig',{coachId:'coach-one',expectedRevision:2,scopes:off,authorizedNew:off});
    const after=await linux('LinuxDiscoveryPlan');
    assert.deepEqual(after.configs[0].scopes,both);
    assert.equal(after.configs[0].appHistoryGrant.shorts,false);
    assert.equal(after.tasks[0].state,'awaiting_rights');
    await assert.rejects(call('ClaimYouTubeDailySlot',{orgId,...other}),{code:'YOUTUBE_NOT_AUTHORIZED'});
});

test('new author enrollment saves capture preferences before handle resolution without manufacturing a public record',async()=>{
    const orgId='test-org',key='enrollment-fixture',channelId='UC'+'n'.repeat(22),shorts={videos:false,shorts:true};
    const f=await fixture({youtubeOrgId:orgId,linuxDiscoveryKey:key,automaticCatalogDiscovery:true,requireManagedYouTube:true});
    const op=(name,p)=>f.call(name,p,f.owner.token);
    const linux=(name,p={})=>f.call(name,{...p,orgId,discoveryKey:key},null);
    const {coach}=await op('SaveCoach',{coach:{id:'new-channel',name:'New',externalLinks:[{platform:'youtube',url:'https://www.youtube.com/@NewFixture'}],youtubeEnrollment:{captureScopes:shorts}}});
    assert.equal(Object.hasOwn(coach,'youtubeEnrollment'),false);
    const {jobs}=await linux('LinuxDiscoveryHandles'),job=jobs.find(j=>j.coachId==='new-channel');
    assert.ok(job);
    assert.equal((await linux('LinuxDiscoveryResolveHandle',{...job,verifiedHandle:job.handle,channelId,channelUrl:'https://www.youtube.com/channel/'+channelId})).resolved,true);
    const {config}=await op('GetYouTubeChannelConfig',{coachId:'new-channel'});
    assert.deepEqual(config.captureScopes,shorts);
    assert.deepEqual(config.discoveryScopes,shorts);
    assert.equal(config.appHistoryGrant.shorts,false);
    assert.equal((await f.rows('plaza_youtube_channels')).filter(row=>row.recordType==='enrollment').length,0);
    const ownerRecord={captureScopes:shorts,publicRecord:{evidence:'synthetic verifiable channel record',includeFuture:true}};
    const recorded={id:'recorded-channel',name:'Recorded',externalLinks:[{platform:'youtube',url:'https://www.youtube.com/channel/UC'+'r'.repeat(22)}],youtubeEnrollment:ownerRecord};
    await assert.rejects(f.call('SaveCoach',{coach:recorded},f.manager.token),{code:'STAFF_FORBIDDEN'});
    const {coach:saved}=await op('SaveCoach',{coach:recorded});
    assert.equal(Object.hasOwn(saved,'youtubeEnrollment'),false);
    const {config:approved}=await op('GetYouTubeChannelConfig',{coachId:'recorded-channel'});
    assert.deepEqual(approved.discoveryScopes,shorts);
    assert.equal(approved.appHistoryGrant.shorts,true);
    assert.equal(approved.appHistoryGrant.includeFuture,true);
    assert.equal(approved.appHistoryGrant.evidence,ownerRecord.publicRecord.evidence);
    assert.equal((await f.rows('plaza_youtube_tasks')).length,0);
});

test('download isolation frees only a reserved source, keeps the batch history and never releases an upload',async()=>{
    const {f,call,grant,identity}=await youtubeFixture({requireManagedYouTube:true,automaticCatalogDiscovery:true});
    await grant();
    const op=(name,p={})=>f.call(name,p,f.owner.token),orgId='test-org';
    const next={...identity,sourceVideoId:'FitDriver02'};
    await op('SelectYouTubeVideo',{coachId:'coach-one',sourceVideoId:next.sourceVideoId,kind:'videos'});
    await call('ConfirmYouTubeDiscovery',{...next,kind:'videos',title:'Another source',configRevision:1});
    await op('SaveDailyPlan',{enabled:true,douyinCount:0,youtubeCount:1,startTime:'09:00',expectedRevision:0});
    await op('RunDailyPlan',{requestId:'download-isolation'});
    const beat=()=>call('HeartbeatYouTubeCollector',{orgId,ready:true,scanned:true,available:2,supportsDownloadQueue:true});
    const claim=t=>call('ClaimYouTubeDailySlot',{orgId,...t});
    const report=(t,phase)=>call('ReportYouTubeDelivery',{orgId,...t,phase,attempts:0,retryAt:0});
    await beat();
    assert.equal((await claim(identity)).permitted,true);
    assert.deepEqual((await beat()).reservedDownloads,[identity.sourceVideoId]);
    await report(identity,'download_queued');
    await report(identity,'download_submitted');
    await report(identity,'needs_reconcile');
    await report(identity,'needs_reconcile');
    assert.equal((await claim(identity)).permitted,false);
    assert.equal((await claim(next)).permitted,true);
    await report(next,'downloading');
    const items=async()=>(await op('GetDailyPlan',{includeItems:true})).day.items;
    const rows=await items();
    assert.equal(rows.find(r=>r.source===identity.sourceVideoId).downloadIssue,'needs_reconcile');
    assert.equal(rows.find(r=>r.source===next.sourceVideoId).deliveryReceipt.phase,'downloading');
    await call('GetYouTubeUploadSignature',next);
    await report(next,'needs_reconcile');
    assert.equal((await items()).find(r=>r.source===next.sourceVideoId).phase,'uploading');
    assert.deepEqual((await beat()).reservedDownloads,[]);
});

test('a long-reserved YouTube source with no delivery receipt is visible without changing slot ownership',async()=>{
    const {f,call,grant,identity}=await youtubeFixture({requireManagedYouTube:true,automaticCatalogDiscovery:true});
    await grant();
    const op=(name,p={})=>f.call(name,p,f.owner.token),orgId='test-org';
    await op('SaveDailyPlan',{enabled:true,douyinCount:0,youtubeCount:1,startTime:'09:00',expectedRevision:0});
    await op('RunDailyPlan',{requestId:'reserved-diagnostic'});
    await call('HeartbeatYouTubeCollector',{orgId,ready:true,scanned:true,available:1});
    assert.equal((await call('ClaimYouTubeDailySlot',{orgId,...identity})).permitted,true);
    f.advance(61*60000);
    const report=await op('GetDailyPlan',{includeItems:true});
    assert.equal(report.day.items[0].phase,'reserved');
    assert.equal(report.day.items[0].downloadReceiptOverdue,true);
    assert.ok(report.day.items[0].reservedAt);
    assert.equal(report.day.inFlight.youtube,1);
    assert.equal(report.day.stalled.youtube,0);
});

test('Linux imports a requested channel avatar, backs off on failure and preserves a later manual avatar',async()=>{
    const orgId='test-org',key='avatar-fixture',channelId='UC'+'a'.repeat(22);
    let race=false,uploads=0;
    const refId='coach',url='https://fixture.invalid/coach.png';
    const f=await fixture({youtubeOrgId:orgId,linuxDiscoveryKey:key,requireManagedYouTube:true,uploadAvatar:async()=>{
        uploads++;if(race)await f.db.collection('plaza_coaches').doc(refId).update({avatarURL:'https://fixture.invalid/manual.png'});return url;
    }});
    const ref=f.db.collection('plaza_coaches').doc(refId);
    await ref.update({externalLinks:[{platform:'youtube',url:'https://www.youtube.com/channel/'+channelId}]});
    const op=(name,p={})=>f.call(name,p,f.owner.token);
    const linux=(name,p={})=>f.call(name,{...p,orgId,discoveryKey:key},null);
    await assert.rejects(f.call('LinuxClaimAvatar',{orgId,discoveryKey:'wrong'},null),{code:'DISCOVERY_DISABLED'});
    assert.equal((await op('RequestYouTubeAvatar',{coachId:'coach-one'})).state,'queued');
    const first=(await linux('LinuxClaimAvatar')).job;
    assert.equal(first.channelId,channelId);
    assert.equal((await linux('LinuxClaimAvatar')).job,null);
    const failed=await linux('LinuxAvatarFailure',first);
    assert.equal(failed.retryAt,f.now()+60000);
    assert.equal((await linux('LinuxClaimAvatar')).job,null);
    assert.equal((await op('RequestYouTubeAvatar',{coachId:'coach-one'})).state,'queued');
    const second=(await linux('LinuxClaimAvatar')).job;
    assert.notEqual(second.attemptId,first.attemptId);
    const image={sourceUrl:'https://yt3.googleusercontent.com/ytc/photo',imageBase64:'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+nmT8AAAAASUVORK5CYII='};
    await assert.rejects(linux('LinuxFillAvatar',{...first,...image}),{code:'YOUTUBE_AVATAR_STALE'});
    assert.equal((await linux('LinuxFillAvatar',{...second,...image})).filled,true);
    assert.equal((await ref.get()).data[0].avatarURL,url);
    assert.equal((await ref.get()).data[0].avatarImport.state,'completed');
    assert.equal((await op('RequestYouTubeAvatar',{coachId:'coach-one'})).state,'completed');
    assert.equal((await linux('LinuxClaimAvatar')).job,null);
    assert.equal((await f.rows('plaza_youtube_tasks')).length,0);
    await ref.update({avatarURL:''});
    const third=(await linux('LinuxClaimAvatar')).job;
    race=true;
    assert.equal((await linux('LinuxFillAvatar',{...third,...image})).filled,false);
    assert.equal((await ref.get()).data[0].avatarURL,'https://fixture.invalid/manual.png');
    assert.equal(uploads,2);
});

test('verified Linux avatar metadata survives download failure and permits fallback from an authenticated browser',async()=>{
    const orgId='test-org',key='avatar-fixture',channelId='UC'+'a'.repeat(22),url='https://yt3.googleusercontent.com/ytc/photo';
    const imageBase64='iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+nmT8AAAAASUVORK5CYII=';
    const f=await fixture({youtubeOrgId:orgId,linuxDiscoveryKey:key,requireManagedYouTube:true,uploadAvatar:async()=> 'https://fixture.invalid/coach.png'});
    const ref=f.db.collection('plaza_coaches').doc('coach');
    await ref.update({externalLinks:[{platform:'youtube',url:'https://www.youtube.com/channel/'+channelId}]});
    const op=(name,p={})=>f.call(name,p,f.owner.token);
    const linux=(name,p={})=>f.call(name,{...p,orgId,discoveryKey:key},null);
    const request={coachId:'coach-one',channelId,sourceUrl:url,imageBase64};
    await assert.rejects(op('CompleteYouTubeAvatar',request),{code:'YOUTUBE_AVATAR_STALE'});
    const job=(await linux('LinuxClaimAvatar')).job;
    await assert.rejects(linux('LinuxAvatarThumbnail',{...job,thumbnail:{url:'https://example.invalid/img',width:1,height:1}}),{code:'YOUTUBE_AVATAR_INVALID'});
    await linux('LinuxAvatarThumbnail',{...job,thumbnail:{url,width:1,height:1}});
    await linux('LinuxAvatarFailure',job);
    const status=await op('GetYouTubeAvatarImport',{coachId:'coach-one'});
    assert.equal(status.state,'retrying');assert.equal(status.thumbnail.url,url);
    await assert.rejects(op('CompleteYouTubeAvatar',{...request,sourceUrl:url+'2'}),{code:'YOUTUBE_AVATAR_STALE'});
    assert.equal((await op('CompleteYouTubeAvatar',request)).state,'completed');
    assert.equal((await ref.get()).data[0].avatarImport.state,'completed');
    assert.equal((await ref.get()).data[0].avatarURL,'https://fixture.invalid/coach.png');
    assert.equal((await linux('LinuxClaimAvatar')).job,null);
});

test('explicit capture types constrain Linux selection without revoking existing material records or a claimed item',async()=>{
    const {f,call,identity}=await youtubeFixture({requireManagedYouTube:true,automaticCatalogDiscovery:true,linuxDiscoveryKey:'catalog-fixture'});
    const off={videos:false,shorts:false},videos={videos:true,shorts:false},shorts={videos:false,shorts:true},both={videos:true,shorts:true};
    const grant={...both,includeFuture:true,evidence:'synthetic public fixture license'};
    const orgId='test-org',caps={supportsCatalogSampling:true,supportsChannelSequence:true,supportsEligibleScopes:true,supportsLinuxDiscovery:true};
    const op=(name,p={})=>f.call(name,p,f.owner.token);
    const linux=(name,p={})=>f.call(name,{...p,orgId,discoveryKey:'catalog-fixture',...caps},null);
    const save=(revision,captureScopes,extra={})=>op('SaveYouTubeChannelConfig',{coachId:'coach-one',expectedRevision:revision,scopes:both,authorizedNew:off,captureScopes,...extra});
    const first=await save(0,videos,{appHistoryGrant:grant});
    assert.deepEqual(first.config.discoveryScopes,videos);
    await op('SaveDailyPlan',{enabled:true,douyinCount:0,youtubeCount:2,startTime:'09:00',expectedRevision:0});
    const {execution}=await op('RunDailyPlan',{requestId:'capture-scope-fixture'});
    const manifest=await linux('LinuxDiscoveryPlan');
    assert.deepEqual(manifest.configs[0].scopes,videos);
    const pick=(sourceVideoId,kind)=>linux('LinuxDiscoveryItem',{channelId:identity.channelId,sourceVideoId,kind,title:'Synthetic lesson',configRevision:1,
        selection:'catalog',catalogOrder:'channel_sequence',sourcePublishedBy:f.now()-1000,runId:execution.runId,catalogScopeKey:manifest.catalogDemand.scopeKey});
    await assert.rejects(pick('Shorts00001','shorts'),{code:'YOUTUBE_SCOPE_DISABLED'});
    const accepted=await pick(identity.sourceVideoId,'videos');
    assert.equal(accepted.task.state,'authorized');
    await call('HeartbeatYouTubeCollector',{orgId,...caps,ready:true,scanned:true,available:1});
    assert.equal((await call('ClaimYouTubeDailySlot',{orgId,...identity})).permitted,true);
    const updated=await save(1,shorts);
    assert.deepEqual(updated.config.discoveryScopes,shorts);
    assert.deepEqual(updated.config.appHistoryGrant,grant);
    assert.deepEqual(updated.config.scopes,both);
    const after=await linux('LinuxDiscoveryPlan');
    assert.deepEqual(after.configs[0].scopes,shorts);
    assert.equal(after.tasks[0].state,'authorized');
    assert.equal((await call('ClaimYouTubeDailySlot',{orgId,...identity})).permitted,true);
    const restored=await save(2,videos);
    assert.deepEqual(restored.config.appHistoryGrant,grant);
    assert.deepEqual(restored.config.discoveryScopes,videos);
});

test('cloud batch discovers history and a later upload without Windows; delivery keeps one FileId and public result per item',async t=>{
    const {scanOnce}=await import('../../collectors/linux/discovery.mjs');
    const fs=require('node:fs'),path=require('node:path');
    const home=fs.mkdtempSync(path.join(require('node:os').tmpdir(),'plaza-discovery-test-'));
    t.after(()=>fs.rmSync(home,{recursive:true,force:true}));
    const orgId='test-org',discoveryKey='test-discovery',flags={videos:true,shorts:false};
    const {f,call,params,identity}=await youtubeFixture({coverURL:'https://example.invalid/cover.jpg',linuxDiscoveryKey:discoveryKey});
    const op=(name,p)=>f.call(name,p,f.owner.token);
    const linux=(name,p)=>f.call(({GetYouTubeCollectorManifest:'LinuxDiscoveryPlan',ConfirmYouTubeDiscovery:'LinuxDiscoveryItem',Report:'LinuxDiscoveryReport'})[name],{...p,orgId,discoveryKey},null);
    const caps={supportsCatalogSampling:true,supportsChannelSequence:true,supportsEligibleScopes:true,supportsLinuxDiscovery:true};
    await assert.rejects(f.call('LinuxDiscoveryPlan',{orgId,discoveryKey:'other'},null),{code:'DISCOVERY_DISABLED'});
    await assert.rejects(f.call('LinuxDiscoveryPlan',{orgId:'other',discoveryKey},null),{code:'DISCOVERY_DISABLED'});
    await f.db.collection('plaza_coaches').doc('new-coach').set({id:'new-coach',orgId,externalLinks:[{platform:'youtube',url:'https://www.youtube.com/@NewFixture'}]});
    const [job]=(await f.call('LinuxDiscoveryHandles',{orgId,discoveryKey},null)).jobs;
    assert.equal(job.coachId,'new-coach');
    assert.deepEqual((await call('ListYouTubeHandleJobs',{orgId})).jobs,[]);
    const newChannel='UC'+'c'.repeat(22),binding={...job,orgId,discoveryKey,verifiedHandle:job.handle,
        channelId:newChannel,channelUrl:'https://www.youtube.com/channel/'+newChannel};
    assert.equal((await f.call('LinuxDiscoveryResolveHandle',binding,null)).resolved,true);
    assert.equal((await f.call('LinuxDiscoveryResolveHandle',binding,null)).resolved,false);
    await op('SaveYouTubeChannelConfig',{coachId:'coach-one',expectedRevision:0,scopes:flags,authorizedNew:{videos:false,shorts:false},categoryId:'slice',
        appHistoryGrant:{...flags,includeFuture:true,evidence:'fixture channel'}});
    await op('SaveDailyPlan',{enabled:true,douyinCount:0,youtubeCount:2,startTime:'09:00',expectedRevision:0});
    const uploads=['History0001'];
    const config={orgId,environment:'production',origin:'https://fixture.invalid',bindingId:'linux'};
    const publicApp=require('./contentQuestions').createContentQuestions(f.db);
    for(const id of ['History0001','NewVideo001']){
        if(!uploads.includes(id))uploads.unshift(id);
        f.advance(13*60000);
        const {execution}=await op('RunDailyPlan',{mode:'independent',requestId:'fixture-'+id,douyinCount:0,youtubeCount:1});
        const source={channelId:identity.channelId,sourceVideoId:id};
        await assert.rejects(scanOnce({home,config,call:linux,collect:()=>{throw Error('offline fixture')}}),/offline fixture/);
        const failed=await op('GetDailyPlan',{});
        assert.equal(failed.discoveryReport.state,'failed');assert.equal(failed.discoveryReport.runId,execution.runId);
        assert.equal(failed.windowsOnline,false);assert.equal(failed.manualRun.catalogSelected,0);
        const report=await scanOnce({home,config,call:linux,readEntries:function*(_r,c,k){
            for(const item of uploads)yield {id:item,channelId:c.channelId,kind:k};
            return true;
        },readMetadata:item=>({title:item.id,sourcePublishedBy:f.now()-1000})});
        assert.equal(report.state,'selected');assert.equal(report.runId,execution.runId);
        const status=await op('GetDailyPlan',{});
        assert.equal(status.windowsOnline,false);assert.equal(status.manualRun.catalogSelected,1);
        assert.equal(status.windowsSupportsLinuxDiscovery,null);
        assert.equal(status.manualRun.published.youtube,0);assert.equal(status.discoveryReport.state,'selected');
        const manifest=await call('GetYouTubeCollectorManifest',{orgId,...caps});
        assert.equal(manifest.catalogDemand,null);assert.equal(manifest.tasks.find(t=>t.sourceVideoId===id).discoveryOwner,'linux');
        await assert.rejects(call('ConfirmYouTubeDiscovery',{...source,selection:'catalog',kind:'videos'}),{code:'DISCOVERY_MOVED'});
        await call('HeartbeatYouTubeCollector',{orgId,ready:true,scanned:true,available:1});
        assert.equal((await op('GetDailyPlan',{})).windowsSupportsLinuxDiscovery,false);
        await call('HeartbeatYouTubeCollector',{orgId,...caps,ready:true,scanned:true,available:1});
        assert.equal((await op('GetDailyPlan',{})).windowsSupportsLinuxDiscovery,true);
        assert.equal((await call('ClaimYouTubeDailySlot',{orgId,...source})).permitted,true);
        await call('GetYouTubeUploadSignature',source);
        const media={...params,...source,title:id,vodFileId:'fixture-'+id};
        const draft=await call('CommitYouTubeDraft',media);
        await op('SaveVideo',{videoId:draft.video.videoId,expectedRevision:1,video:{title:id+' edited'}});
        const claim=await f.worker('ClaimTask'),lease={taskId:claim.task.taskId,leaseToken:claim.leaseToken};
        const {mediaTarget,asset}=await f.worker('ResolveTaskMedia',lease);
        const m='fixture',response={httpStatus:200,returnedModel:m},version='classification-v2-reviewed-examples';
        const {prediction}=await f.worker('RecordClassificationPrediction',{prediction:{taskId:lease.taskId,videoId:draft.video.videoId,
            sourceIdentity:'youtube:'+id,assetIdentity:media.vodFileId,title:claim.task.youtubeClassification.title,categoryId:'slice',
            model:m,promptVersion:version+'-youtube-v1',rawResult:JSON.stringify({parentResponse:response,parentRaw:'swing',childResponse:response,childRaw:'slice',promptVersion:version})}});
        await f.worker('UpdateTask',{...lease,status:'completed',youtubePredictionId:prediction.predictionId,
            youtubeQualityReview:{qualityScore:40,qualityStatus:'standard',source:'llm',reason:'fixture'},
            checkpoint:{mediaIntegrity:f.proofFor(mediaTarget),verifiedAsset:asset}});
        const final=await op('GetDailyPlan',{});
        assert.equal(final.manualRun.completed.youtube,1);assert.equal(final.manualRun.published.youtube,1);
        assert.equal(final.day.didRun,false);assert.deepEqual(final.day.goal,{douyin:0,youtube:2});
        const replay=await call('CommitYouTubeDraft',media);assert.equal(replay.duplicate,true);
        const hits=(await publicApp.publicSearchVideos({keyword:id})).videos;
        assert.deepEqual(hits.map(v=>[v.videoId,v.vodFileId,v.title]),[[draft.video.videoId,media.vodFileId,id+' edited']]);
    }
});

test('ordered App grants publish only verified, classified, screened media and keep the original VOD on replay',async()=>{
    const {createContentQuestions}=require('./contentQuestions');
    for(const scenario of ['publish','quality','low score marked standard','revoked','missing cover']){
        const {f,call,params,identity}=await youtubeFixture({coverURL:scenario==='missing cover'?'':'https://example.invalid/cover.jpg'});
        const app=createContentQuestions(f.db);
        const searchApp=async()=>(await app.publicSearchVideos({keyword:params.title})).videos;
        await f.db.collection('plaza_categories').doc('ai-child').set({id:'driver',name:'一号木',parentId:'swing'});
        const op=(name,p)=>f.call(name,p,f.owner.token);
        const flags={videos:true,shorts:false},off={videos:false,shorts:false};
        const config={coachId:'coach-one',expectedRevision:0,scopes:flags,authorizedNew:off,categoryId:'slice',
            appHistoryGrant:{...flags,evidence:'Fixture approval for catalog reproduction, hosting and automatic public exhibition'}};
        await op('SaveYouTubeChannelConfig',config);
        await op('SaveDailyPlan',{enabled:true,douyinCount:0,youtubeCount:1,startTime:'09:00',expectedRevision:0});
        const {execution}=await op('RunDailyPlan',{requestId:'catalog-app-regression'});
        const {task}=await call('ConfirmYouTubeDiscovery',{...identity,kind:'videos',title:params.title,configRevision:1,
            sourcePublishedBy:f.now()-86400000,runId:execution.runId,supportsCatalogSampling:true,supportsChannelSequence:true,selection:'catalog',catalogOrder:'channel_sequence'});
        assert.equal(task.state,'authorized');
        await call('HeartbeatYouTubeCollector',{orgId:'test-org',supportsCatalogSampling:true,supportsChannelSequence:true,ready:true,scanned:true,available:1});
        assert.equal((await call('ClaimYouTubeDailySlot',{orgId:'test-org',...identity})).permitted,true);
        await call('GetYouTubeUploadSignature');
        const draft=await call('CommitYouTubeDraft',params);
        assert.equal(draft.video.workflowStatus,'pending_review');
        assert.deepEqual(await searchApp(),[]);
        if(scenario==='revoked')await op('SaveYouTubeChannelConfig',{...config,expectedRevision:1,appHistoryGrant:{...off,evidence:''}});
        const claim=await f.worker('ClaimTask');
        assert.equal(claim.task.youtubeClassification.screenForPublication,true);
        const lease={taskId:claim.task.taskId,leaseToken:claim.leaseToken};
        const {mediaTarget,asset}=await f.worker('ResolveTaskMedia',lease);
        const model='offline-fixture-model',promptVersion='classification-v2-reviewed-examples';
        const response={httpStatus:200,returnedModel:model};
        const {prediction}=await f.worker('RecordClassificationPrediction',{prediction:{
            taskId:lease.taskId,videoId:draft.video.videoId,sourceIdentity:'youtube:'+params.sourceVideoId,assetIdentity:params.vodFileId,
            title:claim.task.youtubeClassification.title,categoryId:'driver',model,promptVersion:promptVersion+'-youtube-v1',
            rawResult:JSON.stringify({parentResponse:response,parentRaw:'swing',childResponse:response,childRaw:'driver',promptVersion})
        }});
        const qualityScore=scenario==='quality'||scenario==='low score marked standard'?39:40;
        await f.worker('UpdateTask',{...lease,status:'completed',youtubePredictionId:prediction.predictionId,
            youtubeQualityReview:{qualityScore,qualityStatus:scenario==='quality'?'hidden':'standard',source:'llm',reason:'fixture'},
            checkpoint:{mediaIntegrity:f.proofFor(mediaTarget),verifiedAsset:asset}});
        const replay=await call('CommitYouTubeDraft',params);
        assert.equal(replay.duplicate,true);
        assert.equal(replay.video.vodFileId,params.vodFileId);assert.equal(replay.video.videoId,draft.video.videoId);
        const rows=await f.rows('plaza_videos');
        assert.equal(rows.length,1);
        const [stored]=rows;
        assert.equal(isPublicVideo(stored),scenario==='publish',scenario);
        assert.equal(stored.youtubeClassificationStatus,'ai');
        assert.equal(stored.parentCategoryId,'swing');assert.equal(stored.categoryId,'driver');
        assert.equal(stored.mediaIntegrityStatus,'verified');
        const receipt=(await op('GetDailyPlan',{includeItems:true})).day.items.find(item=>item.source===params.sourceVideoId);
        assert.equal(receipt.publishedAtDelivery,scenario==='publish');
        if(scenario==='quality'||scenario==='low score marked standard'){
            assert.equal(receipt.qualityScore,39);assert.equal(receipt.publicationIssue,'质量初筛未通过');
        }
        const results=await searchApp();
        if(scenario==='publish'){
            assert.equal(stored.qualityReview.qualityScore,40);
            assert.equal(stored.workflowStatus,'published');assert.equal(replay.video.publicationSource,'youtube_catalog');
            assert.equal(results.length,1);assert.equal(results[0].videoId,stored.videoId);
            assert.equal(results[0].vodFileId,params.vodFileId);assert.equal(results[0].categoryId,'driver');
        }else{
            assert.equal(stored.workflowStatus,'pending_review');assert.equal(stored.youtubeImport.privateReviewOnly,true);
            assert.ok(stored.publicationIssue,scenario);assert.deepEqual(results,[]);
        }
    }
});
test('automatic classification retry reuses verified VOD after settlement, preserves quality and honors human edits',async()=>{
    for(const scenario of ['publish','low quality','human edit']){
        const {f,call,identity,params}=await youtubeFixture({automaticCatalogDiscovery:true,coverURL:'https://example.invalid/cover.jpg'});
        const op=(name,p={})=>f.call(name,p,f.owner.token),flags={videos:true,shorts:false},off={videos:false,shorts:false};
        await op('SaveYouTubeChannelConfig',{coachId:'coach-one',expectedRevision:0,scopes:flags,authorizedNew:off,categoryId:'',
            appHistoryGrant:{...flags,evidence:'fixture public grant'}});
        await op('SaveDailyPlan',{enabled:true,douyinCount:0,youtubeCount:1,startTime:'09:00',expectedRevision:0});
        const {execution}=await op('RunDailyPlan',{requestId:'classify-retry-fixture'});
        const source={...identity,kind:'videos',title:params.title,configRevision:1,sourcePublishedBy:f.now()-86400000,
            runId:execution.runId,supportsCatalogSampling:true,supportsChannelSequence:true,selection:'catalog',catalogOrder:'channel_sequence'};
        assert.equal((await call('ConfirmYouTubeDiscovery',source)).task.state,'authorized');
        await call('HeartbeatYouTubeCollector',{orgId:'test-org',ready:true,scanned:true,available:1});
        await call('ClaimYouTubeDailySlot',{orgId:'test-org',...identity});
        await call('GetYouTubeUploadSignature');
        const draft=await call('CommitYouTubeDraft',{...params,categoryId:''});
        const first=await f.worker('ClaimTask'),lease={taskId:first.task.taskId,leaseToken:first.leaseToken};
        const {mediaTarget,asset}=await f.worker('ResolveTaskMedia',lease);
        const score=scenario==='low quality'?25:88;
        await f.worker('UpdateTask',{...lease,status:'completed',youtubeQualityReview:{qualityScore:score,qualityStatus:score<40?'hidden':'premium',source:'llm',reason:'fixture'},
            checkpoint:{mediaIntegrity:f.proofFor(mediaTarget),verifiedAsset:asset}});
        const [before]=await f.rows('plaza_videos');
        assert.equal(before.youtubeClassificationStatus,'needs_review');
        assert.equal(before.mediaIntegrityStatus,'verified');
        assert.equal((await f.worker('ClaimTask')).task,null,'old workers must not claim new task kinds');
        if(scenario==='human edit'){
            await op('SaveVideo',{videoId:draft.video.videoId,expectedRevision:before.revision,video:{categoryId:'slice'}});
            assert.equal((await f.worker('ClaimTask',{workerCapabilities:['youtube_classify_retry_v1']})).task,null);
            const [manual]=await f.rows('plaza_videos');
            assert.equal(manual.youtubeClassificationStatus,'manual');assert.equal(isPublicVideo(manual),false);
            continue;
        }
        f.advance(14*3600000+60000);
        let retry=await f.worker('ClaimTask',{workerCapabilities:['youtube_classify_retry_v1']});
        assert.equal(retry.task.kind,'youtube_classify');
        assert.equal(retry.task.vodFileId,params.vodFileId);
        const ref={taskId:retry.task.taskId,leaseToken:retry.leaseToken};
        const waiting=await f.worker('UpdateTask',{...ref,status:'completed'});
        assert.equal(waiting.task.status,'queued');assert.equal(waiting.task.nextAttemptAt,f.now()+300000);
        assert.equal((await f.worker('ClaimTask',{workerCapabilities:['youtube_classify_retry_v1']})).task,null);
        f.advance(300001);
        retry=await f.worker('ClaimTask',{workerCapabilities:['youtube_classify_retry_v1']});
        assert.equal(retry.task.taskId,ref.taskId);
        const {prediction}=await f.worker('RecordClassificationPrediction',{prediction:{taskId:retry.task.taskId,
            videoId:draft.video.videoId,sourceIdentity:'youtube:'+identity.sourceVideoId,assetIdentity:params.vodFileId,
            categoryId:'slice',model:'fixture',promptVersion:'classification-v3-youtube-leaves'}});
        await f.worker('UpdateTask',{taskId:retry.task.taskId,leaseToken:retry.leaseToken,status:'completed',youtubePredictionId:prediction.predictionId,
            youtubeQualityReview:{qualityScore:99,qualityStatus:'premium',source:'llm'}});
        const [after]=await f.rows('plaza_videos');
        assert.equal(after.categoryId,'slice');assert.equal(after.qualityReview.qualityScore,score);
        assert.deepEqual(after.mediaIntegrity,before.mediaIntegrity);
        assert.equal(after.vodFileId,params.vodFileId);assert.equal(isPublicVideo(after),scenario==='publish');
        if(scenario==='low quality')assert.equal(after.publicationIssue,'质量初筛未通过');
        const freshOwner=await f.staff.issueOwnerSession({ownerSecret:'owner-test-key'});
        const plan=await f.call('GetDailyPlan',{includeItems:true},freshOwner.token);
        assert.equal(plan.day.published.youtube,scenario==='publish'?1:0);
        assert.equal(plan.day.settlement.shortfall,1);
    }
});
test('a late verification, import or classification callback keeps its verified asset private when the scheduled publication budget is full',async t=>{
    for(const last of ['youtube verification','douyin import','youtube classification'])await t.test(last,async()=>{
        const {f,call,identity,params}=await youtubeFixture({automaticCatalogDiscovery:true,coverURL:'https://example.invalid/youtube.jpg'});
        const op=(name,p={})=>f.call(name,p,f.owner.token);
        const videos={videos:true,shorts:false};
        await f.db.collection('plaza_coaches').doc('coach').update({autoFillEnabled:true,externalLinks:[
            {platform:'youtube',url:'https://www.youtube.com/channel/'+identity.channelId},
            {platform:'douyin',url:'https://www.douyin.com/user/sec-one'}]});
        await op('SaveYouTubeChannelConfig',{coachId:'coach-one',expectedRevision:0,scopes:videos,authorizedNew:{videos:false,shorts:false},
            categoryId:'',appHistoryGrant:{...videos,evidence:'fixture public grant'}});
        const settings={enabled:true,startTime:'08:00',douyinCount:1,youtubeCount:1};
        await op('SaveDailyPlan',{...settings,expectedRevision:0});
        const beat=(available=1)=>call('HeartbeatYouTubeCollector',{orgId:'test-org',ready:true,scanned:true,available});
        await beat();await f.service.dailyTick();
        const {day}=await op('GetDailyPlan');
        assert.equal(day.completionPolicy,'published_total');
        const douyinSource='123456789';
        const author=await f.worker('ClaimTask');
        assert.equal(author.task.kind,'author');
        await f.worker('UpdateTask',{taskId:author.task.taskId,leaseToken:author.leaseToken,status:'completed',checkpoint:{secUid:'sec-one'},
            enqueueVideos:[{sourceVideoId:douyinSource,videoInfo:{cover_url:'https://example.invalid/douyin.jpg'}}]});
        const douyin=await f.worker('ClaimTask');
        assert.equal(douyin.task.dailyDate,day.date);
        await beat(0);
        const discovery=await call('ConfirmYouTubeDiscovery',{...identity,kind:'videos',title:params.title,configRevision:1,
            runId:day.date,sourcePublishedBy:f.now()-86400000,supportsCatalogSampling:true,supportsChannelSequence:true,selection:'catalog',catalogOrder:'channel_sequence'});
        assert.equal(discovery.task?.state,'authorized',JSON.stringify(discovery));
        await beat();
        assert.equal((await call('ClaimYouTubeDailySlot',{...identity,orgId:'test-org'})).permitted,true);
        await call('GetYouTubeUploadSignature');
        const {video:draft}=await call('CommitYouTubeDraft',{...params,categoryId:''});
        const verification=await f.worker('ClaimTask');
        assert.equal(verification.task.kind,'verify_media');
        const ref={taskId:verification.task.taskId,leaseToken:verification.leaseToken};
        const {mediaTarget,asset}=await f.worker('ResolveTaskMedia',ref);
        const keepYoutube=last==='douyin import';
        // Both media are already being processed when the operator reduces today's target.
        await op('SaveDailyPlan',{...settings,douyinCount:1,youtubeCount:0,expectedRevision:1});
        const finishDouyin=()=>f.importDraft(douyin,{title:'推杆距离练习',sourceAwemeId:douyinSource,vodFileId:'douyin-file',coachId:'coach-one',
            sourceAuthorId:'sec-one',categoryId:'slice',qualityReview:{qualityScore:78,source:'heuristic'}});
        const predictionFor=async taskId=>(await f.worker('RecordClassificationPrediction',{prediction:{taskId,videoId:draft.videoId,
            sourceIdentity:'youtube:'+identity.sourceVideoId,assetIdentity:params.vodFileId,categoryId:'slice',model:'fixture',promptVersion:'classification-v3-youtube-leaves'}})).prediction.predictionId;
        const finishYoutube=async withCategory=>f.worker('UpdateTask',{...ref,status:'completed',
            ...(withCategory?{youtubePredictionId:await predictionFor(ref.taskId)}:{}),
            youtubeQualityReview:{qualityScore:80,qualityStatus:'standard',source:'llm',reason:'fixture'},
            checkpoint:{mediaIntegrity:f.proofFor(mediaTarget),verifiedAsset:asset}});
        let douyinResult;
        if(keepYoutube){
            await finishYoutube(true);
            douyinResult=await finishDouyin();
        }else if(last==='youtube verification'){
            douyinResult=await finishDouyin();
            await finishYoutube(true);
        }else{
            await finishYoutube(false);
            douyinResult=await finishDouyin();
            const retry=await f.worker('ClaimTask',{workerCapabilities:['youtube_classify_retry_v1']});
            assert.equal(retry.task.kind,'youtube_classify');
            await f.worker('UpdateTask',{taskId:retry.task.taskId,leaseToken:retry.leaseToken,status:'completed',youtubePredictionId:await predictionFor(retry.task.taskId)});
        }
        const rows=await f.rows('plaza_videos');
        assert.equal(rows.length,2);
        assert.equal(rows.filter(isPublicVideo).length,1);
        const yt=rows.find(v=>v.videoId===draft.videoId);
        const dy=rows.find(v=>v.videoId===douyinResult.video.videoId);
        assert.equal(isPublicVideo(yt),keepYoutube);assert.equal(isPublicVideo(dy),!keepYoutube);
        assert.equal(yt.vodFileId,params.vodFileId);assert.equal(dy.vodFileId,'douyin-file');
        assert.equal(yt.categoryId,'slice');assert.equal(yt.youtubeClassificationStatus,'ai');
        for(const row of rows)assert.equal(row.mediaIntegrity.status,'verified');
        assert.match(keepYoutube?douyinResult.task.publicationIssue:yt.publicationIssue,/公开名额/);
        const final=(await op('GetDailyPlan')).day;
        assert.deepEqual(final.published,{douyin:keepYoutube?0:1,youtube:keepYoutube?1:0});
        assert.deepEqual(final.completed,{douyin:1,youtube:1});
        assert.equal(final.shortfall,0);
    });
});

test('verified classified YouTube media without a cover waits for automatic VOD cover generation',async()=>{
    let requests=0;
    const {f,call,identity,params,setCover}=await youtubeFixture({automaticCatalogDiscovery:true,
        requestYoutubeCover:async fileId=>{assert.equal(fileId,params.vodFileId);requests++;}});
    const op=(name,p={})=>f.call(name,p,f.owner.token),flags={videos:true,shorts:false},off={videos:false,shorts:false};
    await op('SaveYouTubeChannelConfig',{coachId:'coach-one',expectedRevision:0,scopes:flags,authorizedNew:off,categoryId:'',
        appHistoryGrant:{...flags,evidence:'fixture public grant'}});
    await op('SaveDailyPlan',{enabled:true,douyinCount:0,youtubeCount:1,startTime:'09:00',expectedRevision:0});
    const {execution}=await op('RunDailyPlan',{requestId:'auto-cover-fixture'});
    await call('ConfirmYouTubeDiscovery',{...identity,kind:'videos',title:params.title,configRevision:1,sourcePublishedBy:f.now()-86400000,
        runId:execution.runId,supportsCatalogSampling:true,supportsChannelSequence:true,selection:'catalog',catalogOrder:'channel_sequence'});
    await call('HeartbeatYouTubeCollector',{orgId:'test-org',ready:true,scanned:true,available:1});
    await call('ClaimYouTubeDailySlot',{orgId:'test-org',...identity});await call('GetYouTubeUploadSignature');
    const draft=await call('CommitYouTubeDraft',{...params,categoryId:''});
    const first=await f.worker('ClaimTask'),lease={taskId:first.task.taskId,leaseToken:first.leaseToken};
    const {mediaTarget,asset}=await f.worker('ResolveTaskMedia',lease);
    const {prediction}=await f.worker('RecordClassificationPrediction',{prediction:{taskId:first.task.taskId,videoId:draft.video.videoId,
        sourceIdentity:'youtube:'+identity.sourceVideoId,assetIdentity:params.vodFileId,categoryId:'slice',model:'fixture'}});
    await f.worker('UpdateTask',{...lease,status:'completed',youtubePredictionId:prediction.predictionId,
        youtubeQualityReview:{qualityScore:88,qualityStatus:'premium',source:'llm',reason:'fixture'},checkpoint:{mediaIntegrity:f.proofFor(mediaTarget),verifiedAsset:asset}});
    let retry=await f.worker('ClaimTask',{workerCapabilities:['youtube_classify_retry_v1']});
    assert.equal(retry.task.needsClassification,false);assert.equal(retry.task.needsCover,true);
    const ref={taskId:retry.task.taskId,leaseToken:retry.leaseToken};
    assert.equal((await f.worker('EnsureYouTubeCover',ref)).ready,false);assert.equal(requests,1);
    const waiting=await f.worker('UpdateTask',{...ref,status:'completed'});
    assert.equal(waiting.task.status,'queued');assert.equal(waiting.video.publicationIssue,'等待自动生成封面');
    setCover('https://example.invalid/vod-cover.jpg');
    f.advance(60001);
    retry=await f.worker('ClaimTask',{workerCapabilities:['youtube_classify_retry_v1']});
    const lease2={taskId:retry.task.taskId,leaseToken:retry.leaseToken};
    assert.equal((await f.worker('EnsureYouTubeCover',lease2)).ready,true);
    const final=await f.worker('UpdateTask',{...lease2,status:'completed'});
    assert.equal(isPublicVideo(final.video),true);assert.equal(final.video.coverURL,'https://example.invalid/vod-cover.jpg');
    assert.equal(final.video.qualityReview.qualityScore,88);assert.equal(requests,1);
});
test('catalog sampling is opt-in, run-limited, idempotent and distinct from media authorization',async()=>{
    const {f,identity,call}=await youtubeFixture();
    const collector=(name,p)=>call(name,{orgId:'test-org',...p});
    const op=(name,params={})=>f.call(name,params,f.owner.token);
    const manifest=()=>collector('GetYouTubeCollectorManifest',{supportsCatalogSampling:true,supportsChannelSequence:true});
    const base={kind:'videos',channelId:identity.channelId,title:'Sample of a public channel',configRevision:1,
        supportsCatalogSampling:true,supportsChannelSequence:true,selection:'catalog',catalogOrder:'channel_sequence'};
    const {config}=await op('SaveYouTubeChannelConfig',{coachId:'coach-one',expectedRevision:0,
        scopes:{videos:true,shorts:false},authorizedNew:{videos:true,shorts:false}});
    assert.equal(config.revision,1);
    await op('SaveDailyPlan',{enabled:true,douyinCount:0,youtubeCount:2,startTime:'09:00',expectedRevision:0});
    assert.equal((await manifest()).catalogDemand,null);
    const {execution}=await op('RunDailyPlan',{requestId:'first-public-run'});
    const pick=id=>call('ConfirmYouTubeDiscovery',{...base,runId:execution.runId,sourceVideoId:id});
    await collector('HeartbeatYouTubeCollector',{ready:true,scanned:true,available:1,supportsCatalogSampling:true,supportsChannelSequence:true});
    assert.deepEqual((await manifest()).catalogDemand,{runId:execution.runId,remaining:1});
    await f.seed('already-known',{sourceURL:'https://youtu.be/AlreadyKnow'});
    assert.equal((await pick('AlreadyKnow')).catalogResult,'existing_source');
    const accepted=await pick('CatalogOne1');
    assert.equal(accepted.catalogResult,'accepted');assert.equal(accepted.task.state,'awaiting_rights');
    assert.equal((await pick('CatalogOne1')).catalogResult,'duplicate');
    assert.equal((await pick('CatalogTwo2')).catalogResult,'quota_full');
    assert.equal((await manifest()).total,1);
    assert.equal((await call('GetYouTubeCollectorManifest',{})).total,0);
    assert.equal((await op('GetYouTubeChannelConfig',{coachId:'coach-one'})).tasks[0].selection,'catalog');
    await assert.rejects(collector('ClaimYouTubeDailySlot',{channelId:identity.channelId,sourceVideoId:'CatalogOne1'}),{code:'YOUTUBE_NOT_AUTHORIZED'});
    await assert.rejects(call('GetYouTubeUploadSignature',{channelId:identity.channelId,sourceVideoId:'CatalogOne1'}),{code:'YOUTUBE_NOT_AUTHORIZED'});
    await assert.rejects(op('SelectYouTubeVideo',{coachId:'coach-one',sourceVideoId:'CatalogOne1',kind:'videos'}),{code:'YOUTUBE_RIGHTS_EVIDENCE_REQUIRED'});
    const {day}=await op('GetDailyPlan');
    assert.equal(day.catalogSelected,1);assert.equal(day.completed.youtube,0);assert.equal(day.inFlight.youtube,0);
    await collector('HeartbeatYouTubeCollector',{ready:true,scanned:true,available:0,supportsCatalogSampling:true,supportsChannelSequence:true});
    const parallel=await Promise.all(['CatalogTwo2','CatalogTri3'].map(pick));
    assert.deepEqual(parallel.map(r=>r.catalogResult).sort(),['accepted','quota_full']);
    assert.equal((await manifest()).catalogDemand,null);
});

test('a full reference list can still find eligible works without allowing extra downloads or unbounded references',async()=>{
    const {f,identity,call}=await youtubeFixture({requireManagedYouTube:true});
    const flags={supportsChannelSequence:true,supportsCatalogSampling:true,supportsEligibleScopes:true};
    const none={videos:false,shorts:false},videos={videos:true,shorts:false};
    const eligibleId='UC'+'g'.repeat(22);
    const op=(name,params)=>f.call(name,params,f.owner.token);
    await f.db.collection('plaza_coaches').doc('second').set({id:'second',externalLinks:[{platform:'youtube',url:'https://www.youtube.com/channel/'+eligibleId}]});
    await op('SaveYouTubeChannelConfig',{coachId:'second',expectedRevision:0,authorizedNew:none,scopes:videos,
        appHistoryGrant:{...videos,evidence:'explicit fixture agreement',includeFuture:true}});
    await op('SaveDailyPlan',{enabled:false,douyinCount:0,youtubeCount:1,startTime:'09:00',expectedRevision:0});
    const {execution:{runId}}=await op('RunDailyPlan',{requestId:'independent-rights-budget'});
    const heartbeat=more=>call('HeartbeatYouTubeCollector',{...flags,orgId:'test-org',scanned:true,ready:true,available:0,...more});
    const manifest=()=>call('GetYouTubeCollectorManifest',flags);
    const pick=(channelId,sourceVideoId,revision,scopeKey)=>call('ConfirmYouTubeDiscovery',{...flags,runId,selection:'catalog',catalogOrder:'channel_sequence',
        kind:'videos',title:'Lesson',channelId,sourceVideoId,configRevision:revision,catalogScopeKey:scopeKey});
    await heartbeat({});
    const initial=(await manifest()).catalogDemand;
    assert.equal(initial.eligibleScopes,undefined);
    assert.equal((await pick(identity.channelId,'Waiting0001',0,initial.scopeKey)).task.state,'awaiting_rights');
    await f.service.dailyTick();
    const filtered=(await manifest()).catalogDemand;
    assert.deepEqual(filtered.eligibleScopes,{[eligibleId]:videos});
    assert.equal(filtered.remaining,1);
    assert.notEqual(filtered.scopeKey,initial.scopeKey);
    await heartbeat({catalogExhaustedRunId:runId,catalogExhaustedScopeKey:initial.scopeKey});
    assert.equal((await pick(identity.channelId,'Waiting0002',0,filtered.scopeKey)).catalogResult,'outside_grant');
    assert.equal((await manifest()).total,1);
    assert.equal((await pick(eligibleId,'Allowed0001',1,initial.scopeKey)).catalogResult,'quota_full');
    assert.equal((await pick(eligibleId,'Allowed0001',1,filtered.scopeKey)).task.state,'authorized');
    assert.equal((await manifest()).catalogDemand,null);
    assert.equal((await pick(eligibleId,'Allowed0002',1,filtered.scopeKey)).catalogResult,'quota_full');
    assert.equal((await manifest()).total,2);
    assert.equal((await op('GetDailyPlan',{})).manualRun.completed.youtube,0);
    const before=await f.rows(COLLECTIONS.STATE);
    const detailed=await op('GetDailyPlan',{includeItems:true});
    assert.equal(detailed.itemsStatus,'available');
    assert.deepEqual(detailed.day.items,[]);
    assert.deepEqual(detailed.manualRun.items.map(i=>[i.source,i.phase,i.taskState]),[
        ['Waiting0001','selected','awaiting_rights'],['Allowed0001','selected','authorized']]);
    assert.equal(detailed.manualRun.items[0].publishedAtDelivery,null);
    assert.equal(Object.hasOwn(detailed.manualRun,'itemRefs'),false);
    assert.deepEqual(await f.rows(COLLECTIONS.STATE),before);
    assert.equal(Object.hasOwn((await op('GetDailyPlan',{})).manualRun,'items'),false);
});

test('an exhausted scheduled catalog checks for new releases at the next five-minute scan',async()=>{
    const {f,call}=await youtubeFixture({requireManagedYouTube:true});
    const flags={supportsCatalogSampling:true,supportsChannelSequence:true,supportsEligibleScopes:true};
    const heartbeat=more=>call('HeartbeatYouTubeCollector',{orgId:'test-org',ready:true,scanned:true,available:0,...flags,...more});
    const demand=async()=>(await call('GetYouTubeCollectorManifest',flags)).catalogDemand;
    await f.call('SaveDailyPlan',{enabled:true,douyinCount:0,youtubeCount:1,startTime:'08:00',expectedRevision:0},f.owner.token);
    await heartbeat({});
    await f.service.dailyTick();
    const original=await demand();
    assert.match(original.runId,/^\d{4}-\d\d-\d\d$/);
    await heartbeat({catalogExhaustedRunId:original.runId,catalogExhaustedScopeKey:original.scopeKey});
    f.advance(299999);
    assert.equal(await demand(),null);
    f.advance(1);
    const next=await demand();
    assert.equal(next.runId,original.runId);
    assert.notEqual(next.scopeKey,original.scopeKey);
    await heartbeat({catalogExhaustedRunId:original.runId,catalogExhaustedScopeKey:original.scopeKey});
    assert.deepEqual(await demand(),next);
});

test('revoking a catalog grant frees only unstarted work and keeps the source and started upload receipts',async()=>{
    const flags={supportsCatalogSampling:true,supportsChannelSequence:true,supportsEligibleScopes:true};
    const none={videos:false,shorts:false},videos={videos:true,shorts:false};
    const app={...videos,includeFuture:true,evidence:'fixture channel grant'};
    for(const stage of ['selected','reserved','uploading','checking']) {
        const {f,identity,call,params}=await youtubeFixture({requireManagedYouTube:true});
        const other='UC'+'g'.repeat(22),original='Accepted001';
        const op=(n,v)=>f.call(n,v,f.owner.token);
        const beat=available=>call('HeartbeatYouTubeCollector',{orgId:'test-org',ready:true,scanned:true,available,...flags});
        const demand=async()=>(await call('GetYouTubeCollectorManifest',flags)).catalogDemand;
        const use=(coachId,expectedRevision,appHistoryGrant)=>op('SaveYouTubeChannelConfig',{coachId,expectedRevision,scopes:videos,authorizedNew:none,categoryId:'slice',appHistoryGrant});
        await f.db.collection('plaza_coaches').doc('second').set({id:'second',externalLinks:[{platform:'youtube',url:'https://www.youtube.com/channel/'+other}]});
        await use('coach-one',0,app);await use('second',0,app);
        await op('SaveDailyPlan',{enabled:false,douyinCount:0,youtubeCount:1,startTime:'08:00',expectedRevision:0});
        const {execution:{runId}}=await op('RunDailyPlan',{requestId:'revoke-at-'+stage});
        const pick=(channelId,sourceVideoId,scopeKey)=>call('ConfirmYouTubeDiscovery',{...flags,channelId,sourceVideoId,runId,selection:'catalog',
            catalogOrder:'channel_sequence',configRevision:1,kind:'videos',title:'Test lesson',catalogScopeKey:scopeKey});
        await beat(0);await pick(identity.channelId,original,(await demand()).scopeKey);
        const lease={orgId:'test-org',channelId:identity.channelId,sourceVideoId:original};
        if(stage!=='selected'){await beat(1);assert.equal((await call('ClaimYouTubeDailySlot',lease)).day,runId);}
        const started=stage==='uploading'||stage==='checking';
        if(started)await call('GetYouTubeUploadSignature',lease);
        if(stage==='checking')await call('CommitYouTubeDraft',{...params,...lease});
        await use('coach-one',1,{...none,evidence:''});
        f.advance(1);await beat(0);await f.service.dailyTick();
        const remaining=await demand(),manual=(await op('GetDailyPlan',{})).manualRun;
        assert.equal(manual.state,'running',stage);assert.equal(manual.completed.youtube,0,stage);
        assert.equal(manual.inFlight.youtube,started?1:0,stage);
        assert.equal(manual.catalogSelected,1);
        const config=await op('GetYouTubeChannelConfig',{coachId:'coach-one'});
        assert.equal(config.tasks[0].state,stage==='checking'?'draft_created':'awaiting_rights');
        if(stage!=='checking')await assert.rejects(call('GetYouTubeUploadSignature',lease),{code:'YOUTUBE_NOT_AUTHORIZED'});
        if(started) {
            assert.equal(remaining,null);
            assert.ok((await f.rows(COLLECTIONS.STATE)).some(r=>r.source===original && r.date===runId));
            if(stage==='checking'){
                await f.completeMedia();
                const completed=(await op('GetDailyPlan',{})).manualRun;
                assert.equal(completed.completed.youtube,1);
                assert.equal(completed.state,'completed');
                assert.equal(isPublicVideo((await f.rows('plaza_videos'))[0]),false);
            }
        }else{
            assert.deepEqual(remaining.eligibleScopes,{[other]:videos});
            assert.equal((await pick(other,'Allowed0001',remaining.scopeKey)).task.state,'authorized');
        }
    }
});

test('five-minute Windows polls share scheduled and independent catalog work without double spending either run',async()=>{
    const {f,call}=await youtubeFixture({requireManagedYouTube:true});
    const flags={supportsCatalogSampling:true,supportsChannelSequence:true,supportsEligibleScopes:true};
    const op=(n,v)=>f.call(n,v,f.owner.token);
    const heartbeat=more=>call('HeartbeatYouTubeCollector',{orgId:'test-org',ready:true,scanned:true,available:0,...flags,...more});
    const demand=async()=>(await call('GetYouTubeCollectorManifest',flags)).catalogDemand;
    const plan={douyinCount:0,youtubeCount:1,startTime:'08:00'};
    await op('SaveDailyPlan',{...plan,enabled:false,expectedRevision:0});
    const {execution:{runId:manual}}=await op('RunDailyPlan',{requestId:'previous-night-manual'});
    await heartbeat({});
    await op('SaveDailyPlan',{...plan,enabled:true,expectedRevision:1});await f.service.dailyTick();
    const first=await demand();
    assert.match(first.runId,/^\d{4}-\d\d-\d\d$/);
    assert.deepEqual(await demand(),first);
    await heartbeat({catalogExhaustedRunId:first.runId,catalogExhaustedScopeKey:first.scopeKey});
    f.advance(300001);await heartbeat({});await f.service.dailyTick();
    const second=await demand();
    assert.equal(second.runId,manual);assert.deepEqual(await demand(),second);
    await heartbeat({catalogExhaustedRunId:manual,catalogExhaustedScopeKey:second.scopeKey});
    await f.service.dailyTick();
    assert.equal((await op('GetDailyPlan',{})).manualRun.state,'exhausted');
    assert.equal((await demand()).runId,first.runId);
});

test('an active independent batch owns its selected title even when the scheduled day still has room',async()=>{
    const {f,identity,call}=await youtubeFixture({requireManagedYouTube:true});
    const flags={supportsCatalogSampling:true,supportsChannelSequence:true,supportsEligibleScopes:true};
    const op=(n,v)=>f.call(n,v,f.owner.token), plan={douyinCount:0,youtubeCount:1,startTime:'08:00'};
    const heartbeat=available=>call('HeartbeatYouTubeCollector',{orgId:'test-org',ready:true,scanned:true,available,...flags});
    const demand=async()=>(await call('GetYouTubeCollectorManifest',flags)).catalogDemand;
    const claim=sourceVideoId=>call('ClaimYouTubeDailySlot',{orgId:'test-org',channelId:identity.channelId,sourceVideoId});
    await op('SaveYouTubeChannelConfig',{coachId:'coach-one',expectedRevision:0,scopes:{videos:true,shorts:false},authorizedNew:{videos:false,shorts:false},
        appHistoryGrant:{videos:true,shorts:false,includeFuture:true,evidence:'fixture agreement'}});
    await op('SaveDailyPlan',{...plan,enabled:false,expectedRevision:0});
    const {execution:{runId:manual}}=await op('RunDailyPlan',{requestId:'origin-owns-candidate'});
    await heartbeat(0);
    const d=await demand();
    await call('ConfirmYouTubeDiscovery',{...flags,...identity,sourceVideoId:'ManualWork1',kind:'videos',title:'Selected',
        runId:manual,catalogScopeKey:d.scopeKey,configRevision:1,selection:'catalog',catalogOrder:'channel_sequence'});
    await op('SelectYouTubeVideo',{coachId:'coach-one',sourceVideoId:'CarryOver01',kind:'videos'});
    await call('ConfirmYouTubeDiscovery',{...identity,sourceVideoId:'CarryOver01',kind:'videos',title:'Earlier work',configRevision:1});
    await heartbeat(2);
    assert.equal((await claim('CarryOver01')).day,manual);
    await op('SaveDailyPlan',{...plan,enabled:true,expectedRevision:1});
    await f.service.dailyTick();
    const next=await demand();
    assert.notEqual(next.runId,manual);
    assert.equal(next.remaining,1);
    assert.equal((await claim('ManualWork1')).permitted,false);
    const status=await op('GetDailyPlan',{});
    assert.equal(status.day.inFlight.youtube,0);assert.equal(status.manualRun.inFlight.youtube,1);
});

test('an independent ordered batch keeps newly licensed catalog jobs available for the next Windows scan',async()=>{
    const {f,identity,call}=await youtubeFixture({requireManagedYouTube:true});
    const op=(name,params={})=>f.call(name,params,f.owner.token);
    await op('SaveYouTubeChannelConfig',{coachId:'coach-one',expectedRevision:0,scopes:{videos:true,shorts:false},
        authorizedNew:{videos:false,shorts:false},privateHistoryGrant:{videos:true,shorts:false,evidence:'specific archived channel agreement for private review'}});
    await op('SaveDailyPlan',{enabled:false,douyinCount:0,youtubeCount:2,startTime:'09:00',expectedRevision:0});
    const {execution:{runId}}=await op('RunDailyPlan',{requestId:'ordered-standalone-2'});
    const heartbeat=available=>call('HeartbeatYouTubeCollector',{orgId:'test-org',supportsCatalogSampling:true,supportsChannelSequence:true,ready:true,scanned:true,available});
    const manifest=()=>call('GetYouTubeCollectorManifest',{supportsCatalogSampling:true,supportsChannelSequence:true});
    const confirm=sourceVideoId=>call('ConfirmYouTubeDiscovery',{channelId:identity.channelId,sourceVideoId,kind:'videos',
        title:'In channel order',configRevision:1,supportsCatalogSampling:true,supportsChannelSequence:true,selection:'catalog',catalogOrder:'channel_sequence',
        sourcePublishedBy:f.now()-86400000,runId});
    await heartbeat(0);f.advance(1000);
    assert.equal((await confirm('ArchiveJob1')).task.state,'authorized');
    await heartbeat(1);
    assert.equal((await manifest()).catalogDemand.remaining,1);
    assert.equal((await confirm('ArchiveJob2')).task.state,'authorized');
    assert.equal((await manifest()).catalogDemand,null);
    await f.service.dailyTick();
    assert.equal((await op('GetDailyPlan')).manualRun.state,'running');
    f.advance(1000);
    await heartbeat(2);
    for(const sourceVideoId of ['ArchiveJob1','ArchiveJob2']){
        const reply=await call('ClaimYouTubeDailySlot',{orgId:'test-org',channelId:identity.channelId,sourceVideoId});
        assert.equal(reply.permitted,true);assert.equal(reply.day,runId);
    }
    const {manualRun}=await op('GetDailyPlan');
    assert.equal(manualRun.completed.youtube,0);assert.equal(manualRun.inFlight.youtube,2);
});

test('a fully consumed legacy day draws nothing; an explicit independent catalog batch avoids previous picks',async()=>{
    const {f,identity,call}=await youtubeFixture();
    const op=(n,p={})=>f.call(n,p,f.owner.token);
    const manifest=()=>call('GetYouTubeCollectorManifest',{supportsCatalogSampling:true,supportsChannelSequence:true});
    const pick=(runId,id)=>call('ConfirmYouTubeDiscovery',{channelId:identity.channelId,sourceVideoId:id,
        kind:'videos',title:'Published lesson',configRevision:1,supportsCatalogSampling:true,supportsChannelSequence:true,selection:'catalog',catalogOrder:'channel_sequence',runId});
    await op('SaveYouTubeChannelConfig',{coachId:'coach-one',expectedRevision:0,scopes:{videos:true,shorts:false},
        authorizedNew:{videos:false,shorts:false}});
    await op('SaveDailyPlan',{enabled:true,douyinCount:0,youtubeCount:2,startTime:'09:00',expectedRevision:0});
    const {day}=await op('GetDailyPlan');
    await f.db.collection(COLLECTIONS.STATE).doc('daily_'+day.date).set({recordType:'daily_plan',date:day.date,
        goal:{douyin:0,youtube:2},allocated:{douyin:2,youtube:0},state:'running',startedAt:f.now(),slots:{
            a:{platform:'douyin',source:'101',phase:'verified'},b:{platform:'douyin',source:'102',phase:'verified'}}});
    assert.equal((await manifest()).catalogDemand,null);
    const {execution:{runId}}=await op('RunDailyPlan',{requestId:'explicit-public-batch-1'});
    await call('HeartbeatYouTubeCollector',{orgId:'test-org',supportsCatalogSampling:true,supportsChannelSequence:true,ready:true,scanned:true,available:0});
    await f.service.dailyTick();
    assert.deepEqual((await manifest()).catalogDemand,{runId,remaining:2});
    assert.equal((await pick(runId,'HistoryOne1')).catalogResult,'accepted');
    assert.equal((await pick(runId,'HistoryTwo2')).catalogResult,'accepted');
    await f.service.dailyTick();
    const prior=await op('GetDailyPlan');
    assert.equal(prior.day.legacySubstitutionCount,2);
    assert.equal(prior.manualRun.state,'exhausted');
    assert.equal(prior.manualRun.completed.youtube,0);
    const {execution:next}=await op('RunDailyPlan',{requestId:'explicit-public-batch-2'});
    assert.notEqual(next.runId,runId);
    assert.equal((await pick(next.runId,'HistoryOne1')).catalogResult,'duplicate');
    assert.deepEqual((await manifest()).catalogDemand,{runId:next.runId,remaining:2});
    assert.equal((await pick(runId,'HistoryTri3')).catalogResult,'quota_full');
    await assert.rejects(call('CommitYouTubeDraft',{...identity,sourceVideoId:'HistoryOne1',vodFileId:'test-vod',
        sha256:'a'.repeat(64),bytes:100,seconds:60,title:'History'}),{code:'YOUTUBE_NOT_AUTHORIZED'});
});

test('a catalog-aware station with no channels and no guest can finish an empty standalone discovery',async()=>{
    const {f,call}=await youtubeFixture();
    const op=(name,p={})=>f.call(name,p,f.owner.token);
    await op('SaveDailyPlan',{enabled:false,douyinCount:0,youtubeCount:1,startTime:'09:00',expectedRevision:0});
    const {execution:{runId}}=await op('RunDailyPlan',{requestId:'no-channels-available'});
    const heartbeat=more=>call('HeartbeatYouTubeCollector',{orgId:'test-org',supportsCatalogSampling:true,supportsChannelSequence:true,
        ready:false,scanned:true,available:0,...more});
    await heartbeat({});
    await f.service.dailyTick();
    const manifest=await call('GetYouTubeCollectorManifest',{supportsCatalogSampling:true,supportsChannelSequence:true});
    assert.deepEqual(manifest.configs,[]);assert.equal(manifest.catalogDemand.runId,runId);
    await heartbeat({catalogExhaustedRunId:runId});
    await heartbeat({}); // a second routine contact must not lose the search receipt
    await f.service.dailyTick();
    assert.equal((await op('GetDailyPlan')).manualRun.state,'exhausted');
    assert.equal((await call('GetYouTubeCollectorManifest',{supportsCatalogSampling:true,supportsChannelSequence:true})).catalogDemand,null);
});

test('daily manual run reuses scheduled work, applies live edits and gates both workers on one verified quota',async()=>{
    const {f,grant,call,params,identity}=await youtubeFixture();
    const op=(name,p={})=>f.call(name,p,f.owner.token);
    const channel=identity.channelId;
    await grant();
    await f.db.collection('plaza_coaches').doc('coach').update({autoFillEnabled:true,externalLinks:[
        {platform:'youtube',url:'https://www.youtube.com/channel/'+channel},{platform:'douyin',url:'https://www.douyin.com/user/test'}]});
    const save={enabled:true,total:2,youtubePercent:50,startTime:'10:00',expectedRevision:0};
    await op('SaveDailyPlan',save);
    await call('HeartbeatYouTubeCollector',{orgId:'test-org',ready:true,scanned:true,available:1});
    const runs=await Promise.all([op('RunDailyPlan'),op('RunDailyPlan')]);
    assert.ok(runs.every(x=>x.day.trigger==='manual'));
    assert.equal((await f.rows(COLLECTIONS.TASKS)).filter(t=>t.kind==='author').length,1);
    const claim=()=>call('ClaimYouTubeDailySlot',{...identity,orgId:'test-org'});
    assert.equal((await claim()).permitted,true);
    assert.equal((await claim()).permitted,true);
    await call('GetYouTubeUploadSignature');
    await call('CommitYouTubeDraft',params);
    assert.deepEqual((await op('GetDailyPlan')).day.completed,{douyin:0,youtube:0});
    await f.completeMedia();
    assert.deepEqual((await op('GetDailyPlan')).day.completed,{douyin:0,youtube:1});
    assert.equal((await claim()).reason,'EXISTING_SOURCE');
    const author=await f.worker('ClaimTask');assert.equal(author.task.kind,'author');
    await f.worker('UpdateTask',{taskId:author.task.taskId,leaseToken:author.leaseToken,status:'completed',
        enqueueVideos:[{sourceVideoId:'100001'},{sourceVideoId:'100002'}]});
    const child=await f.worker('ClaimTask');assert.ok(child.task.dailyCandidate);
    assert.equal((await f.worker('ClaimTask')).task,null);
    await op('SaveDailyPlan',{...save,total:3,youtubePercent:33,expectedRevision:1});
    assert.equal((await f.worker('ClaimTask')).task.kind,'video');
    await assert.rejects(op('SaveDailyPlan',save),{code:'EDIT_CONFLICT'});
});
test('22:00 closes pending uploads without counting them or rolling the shortfall into the following day',async()=>{
    const {f,grant,call,params,identity}=await youtubeFixture();await grant();
    let owner=f.owner.token;
    const op=(name,p={})=>f.call(name,p,owner);
    await op('SaveDailyPlan',{enabled:true,total:2,youtubePercent:100,startTime:'08:00',expectedRevision:0});
    await call('HeartbeatYouTubeCollector',{orgId:'test-org',ready:true,scanned:true,available:1});
    await op('RunDailyPlan');
    await call('ClaimYouTubeDailySlot',{...identity,orgId:'test-org'});
    await call('GetYouTubeUploadSignature');
    f.advance(14*3600000);
    owner=(await f.staff.issueOwnerSession({ownerSecret:'owner-test-key'})).token;
    await f.service.dailyTick();
    const closed=(await op('GetDailyPlan')).day;
    assert.equal(closed.state,'settled');assert.equal(closed.shortfall,2);assert.equal(closed.inFlight.youtube,1);
    const afterHours=await op('RunDailyPlan');
    assert.equal(afterHours.manualRun.state,'running');assert.deepEqual(afterHours.day,closed);
    const lateReceiver=await f.staff.login({username:'receiver',password:'collector-fixture-password'});
    await assert.rejects(f.call('GetYouTubeUploadSignature',identity,lateReceiver.token),{code:'DAILY_SLOT_REQUIRED'});
    f.advance(10*3600000);
    owner=(await f.staff.issueOwnerSession({ownerSecret:'owner-test-key'})).token;
    const receiver=await f.staff.login({username:'receiver',password:'collector-fixture-password'});
    await f.call('CommitYouTubeDraft',params,receiver.token);
    await f.completeMedia();
    const next=await op('GetDailyPlan');
    assert.deepEqual(next.day.goal,{douyin:0,youtube:2});
    assert.equal(next.recentDays[0].shortfall,2);
    assert.equal(next.day.completed.youtube,0);
});
test('an offline Windows station keeps its quota; Linux cannot take a legacy queued video or author, and Windows can reconnect',async()=>{
    const {f,grant,call,identity}=await youtubeFixture(),owner=f.owner.token;
    await grant();
    await f.call('SaveDailyPlan',{enabled:true,douyinCount:0,youtubeCount:3,startTime:'09:00',expectedRevision:0},owner);
    for(const kind of ['video','author'])await f.db.collection(COLLECTIONS.TASKS).doc(kind).set({
        kind,taskId:kind,source:'schedule',sourceVideoId:'987654',status:'queued',createdAt:f.now()});
    const day=(await f.call('RunDailyPlan',{},owner)).day;
    assert.deepEqual(day.allocated,{douyin:0,youtube:3});
    assert.equal(day.windowsUnavailableAtStart,true);
    assert.equal((await f.worker('ClaimTask')).task,null);
    assert.equal((await call('ClaimYouTubeDailySlot',{...identity,orgId:'test-org'})).permitted,false);
    await call('HeartbeatYouTubeCollector',{orgId:'test-org',ready:true,scanned:true,available:0});
    assert.equal((await f.worker('ClaimTask')).task,null);
    assert.equal((await call('ClaimYouTubeDailySlot',{...identity,orgId:'test-org'})).permitted,false);
    await call('HeartbeatYouTubeCollector',{orgId:'test-org',ready:true,scanned:true,available:1});
    assert.equal((await call('ClaimYouTubeDailySlot',{...identity,orgId:'test-org'})).permitted,true);
    assert.equal((await f.worker('ClaimTask')).task,null);
    await assert.rejects(f.call('TriggerSchedule',{},owner),{code:'DAILY_PLAN_MANAGED'});
});
test('daily tick honors configured time and fills a missing Douyin slot with an available YouTube source',async()=>{
    const {f,grant,call,identity}=await youtubeFixture();await grant();
    const op=(name,p={})=>f.call(name,p,f.owner.token);
    await op('SaveDailyPlan',{enabled:true,total:2,youtubePercent:50,startTime:'08:05',expectedRevision:0});
    await f.service.dailyTick();
    assert.equal((await op('GetDailyPlan')).day.state,'waiting');
    f.advance(300000);await f.service.dailyTick();
    assert.equal((await op('GetDailyPlan')).day.state,'running');
    await call('HeartbeatYouTubeCollector',{orgId:'test-org',ready:true,scanned:true,available:2});
    await f.service.dailyTick();
    assert.deepEqual((await op('GetDailyPlan')).day.allocated,{douyin:0,youtube:2});
    assert.equal((await call('ClaimYouTubeDailySlot',{...identity,orgId:'test-org'})).permitted,true);
    await f.call('SelectYouTubeVideo',{coachId:'coach-one',sourceVideoId:'AbcDef01234',kind:'videos'},f.manager.token);
    const second={channelId:identity.channelId,sourceVideoId:'AbcDef01234'};
    await call('ConfirmYouTubeDiscovery',{...second,kind:'videos',title:'Second source',configRevision:1});
    assert.equal((await call('ClaimYouTubeDailySlot',{...second,orgId:'test-org'})).permitted,true);
});
test('22:00 shortfall emits one notification for the frozen day across timer retries and restarts',async()=>{
    const mails=[],f=await fixture({sendShortfall:async day=>{mails.push(day);}});
    await f.call('SaveDailyPlan',{enabled:true,total:10,youtubePercent:40,startTime:'08:00',expectedRevision:0},f.owner.token);
    await f.service.dailyTick();f.advance(14*3600000);
    await Promise.all([f.service.dailyTick(),f.service.dailyTick()]);
    await f.service.dailyTick();
    assert.equal(mails.length,1);assert.equal(mails[0].shortfall,10);assert.equal(mails[0].date,'2026-11-26');
});
test('a filled legacy 0+2 day keeps its two real Douyin completions; only an explicit new click starts a separate 0+2 batch',async()=>{
    const {f,grant,call,identity}=await youtubeFixture();await grant();
    const op=(name,p={})=>f.call(name,p,f.owner.token);
    const state=f.db.collection(COLLECTIONS.STATE),date='2026-11-26';
    await state.doc('daily_settings').set({enabled:true,total:2,youtubePercent:100,startTime:'09:00',revision:4});
    await state.doc('daily_'+date).set({recordType:'daily_plan',date,state:'running',startedAt:f.now(),goal:{douyin:0,youtube:2},
        allocated:{douyin:2,youtube:0},scannedCoaches:{},slots:{
            a:{source:'10001',platform:'douyin',phase:'verified'},b:{source:'10002',platform:'douyin',phase:'verified'}}});
    await call('HeartbeatYouTubeCollector',{orgId:'test-org',ready:true,scanned:true,available:2});
    await f.service.dailyTick();
    const initial=await op('GetDailyPlan');
    assert.equal(initial.settings.douyinCount,0);assert.equal(initial.settings.youtubeCount,2);
    assert.equal(initial.day.shortfall,0);assert.equal(initial.day.legacySubstitutionCount,2);
    assert.deepEqual(initial.day.completed,{douyin:2,youtube:0});
    assert.equal(initial.manualRun,null);
    const slot=()=>call('ClaimYouTubeDailySlot',{...identity,orgId:'test-org'});
    assert.equal((await slot()).permitted,false);
    const [first,second]=await Promise.all(['new-strict-click-a','new-strict-click-b'].map(requestId=>op('RunDailyPlan',{requestId})));
    assert.equal(first.execution.kind,'manual');assert.equal(second.execution.runId,first.execution.runId);
    assert.deepEqual(first.manualRun.goal,{douyin:0,youtube:2});
    assert.equal((await slot()).day,first.execution.runId);
    assert.equal((await op('RunDailyPlan',{requestId:'new-strict-click-a'})).execution.runId,first.execution.runId);
    assert.deepEqual((await op('GetDailyPlan')).day,initial.day);
});
test('reducing one strict platform target never offsets a new target for the other platform',async()=>{
    const {f,grant,call,identity}=await youtubeFixture();await grant();
    const op=(name,p={})=>f.call(name,p,f.owner.token);
    const settings={enabled:true,douyinCount:2,youtubeCount:1,startTime:'08:00',expectedRevision:0};
    await op('SaveDailyPlan',settings);
    await op('RunDailyPlan');
    const dayRef=f.db.collection(COLLECTIONS.STATE).doc('daily_2026-11-26');
    await dayRef.update({slots:{a:{platform:'douyin',phase:'verified'},b:{platform:'douyin',phase:'verified'}}});
    const saved=await op('SaveDailyPlan',{...settings,expectedRevision:1,douyinCount:0,youtubeCount:2});
    assert.equal(saved.day.shortfall,2);assert.deepEqual(saved.day.completed,{douyin:2,youtube:0});
    assert.equal((await op('RunDailyPlan',{requestId:'after-strict-edit'})).execution.kind,'daily');
    await call('HeartbeatYouTubeCollector',{orgId:'test-org',ready:true,scanned:true,available:1});
    assert.equal((await call('ClaimYouTubeDailySlot',{orgId:'test-org',...identity})).permitted,true);
    assert.equal((await f.worker('ClaimTask')).task,null);
});
test('count inputs are integer quotas with a shared maximum, and legacy disabled sources stay disabled',async()=>{
    const f=await fixture(),op=(name,p={})=>f.call(name,p,f.owner.token);
    const base={enabled:true,startTime:'09:00',expectedRevision:0};
    for(const [douyinCount,youtubeCount] of [[0,0],[0.5,1],[-1,1],[130,71],[undefined,2],[2,'2']])
        await assert.rejects(op('SaveDailyPlan',{...base,douyinCount,youtubeCount}),{code:'INVALID_DAILY_PLAN'});
    await f.db.collection(COLLECTIONS.STATE).doc('daily_settings').set({...base,total:3,youtubePercent:50,revision:1});
    let config=(await op('GetDailyPlan')).settings;
    assert.equal(config.youtubeCount,2);assert.equal(config.douyinCount,1);
    await f.db.collection('plaza_auto_fill').doc('config').set({enabled:false});
    config=(await op('GetDailyPlan')).settings;assert.equal(config.youtubeCount,2);assert.equal(config.douyinCount,0);
    await f.db.collection(COLLECTIONS.STATE).doc('daily_settings').update({youtubePercent:0});
    await assert.rejects(op('RunDailyPlan'),{code:'DAILY_PLAN_REQUIRED'});
    const exact=await op('SaveDailyPlan',{...base,expectedRevision:1,douyinCount:199,youtubeCount:1});
    assert.equal(exact.settings.total,200);assert.equal(exact.settings.douyinEnabled,true);
});
test('a plan first enabled at 22:00 has no retrospective ledger, fallback or deficit email and starts the following day',async()=>{
    let emails=0;
    const f=await fixture({sendShortfall:async()=>{emails++;}});
    const initial=await f.call('GetDailyPlan',{},f.owner.token);
    assert.equal(initial.runWindowClosed,false);assert.equal(initial.day.didRun,false);
    assert.deepEqual(initial.day.allocated,{douyin:0,youtube:0});assert.equal(initial.day.reason,'');
    f.advance(14*3600000);
    const owner=(await f.staff.issueOwnerSession({ownerSecret:'owner-test-key'})).token;
    const saved=await f.call('SaveDailyPlan',{enabled:true,total:10,youtubePercent:40,startTime:'08:00',expectedRevision:0},owner);
    assert.equal(saved.runWindowClosed,true);assert.equal(saved.day.state,'not_run');assert.equal(saved.day.didRun,false);
    await Promise.all([f.service.dailyTick(),f.service.dailyTick()]);
    assert.equal((await f.rows('plaza_content_state')).some(r=>r.date==='2026-11-26'),false);
    assert.equal(emails,0);
    const independent=await f.call('RunDailyPlan',{},owner);
    assert.equal(independent.execution.kind,'manual');assert.equal(independent.day.state,'not_run');
    f.advance(10*3600000);await f.service.dailyTick();
    const fresh=(await f.staff.issueOwnerSession({ownerSecret:'owner-test-key'})).token;
    const next=await f.call('GetDailyPlan',{},fresh);
    assert.equal(next.runWindowClosed,false);assert.equal(next.day.didRun,true);assert.equal(next.day.state,'running');
    assert.equal(emails,0);
});
test('an after-hours YouTube reservation follows its manual run across midnight while the next schedule starts in full',async()=>{
    const {f,grant,params,identity}=await youtubeFixture({requireManagedYouTube:true});await grant();
    await f.call('SaveDailyPlan',{enabled:true,total:1,youtubePercent:100,startTime:'08:00',expectedRevision:0},f.owner.token);
    f.advance(15*3600000);
    let owner=(await f.staff.issueOwnerSession({ownerSecret:'owner-test-key'})).token;
    let token=(await f.staff.login({username:'receiver',password:'collector-fixture-password'})).token;
    const op=(name,p={})=>f.call(name,p,owner),receiver=(name,p)=>f.call(name,p,token);
    const available=()=>receiver('HeartbeatYouTubeCollector',{orgId:'test-org',ready:true,scanned:true,available:1});
    await available();
    const [a,b]=await Promise.all(['manual-click-01','manual-click-02'].map(requestId=>op('RunDailyPlan',{requestId})));
    const runId=a.execution.runId;assert.match(runId,/^manual_/);assert.equal(runId,b.execution.runId);
    const slot=()=>receiver('ClaimYouTubeDailySlot',{...identity,orgId:'test-org'});
    assert.equal((await slot()).day,runId);
    f.advance(9*3600000);owner=(await f.staff.issueOwnerSession({ownerSecret:'owner-test-key'})).token;
    token=(await f.staff.login({username:'receiver',password:'collector-fixture-password'})).token;
    await available();await f.service.dailyTick();
    assert.equal((await slot()).day,runId);
    await receiver('GetYouTubeUploadSignature',identity);await receiver('CommitYouTubeDraft',params);
    const checking=await op('GetDailyPlan');
    assert.equal(checking.day.state,'running');assert.equal(checking.manualRun.inFlight.youtube,1);
    await f.completeMedia();
    const verified=await op('GetDailyPlan');assert.equal(verified.day.goal.youtube,1);
    assert.equal(verified.day.completed.youtube,0);assert.equal(verified.day.inFlight.youtube,0);
    assert.equal(verified.manualRun.completed.youtube,1);assert.equal(verified.manualRun.state,'completed');
    assert.equal((await op('RunDailyPlan',{requestId:'manual-click-02'})).execution.runId,runId);
    assert.equal((await slot()).reason,'EXISTING_SOURCE');
    const video=(await f.rows('plaza_videos'))[0];
    assert.equal(video.youtubeImport.dailyDate,runId);assert.equal(isPublicVideo(video),false);
});
test('paused schedules allow a private standalone Douyin run, including already queued candidates; a later click can start a fresh batch',async()=>{
    const f=await fixture(),op=(name,p={})=>f.call(name,p,f.owner.token),sourceVideoId='100099';
    await op('SaveDailyPlan',{enabled:false,douyinCount:1,youtubeCount:0,startTime:'08:00',expectedRevision:0});
    await f.db.collection('plaza_coaches').doc('coach').update({autoFillEnabled:true,externalLinks:[{platform:'douyin',url:'https://www.douyin.com/user/sec-one'}]});
    const parentId='legacy-parent';
    await f.db.collection(COLLECTIONS.TASKS).doc(parentId).set({taskId:parentId,kind:'author',source:'schedule',status:'completed',coachId:'coach-one',checkpoint:{secUid:'sec-one'}});
    const taskId='legacy-candidate';
    await f.db.collection(COLLECTIONS.TASKS).doc(taskId).set({taskId,kind:'video',source:'schedule',sourceVideoId,parentTaskId:parentId,
        coachId:'coach-one',status:'queued',createdAt:f.now(),checkpoint:{}});
    const {manualRun}=await op('RunDailyPlan',{requestId:'paused-click-1'});
    assert.deepEqual(manualRun.allocated,{douyin:1,youtube:0});
    const child=await f.worker('ClaimTask');assert.equal(child.task.dailyDate,manualRun.runId);
    const claimed=await op('GetDailyPlan',{includeItems:true});
    assert.deepEqual(claimed.manualRun.items.map(i=>[i.platform,i.source,i.phase,i.taskState]),[['douyin',sourceVideoId,'reserved','processing']]);
    const out=await f.importDraft(child,{title:'推杆距离',sourceAwemeId:sourceVideoId,vodFileId:'manual-douyin-id',coachId:'coach-one',
        categoryId:'slice',sourceAuthorId:'sec-one',coverURL:'https://example.com/cover.jpg',qualityReview:{qualityScore:78}});
    assert.equal(isPublicVideo(out.video),false);assert.equal(out.video.workflowStatus,'pending_review');assert.equal(out.task.stage,'pending_review');
    const first=await op('GetDailyPlan');assert.equal(first.manualRun.state,'completed');
    const detailed=await op('GetDailyPlan',{includeItems:true});
    assert.equal(detailed.manualRun.items[0].title,'推杆距离');
    assert.equal(detailed.manualRun.items[0].phase,'verified');
    assert.equal(detailed.manualRun.items[0].publishedAtDelivery,false);
    assert.equal(first.day.didRun,false);assert.equal(first.settings.enabled,false);
    const second=await op('RunDailyPlan',{requestId:'paused-click-2'});assert.notEqual(second.manualRun.runId,manualRun.runId);
    const retried=await op('RunDailyPlan',{requestId:'paused-click-1'});
    assert.equal(retried.execution.runId,manualRun.runId);assert.equal(retried.manualRun.state,'completed');
    assert.equal(retried.execution.run.runId,manualRun.runId);
    assert.equal((await op('GetDailyPlan')).manualRun.runId,second.manualRun.runId);
    assert.equal((await f.rows(COLLECTIONS.AUDIT)).some(x=>x.action==='video.publishImport'),false);
});
test('replaying a dated run receipt after midnight cannot start the new day early',async()=>{
    const f=await fixture();
    await f.call('SaveDailyPlan',{enabled:true,total:2,youtubePercent:10,startTime:'09:00',expectedRevision:0},f.owner.token);
    const run=await f.call('RunDailyPlan',{requestId:'morning-click-01'},f.owner.token);
    f.advance(16*3600000);const owner=(await f.staff.issueOwnerSession({ownerSecret:'owner-test-key'})).token;
    const retry=await f.call('RunDailyPlan',{requestId:'morning-click-01'},owner);
    assert.equal(retry.execution.runId,run.execution.runId);assert.equal(retry.execution.run.didRun,true);
    assert.equal(retry.day.didRun,false);assert.notEqual(retry.day.date,retry.execution.run.date);
});
test('immediate extra batches before the scheduled time have their own targets and idempotent requests',async()=>{
    const f=await fixture({independentImmediateRun:true}),op=(n,p={})=>f.call(n,p,f.owner.token);
    await op('SaveDailyPlan',{enabled:true,douyinCount:0,youtubeCount:2,startTime:'09:00',expectedRevision:0});
    const before=await op('GetDailyPlan');assert.equal(before.day.state,'waiting');
    const first=await op('RunDailyPlan',{mode:'independent',requestId:'extra-first-before-nine',douyinCount:0,youtubeCount:1});
    assert.equal(first.independentRunSupported,true);
    assert.equal(first.execution.kind,'manual');assert.equal(first.manualRun.runMode,'extra');
    assert.deepEqual(first.manualRun.goal,{douyin:0,youtube:1});
    assert.equal(first.day.state,'waiting');assert.equal(first.day.didRun,false);assert.deepEqual(first.day.goal,{douyin:0,youtube:2});
    assert.deepEqual(first.settings,before.settings);
    const replay=await op('RunDailyPlan',{mode:'independent',requestId:'extra-first-before-nine',douyinCount:0,youtubeCount:1});
    assert.equal(replay.execution.runId,first.execution.runId);
    const staleClient=await op('RunDailyPlan',{requestId:'extra-client-without-mode'});
    assert.equal(staleClient.execution.runId,first.execution.runId);assert.equal(staleClient.execution.reused,true);
    assert.equal(staleClient.day.state,'waiting');
    await assert.rejects(op('RunDailyPlan',{mode:'independent',requestId:'extra-invalid-zero',douyinCount:0,youtubeCount:0}),{code:'INVALID_DAILY_PLAN'});
    f.advance(3600000);await f.service.dailyTick();
    const after=await op('GetDailyPlan');
    assert.equal(after.day.state,'running');assert.equal(after.day.trigger,'schedule');
    assert.equal(after.day.startedAt,f.now());assert.deepEqual(after.day.goal,{douyin:0,youtube:2});
    assert.deepEqual(after.manualRun.goal,{douyin:0,youtube:1});assert.equal(after.manualRun.runId,first.manualRun.runId);
});
test('explicit Douyin extra run uses the existing automatic publication checks without enabling the daily Douyin schedule',async()=>{
    const f=await fixture(),op=(n,p={})=>f.call(n,p,f.owner.token),sourceVideoId='123456789';
    await op('SaveDailyPlan',{enabled:true,douyinCount:0,youtubeCount:2,startTime:'09:00',expectedRevision:0});
    await f.db.collection('plaza_coaches').doc('coach').update({autoFillEnabled:true,externalLinks:[{platform:'douyin',url:'https://www.douyin.com/user/sec-one'}]});
    const parentTaskId='extra-parent';
    await f.db.collection(COLLECTIONS.TASKS).doc(parentTaskId).set({taskId:parentTaskId,kind:'author',source:'schedule',status:'completed',coachId:'coach-one',checkpoint:{secUid:'sec-one'}});
    await f.db.collection(COLLECTIONS.TASKS).doc('extra-candidate').set({taskId:'extra-candidate',kind:'video',source:'schedule',sourceVideoId,parentTaskId,
        coachId:'coach-one',status:'queued',dailyCandidate:true,createdAt:f.now(),checkpoint:{}});
    const run=await op('RunDailyPlan',{mode:'independent',requestId:'extra-douyin-only',douyinCount:1,youtubeCount:0});
    const child=await f.worker('ClaimTask');assert.equal(child.task.dailyDate,run.manualRun.runId);
    const out=await f.importDraft(child,{title:'Fixture lesson',sourceAwemeId:sourceVideoId,vodFileId:'fixture-extra-file',coachId:'coach-one',
        categoryId:'slice',sourceAuthorId:'sec-one',coverURL:'https://example.com/cover.jpg',qualityReview:{qualityScore:78}});
    assert.equal(isPublicVideo(out.video),true);assert.equal(out.task.stage,'published');
    const p=await op('GetDailyPlan');
    assert.equal(p.settings.douyinEnabled,false);assert.equal(p.day.didRun,false);assert.deepEqual(p.day.completed,{douyin:0,youtube:0});
    assert.equal(p.manualRun.state,'completed');assert.deepEqual(p.manualRun.published,{douyin:1,youtube:0});
});
test('a manual batch with exhausted sources records its shortfall without changing the daily ledger or sending email',async()=>{
    let mails=0;const f=await fixture({sendShortfall:async()=>{mails++;}});
    f.advance(14*3600000);
    const owner=(await f.staff.issueOwnerSession({ownerSecret:'owner-test-key'})).token;
    const op=(name,p={})=>f.call(name,p,owner);
    await op('SaveDailyPlan',{enabled:true,total:2,youtubePercent:100,startTime:'09:00',expectedRevision:0});
    const run=await op('RunDailyPlan',{requestId:'manual-first-click'});
    await f.service.dailyTick();
    assert.equal((await op('GetDailyPlan')).manualRun.state,'running');
    await f.db.collection(COLLECTIONS.STATE).doc('daily_windows').set({seenAt:f.now(),ready:true,scanned:true,available:0});
    await f.service.dailyTick();
    const ended=await op('GetDailyPlan');assert.equal(ended.manualRun.state,'exhausted');
    assert.equal(ended.manualRun.shortfall,2);assert.equal(mails,0);assert.equal(ended.day.state,'not_run');
    assert.equal((await op('RunDailyPlan',{requestId:'manual-first-click'})).execution.runId,run.manualRun.runId);
    assert.notEqual((await op('RunDailyPlan',{requestId:'manual-next-click'})).manualRun.runId,run.manualRun.runId);
});
test('production requires an active daily reservation even for explicitly selected YouTube sources',async()=>{
    const {f,call,grant,identity}=await youtubeFixture({requireManagedYouTube:true});await grant();
    const heartbeat=await call('HeartbeatYouTubeCollector',{orgId:'test-org',ready:true,scanned:true,available:1});
    assert.equal(heartbeat.dailyManaged,true);
    const slot=await call('ClaimYouTubeDailySlot',{orgId:'test-org',...identity});
    assert.equal(slot.dailyManaged,true);assert.equal(slot.permitted,false);
    await assert.rejects(call('GetYouTubeUploadSignature'),{code:'DAILY_SLOT_REQUIRED'});
});
test('unified settings expose and control the legacy Douyin switch and reject start at or after settlement',async()=>{
    const f=await fixture(),owner=f.owner.token;
    await f.db.collection('plaza_auto_fill').doc('config').set({enabled:false,videosPerRound:8});
    assert.equal((await f.call('GetDailyPlan',{},owner)).settings.douyinEnabled,false);
    const input={enabled:true,total:2,youtubePercent:60,startTime:'21:59',expectedRevision:0,douyinEnabled:true};
    for(const startTime of ['22:00','23:59'])await assert.rejects(f.call('SaveDailyPlan',{...input,startTime},owner),{code:'INVALID_DAILY_PLAN'});
    assert.equal((await f.call('SaveDailyPlan',input,owner)).settings.douyinEnabled,true);
    const legacy=(await f.db.collection('plaza_auto_fill').doc('config').get()).data[0];
    assert.equal(legacy.enabled,true);assert.equal(legacy.videosPerRound,8);
});
test('shortfall mail retries definite failures and suppresses ambiguous SMTP outcomes or stale send leases',async()=>{
    let deliveries=0;
    const f=await fixture({sendShortfall:async()=>{
        deliveries++;
        throw Object.assign(new Error('transport'),{ambiguous:deliveries===2});
    }});
    await f.call('SaveDailyPlan',{enabled:true,total:2,youtubePercent:50,startTime:'08:00',expectedRevision:0},f.owner.token);
    await f.service.dailyTick();f.advance(14*3600000);
    const ref=f.db.collection('plaza_content_state').doc('daily_2026-11-26');
    const notice=async()=>(await ref.get()).data[0].notice;
    await f.service.dailyTick();assert.equal(await notice(),'failed');
    await f.service.dailyTick();assert.equal(deliveries,1);
    f.advance(900001);await f.service.dailyTick();assert.equal(await notice(),'unknown');
    f.advance(900001);await f.service.dailyTick();assert.equal(deliveries,2);
    await ref.update({notice:'sending',retryAt:f.now()-1,deliveryHash:'old'});
    await f.service.dailyTick();assert.equal(await notice(),'unknown');assert.equal(deliveries,2);
});
test('YouTube collector requires a staging binding and a verified selection; the account can never publish or obtain generic upload access',async()=>{
    const disabled=await youtubeFixture({enabled:false});
    await assert.rejects(disabled.call('GetYouTubeDraft'),{code:'YOUTUBE_DISABLED'});
    const {f,call,params,grant}=await youtubeFixture();
    for (const action of ['PublishVideo','GetUploadSignature','CommitUpload','ListVideos','SelectYouTubeVideo','SaveYouTubeChannelConfig'])
        await assert.rejects(call(action,params),{code:'STAFF_FORBIDDEN'});
    await assert.rejects(call('GetYouTubeUploadSignature'),{code:'YOUTUBE_BINDING_REQUIRED'});
    await grant();
    await assert.rejects(call('GetYouTubeDraft',{...params,orgId:'another-org'}),{code:'YOUTUBE_SOURCE_INVALID'});
    await assert.rejects(call('GetYouTubeDraft',{...params,sourceVideoId:'ABCDEFG1234'}),{code:'YOUTUBE_NOT_AUTHORIZED'});
    await assert.rejects(f.call('CommitYouTubeDraft',params),{code:'STAFF_FORBIDDEN'});
});
test('YouTube commits one private, classified draft with an org/source-bound VOD and requires matching cloud decode evidence',async()=>{
    const {f,params,call,grant,setContext,setBytes}=await youtubeFixture();
    await grant();
    const before=await call('GetYouTubeDraft');
    assert.equal(before.authorized,true);assert.equal(before.orgId,'test-org');assert.equal(before.categoryId,'slice');assert.equal(before.video,null);
    const {sourceContext}=await call('GetYouTubeUploadSignature');
    assert.match(sourceContext,/^huibei-youtube-/);
    setContext('unrelated');
    await assert.rejects(call('CommitYouTubeDraft',params),{code:'MEDIA_IDENTITY_MISMATCH'});
    setContext(sourceContext);setBytes(99);
    await assert.rejects(call('CommitYouTubeDraft',params),{code:'MEDIA_IDENTITY_MISMATCH'});
    setBytes(params.bytes);
    await assert.rejects(call('CommitYouTubeDraft',{...params,categoryId:'other'}),{code:'CATEGORY_REQUIRED'});
    const commits=await Promise.all([call('CommitYouTubeDraft',params),call('CommitYouTubeDraft',params)]);
    assert.equal(commits.filter(r=>!r.duplicate).length,1);
    const video=(await call('GetYouTubeDraft')).video;
    const [stored]=await f.rows('plaza_videos');
    assert.equal(video.videoId,stored.videoId);assert.equal(stored.sourceAwemeId,undefined);
    assert.equal(isPublicVideo(stored),false);assert.equal(stored.workflowStatus,'pending_review');
    assert.equal(stored.qualityReview.qualityScore,undefined);
    const privatePolicyCase={...stored,workflowStatus:'published',status:'published',isAuthorized:true};
    assert.equal(isPublicVideo(privatePolicyCase),false);assert.equal(isEligible(privatePolicyCase),false);
    assert.equal(stored.sourcePlatform,'youtube');assert.equal(stored.categoryId,'slice');assert.equal(stored.coachId,'coach-one');
    assert.equal((await f.rows('plaza_youtube_tasks'))[0].resultVideoId,stored.videoId);
    const claim=await f.worker('ClaimTask');assert.equal(claim.task.kind,'verify_media');
    const {mediaTarget}=await f.worker('ResolveTaskMedia',{taskId:claim.task.taskId,leaseToken:claim.leaseToken});
    assert.equal(mediaTarget.expectedSha256,params.sha256);
    const complete=proof=>f.worker('UpdateTask',{taskId:claim.task.taskId,leaseToken:claim.leaseToken,status:'completed',checkpoint:{mediaIntegrity:proof}});
    await assert.rejects(complete(f.proofFor(mediaTarget,{sha256:'b'.repeat(64)})),{code:'MEDIA_INTEGRITY_FAILED'});
    await complete(f.proofFor(mediaTarget));
    const replay=await call('CommitYouTubeDraft',params);
    assert.equal(replay.duplicate,true);assert.equal(replay.video.mediaVerification.status,'verified');
    assert.equal(replay.video.workflowStatus,'pending_review');
    await assert.rejects(f.call('PublishVideo',{videoId:video.videoId,expectedRevision:(await f.rows('plaza_videos'))[0].revision}),{code:'PRIVATE_REVIEW_ONLY'});
    await assert.rejects(call('CommitYouTubeDraft',{...params,vodFileId:'other-file'}),{code:'MEDIA_IDENTITY_CONFLICT'});
    await assert.rejects(f.call('CommitUpload',{fileId:params.vodFileId}),{code:'MEDIA_IDENTITY_CONFLICT'});
    assert.equal((await f.rows('plaza_videos')).length,1);
});

async function youtubeClassificationDraft(fallback,classificationMetadata) {
    const {f,params,call,grant}=await youtubeFixture();
    await grant(fallback);
    await f.db.collection('plaza_categories').doc('chip').set({id:'chip',name:'切杆',parentId:'swing'});
    assert.equal((await call('GetYouTubeCollectorManifest',{})).aiClassificationEnabled,true);
    await call('GetYouTubeUploadSignature');
    const commit=()=>call('CommitYouTubeDraft',{...params,categoryId:fallback,title:'untrusted replacement',classificationMetadata});
    const {video}=await commit(),[task]=await f.rows(COLLECTIONS.TASKS);
    const prediction=async(overrides={})=>(await f.worker('RecordClassificationPrediction',{prediction:{
        taskId:task.taskId,videoId:video.videoId,sourceIdentity:'youtube:'+params.sourceVideoId,assetIdentity:params.vodFileId,
        title:task.youtubeClassification.title,categoryId:'chip',model:'fixture-model',promptVersion:'youtube-test',...overrides}})).prediction.predictionId;
    const detail=()=>f.call('VideoDetail',{videoId:video.videoId});
    return {f,params,video,task,commit,prediction,detail};
}
test('YouTube uses registered per-video context, applies an asset-bound prediction after verification, and replays one private draft',async()=>{
    const {f,params,task,video,detail,prediction,commit}=await youtubeClassificationDraft('',{
        videoDescription:'单'.repeat(4100),channelDescription:'频'.repeat(1200),body:'ignored',sourceVideoId:'untrusted'});
    assert.deepEqual(task.youtubeClassification,{channelId:params.channelId,sourceVideoId:params.sourceVideoId,title:params.title,
        videoDescription:'单'.repeat(4000),channelDescription:'频'.repeat(1000)});
    const before=await detail();
    assert.equal(before.video.youtubeClassificationStatus,'pending');assert.equal(before.video.categoryId,'');
    assert.equal(before.video.description,task.youtubeClassification.videoDescription);assert.equal(before.tasks[0].youtubeClassification,undefined);
    const id=await prediction();assert.equal(await prediction(),id);
    assert.equal((await detail()).video.categoryId,'');
    await f.completeMedia(id);
    const saved=await detail();
    assert.equal(saved.video.youtubeClassificationStatus,'ai');assert.equal(saved.video.categoryId,'chip');assert.equal(saved.video.parentCategoryId,'swing');
    assert.equal(saved.video.mediaVerification.status,'verified');assert.equal(saved.video.workflowStatus,'pending_review');assert.equal(isPublicVideo(saved.video),false);
    assert.equal(saved.predictions.length,1);assert.equal(saved.predictions[0].predictionId,id);
    const replay=await commit();assert.equal(replay.duplicate,true);assert.equal(replay.video.videoId,video.videoId);assert.equal(replay.video.categoryId,'chip');
});
test('YouTube uses a currently valid channel fallback when prediction is missing or bound to another asset, and marks unclassified verified drafts',async()=>{
    for(const scenario of ['missing','wrong asset','removed category','no fallback']) {
        const {f,detail,prediction}=await youtubeClassificationDraft(scenario==='no fallback'?'':'slice');
        const id=scenario==='wrong asset'?await prediction({assetIdentity:'other-file'}):undefined;
        if(scenario==='removed category')await f.db.collection('plaza_categories').doc('child').update({deleted:true});
        await f.completeMedia(id);
        const {video}=await detail(),fallback=scenario==='missing'||scenario==='wrong asset';
        assert.equal(video.youtubeClassificationStatus,fallback?'channel_default':'needs_review',scenario);
        assert.equal(video.categoryId,fallback?'slice':'',scenario);assert.equal(video.mediaVerification.status,'verified',scenario);
    }
});
test('YouTube never overwrites a human category edit or confirmation while awaiting the worker',async()=>{
    for(const action of ['SaveVideo','ConfirmClassification']) {
        const {f,detail,prediction}=await youtubeClassificationDraft('slice');
        const {video}=await detail();
        const categoryId=action==='SaveVideo'?'chip':'slice';
        await f.call(action,{videoId:video.videoId,expectedRevision:video.revision,video:{categoryId},clientMutationId:'human-yt-classification'});
        const id=await prediction({categoryId:categoryId==='chip'?'slice':'chip'});
        await f.completeMedia(id);
        const saved=await detail();
        assert.equal(saved.video.categoryId,categoryId,action);assert.equal(saved.video.youtubeClassificationStatus,'manual',action);
        assert.equal(saved.video.mediaVerification.status,'verified',action);
    }
});
test('YouTube verify claim includes the current draft summary and respects a classification confirmed during its lease',async()=>{
    const {f,video,detail,prediction}=await youtubeClassificationDraft('slice');
    const initial=await detail();
    const edit=await f.call('SaveVideo',{videoId:video.videoId,expectedRevision:initial.video.revision,
        video:{title:'开球',contentSummary:'比较两种瞄准方向的练习',description:'练习方法'}});
    const claim=await f.worker('ClaimTask'),target=await f.worker('ResolveTaskMedia',{taskId:claim.task.taskId,leaseToken:claim.leaseToken});
    assert.equal(claim.task.youtubeClassification.title,'开球');assert.equal(claim.task.youtubeClassification.videoDescription,'练习方法');
    assert.equal(claim.task.youtubeClassification.contentSummary,'比较两种瞄准方向的练习');
    await f.call('ConfirmClassification',{videoId:video.videoId,expectedRevision:edit.video.revision,clientMutationId:'human-yt-during-lease'});
    await f.worker('UpdateTask',{taskId:claim.task.taskId,leaseToken:claim.leaseToken,status:'completed',youtubePredictionId:await prediction(),
        checkpoint:{mediaIntegrity:f.proofFor(target.mediaTarget),verifiedAsset:target.asset}});
    const saved=await detail();
    assert.equal(saved.video.categoryId,'slice');assert.equal(saved.video.youtubeClassificationStatus,'manual');
    assert.equal((await f.rows(COLLECTIONS.TASKS))[0].youtubeClassification,undefined);
});

test('role gates reject forged owner fields and worker actions require the separate worker key',async()=>{
    const f=await fixture();
    for(const name of ['SaveCategory','GetFeedback','ListAudit'])await assert.rejects(f.call(name,{role:'owner',actor:{role:'owner'},adminKey:'owner-test-key'}),{code:'STAFF_FORBIDDEN'});
    await assert.rejects(f.call('ListStaff',{},f.manager.token),{code:'STAFF_FORBIDDEN'});
    await assert.rejects(f.call('ClaimTask',{workerKey:'wrong'}),{code:'WORKER_UNAUTHORIZED'});
    assert.equal((await f.worker('GetWorkerConfig')).success,true);
    await assert.rejects(f.call('NoSuchAction'),{code:'UNKNOWN_ACTION'});
    await f.seed('old');
    const saved=await f.call('SaveVideo',{videoId:'old',expectedRevision:0,video:{title:'普通编辑',vodURL:'https://evil.example/p.mp4',priorityTier:'editor_featured',isAuthorized:false,status:'hidden'}});
    assert.equal(saved.video.vodURL,'https://1000000001.vod-qcloud.com/old.mp4');
    assert.equal(saved.video.priorityTier,undefined);assert.equal(saved.video.isAuthorized,true);
});

test('upload validates server media, creates a private unreviewed draft, and is idempotent under concurrency',async()=>{
    const f=await fixture();
    const params={fileId:'uploaded-1',video:{title:'上传视频',vodURL:'https://evil.example/fake.mp4',vodFileId:'uploaded-1',
        tags:['练习','精选','右曲'],
        qualityReview:{qualityScore:90,source:'manual',reviewedBy:'forged-owner'},
        contentMetadata:{reviewStatus:'reviewed',reviewedBy:'forged-owner',topicIds:['swing']},priorityTier:'editor_featured'}};
    const [a,b]=await Promise.all([f.call('CommitUpload',params),f.call('CommitUpload',params)]);
    assert.equal(a.video.videoId,b.video.videoId);assert.equal(Number(a.duplicate)+Number(b.duplicate),1);
    assert.equal(a.video.vodURL,'https://1000000001.vod-qcloud.com/uploaded-1.mp4');
    assert.equal(a.video.contentId,'vod:uploaded-1');
    assert.equal(a.video.workflowStatus,'pending_review');assert.equal(a.video.status,'unpublished');
    assert.equal(a.video.isAuthorized,false);assert.equal(isPublicVideo(a.video),false);assert.equal(isEligible(a.video),false);
    assert.equal(a.video.contentMetadata.reviewStatus,'unreviewed');assert.equal(a.video.contentMetadata.reviewedBy,'');
    assert.equal(a.video.qualityReview.evidence,'title_description');assert.equal(a.video.qualityReview.reviewedBy,'');
    assert.equal(a.video.priorityTier,undefined);
    assert.deepEqual(a.video.tags,['练习','右曲']);
    assert.equal((await f.rows('plaza_videos')).length,1);assert.equal((await f.rows(COLLECTIONS.IDENTITIES)).length,1);
    assert.equal((await f.rows(COLLECTIONS.AUDIT)).filter(x=>x.action==='video.create').length,1);
});

test('publish requires usable media, category and author but records the trusted publisher review without a checkbox',async()=>{
    const f=await fixture();
    const created=await f.call('CommitUpload',{fileId:'review-file',video:{title:'待审视频'}});
    const id=created.video.videoId;
    await assert.rejects(f.call('PublishVideo',{videoId:id,expectedRevision:1}),{code:'CATEGORY_REQUIRED'});
    let saved=await f.call('SaveVideo',{videoId:id,expectedRevision:1,video:{categoryId:'slice',coachId:'coach-one'}});
    assert.equal(saved.video.contentMetadata.reviewStatus,'unreviewed');
    await assert.rejects(f.call('PublishVideo',{videoId:id,expectedRevision:saved.video.revision}),{code:'MEDIA_CHECK_PENDING'});
    await f.completeMedia();
    const published=await f.call('PublishVideo',{videoId:id,expectedRevision:saved.video.revision});
    assert.equal(isPublicVideo(published.video),true);assert.equal(isEligible(published.video),true);
    assert.equal(published.video.contentMetadata.reviewStatus,'reviewed');
    assert.equal(published.video.contentMetadata.reviewedBy,f.editor.actor.accountId);
    assert.equal(published.video.contentMetadata.reviewedAt,new Date(f.now()).toISOString());
    assert.equal(published.video.firstAvailableAt,new Date(f.now()).toISOString());
    await f.seed('restricted',{rightsStatus:'restricted',contentMetadata:{reviewStatus:'reviewed',reviewedBy:'someone'}});
    await assert.rejects(f.call('PublishVideo',{videoId:'restricted',expectedRevision:0}),{code:'RIGHTS_RESTRICTED'});
    await f.seed('low-quality',{qualityStatus:'hidden',qualityReview:{qualityScore:20},contentMetadata:{reviewStatus:'reviewed',reviewedBy:'someone'}});
    await assert.rejects(f.call('PublishVideo',{videoId:'low-quality',expectedRevision:0}),{code:'QUALITY_REVIEW_REQUIRED'});
});

test('manual score saves independently, retains the automated baseline and cannot forge its provenance',async()=>{
    const f=await fixture(),original=await f.seed('score-only',{workflowStatus:'pending_review',status:'unpublished',isAuthorized:false,
        contentMetadata:{reviewStatus:'unreviewed',topicIds:['putting']},qualityStatus:'standard',
        qualityReview:{qualityScore:63,source:'llm',confidence:0.8,reason:'自动评估依据'}});
    const request={videoId:'score-only',expectedRevision:0,clientMutationId:'score-save-once',video:{
        qualityReview:{qualityScore:91,source:'llm',reviewedBy:'forged',reviewedAt:'2000-01-01'},qualityStatus:'hidden',
        aiQualityReview:{qualityScore:100,source:'llm'}}};
    const [first,retry]=await Promise.all([f.call('SaveVideo',request),f.call('SaveVideo',request)]);
    assert.equal(first.video.revision,1);assert.equal(retry.video.revision,1);
    assert.deepEqual(first.video.aiQualityReview,original.qualityReview);
    assert.equal(first.video.qualityReview.qualityScore,91);assert.equal(first.video.qualityStatus,'premium');
    assert.equal(first.video.qualityReview.source,'manual_review');assert.equal(first.video.qualityReview.reviewedBy,f.editor.actor.accountId);
    assert.equal(first.video.qualityReview.reviewedAt,new Date(f.now()).toISOString());assert.equal(first.video.qualityReview.reason,'');
    assert.equal(first.video.workflowStatus,'pending_review');assert.equal(isPublicVideo(first.video),false);
    assert.equal(first.video.contentMetadata.reviewStatus,'unreviewed');assert.deepEqual(first.video.contentMetadata.topicIds,['putting']);
    assert.equal(first.video.title,original.title);assert.equal(first.video.categoryId,original.categoryId);
    assert.deepEqual(first.video.stats,original.stats);assert.equal(first.feedback,null);
    assert.equal((await f.rows('plaza_classification_feedback')).length,0);
    f.advance(1000);
    const next=await f.call('SaveVideo',{videoId:'score-only',expectedRevision:1,video:{qualityReview:{qualityScore:65},aiQualityReview:{qualityScore:99}}});
    assert.equal(next.video.qualityStatus,'standard');assert.deepEqual(next.video.aiQualityReview,original.qualityReview);
    assert.equal(next.video.qualityReview.source,'manual_review');assert.equal(next.video.qualityReview.reviewedAt,new Date(f.now()).toISOString());
    await assert.rejects(f.call('SaveVideo',{videoId:'score-only',expectedRevision:1,video:{qualityReview:{qualityScore:90}}}),{code:'EDIT_CONFLICT'});
    const spoof=await f.call('SaveVideo',{videoId:'score-only',expectedRevision:2,video:{qualityReview:{source:'ai',reviewedBy:'forged'}}});
    assert.equal(spoof.video.qualityReview.source,'manual_review');assert.deepEqual(spoof.video.aiQualityReview,original.qualityReview);
});

test('manual score boundaries update quality without republishing offline content or inventing absent AI scores',async()=>{
    const f=await fixture();await f.seed('score-live',{workflowStatus:'published',status:'published',qualityStatus:'standard',qualityReview:{qualityScore:80,source:'ai'}});
    let result=await f.call('SaveVideo',{videoId:'score-live',expectedRevision:0,video:{qualityReview:{qualityScore:0}}});
    assert.equal(result.video.qualityReview.qualityScore,0);assert.equal(result.video.qualityStatus,'hidden');
    assert.equal(result.video.workflowStatus,'offline');assert.equal(isPublicVideo(result.video),false);assert.equal(isEligible(result.video),false);
    for(const [score,status]of [[39,'hidden'],[40,'standard'],[74,'standard'],[75,'premium'],[100,'premium']]) {
        result=await f.call('SaveVideo',{videoId:'score-live',expectedRevision:result.video.revision,video:{qualityReview:{qualityScore:score}}});
        assert.equal(result.video.qualityReview.qualityScore,score);assert.equal(result.video.qualityStatus,status);
        assert.equal(result.video.workflowStatus,'offline');assert.equal(isPublicVideo(result.video),false);
        assert.equal(result.video.aiQualityReview.qualityScore,80);
    }
    await f.seed('score-unknown',{qualityReview:{source:'unspecified'}});
    const unknown=await f.call('SaveVideo',{videoId:'score-unknown',expectedRevision:0,video:{qualityReview:{qualityScore:'50'}}});
    assert.equal(unknown.video.qualityReview.qualityScore,50);assert.equal(unknown.video.aiQualityReview,undefined);
    const unchanged=await f.call('SaveVideo',{videoId:'score-live',expectedRevision:result.video.revision,video:{description:'仅改描述',aiQualityReview:{qualityScore:1}}});
    assert.equal(unchanged.video.aiQualityReview.qualityScore,80);assert.equal(unchanged.video.qualityReview.qualityScore,100);
});

test('invalid manual scores fail atomically and cannot overwrite the effective score or baseline',async()=>{
    const f=await fixture();await f.seed('invalid-score',{qualityReview:{qualityScore:70,source:'llm'}});
    for(const value of [-1,101,NaN,Infinity,'',null,true,{},[],'not-a-score']) {
        await assert.rejects(f.call('SaveVideo',{videoId:'invalid-score',expectedRevision:0,video:{qualityReview:{qualityScore:value}}}),{code:'INVALID_QUALITY_SCORE'});
        const current=(await f.call('VideoDetail',{videoId:'invalid-score'})).video;
        assert.equal(current.revision,0);assert.equal(current.qualityReview.qualityScore,70);assert.equal(current.aiQualityReview,undefined);
    }
});

test('removing the teaching checklist never clears existing moderation blocks during score or metadata edits',async()=>{
    const f=await fixture();
    for(const state of ['hidden','rejected','blocked','removed']) {
        const id=`content-${state}`;
        await f.seed(id,{contentMetadata:{reviewStatus:state,topicIds:['swing'],reviewedBy:'moderator'},qualityReview:{qualityScore:60,source:'ai'}});
        const saved=await f.call('SaveVideo',{videoId:id,expectedRevision:0,video:{qualityReview:{qualityScore:90},contentMetadata:{reviewStatus:'reviewed'}}});
        assert.equal(saved.video.contentMetadata.reviewStatus,state);assert.equal(isPublicVideo(saved.video),false);
        await assert.rejects(f.call('PublishVideo',{videoId:id,expectedRevision:saved.video.revision}),{code:'CONTENT_REVIEW_RESTRICTED'});
        const qualityId=`quality-${state}`;
        await f.seed(qualityId,{qualityReview:{qualityScore:60,source:'ai',status:state}});
        const scored=await f.call('SaveVideo',{videoId:qualityId,expectedRevision:0,video:{qualityReview:{qualityScore:90}}});
        assert.equal(scored.video.qualityReview.status,state);assert.equal(isPublicVideo(scored.video),false);
        await assert.rejects(f.call('PublishVideo',{videoId:qualityId,expectedRevision:scored.video.revision}),{code:'QUALITY_REVIEW_REQUIRED'});
    }
    for(const state of ['rejected','blocked','removed']) {
        const id=`quality-status-${state}`;await f.seed(id,{qualityStatus:state});
        const scored=await f.call('SaveVideo',{videoId:id,expectedRevision:0,video:{qualityReview:{qualityScore:90}}});
        assert.equal(scored.video.qualityStatus,state);assert.equal(isPublicVideo(scored.video),false);
        await assert.rejects(f.call('PublishVideo',{videoId:id,expectedRevision:scored.video.revision}),{code:'QUALITY_REVIEW_REQUIRED'});
    }
});

test('published completeness no longer requires the unused teaching checklist',async()=>{
    const f=await fixture();await f.seed('complete-no-teaching',{sourceURL:'https://www.douyin.com/video/1',sourcePublishTime:'2025-01-01',rightsStatus:'authorized',contentMetadata:{reviewStatus:'unreviewed'}});
    const detail=(await f.call('VideoDetail',{videoId:'complete-no-teaching'})).video;
    assert.deepEqual(detail.missingFields,[]);assert.equal((await f.call('GetOverview')).overview.needs_attention,0);
    assert.equal((await f.call('ListVideos',{status:'needs_attention'})).total,0);
});

test('old live videos stay live during repairs; offline, reject and restore preserve interactions and restore only to draft',async()=>{
    const f=await fixture();const legacy=await f.seed('legacy');
    await f.db.collection('plaza_comments').doc('comment').set({videoId:'legacy',text:'保留'});
    let response=await f.call('SaveVideo',{videoId:'legacy',expectedRevision:0,video:{description:'补资料'}});
    assert.equal(isPublicVideo(response.video),true);assert.deepEqual(response.video.stats,legacy.stats);
    assert.equal(response.video.publishTime,legacy.publishTime);
    response=await f.call('OfflineVideo',{videoId:'legacy',expectedRevision:response.video.revision});
    assert.equal(isPublicVideo(response.video),false);
    response=await f.call('RestoreVideo',{videoId:'legacy',expectedRevision:response.video.revision});
    assert.equal(response.video.workflowStatus,'pending_review');assert.equal(response.video.isAuthorized,false);assert.equal(response.video.status,'unpublished');
    response=await f.call('RejectVideo',{videoId:'legacy',expectedRevision:response.video.revision,reason:'讲解不完整'});
    assert.equal(response.video.status,'rejected');assert.equal(response.video.rejectionReason,'讲解不完整');
    assert.equal((await f.rows('plaza_comments')).length,1);assert.deepEqual(response.video.stats,legacy.stats);
});

test('concurrent editing rejects missing and stale revisions instead of overwriting current labels',async()=>{
    const f=await fixture();await f.seed('concurrent');
    await assert.rejects(f.call('SaveVideo',{videoId:'concurrent',video:{title:'无版本'}}),{code:'EDIT_CONFLICT'});
    const results=await Promise.allSettled([
        f.call('SaveVideo',{videoId:'concurrent',expectedRevision:0,video:{contentMetadata:{topicIds:['putting']}}}),
        f.call('SaveVideo',{videoId:'concurrent',expectedRevision:0,video:{title:'另一个修改'}}),
    ]);
    assert.equal(results.filter(x=>x.status==='fulfilled').length,1);
    assert.equal(results.find(x=>x.status==='rejected').reason.code,'EDIT_CONFLICT');
    const current=(await f.call('VideoDetail',{videoId:'concurrent'})).video;
    await f.call('SaveVideo',{videoId:'concurrent',expectedRevision:current.revision,video:{description:'新的补充'}});
    const latest=(await f.call('VideoDetail',{videoId:'concurrent'})).video;
    assert.deepEqual(latest.contentMetadata,current.contentMetadata);
});

test('audit failures roll back video, identity registration and visibility writes atomically',async()=>{
    const f=await fixture();await f.seed('atomic');f.db.failWriteCollection=COLLECTIONS.AUDIT;
    await assert.rejects(f.call('SaveVideo',{videoId:'atomic',expectedRevision:0,video:{title:'不能落库'}}),/write failed/);
    assert.equal((await f.call('VideoDetail',{videoId:'atomic'})).video.title,'挥杆示范');
    await assert.rejects(f.call('CommitUpload',{fileId:'atomic-upload'}),/write failed/);
    assert.equal((await f.rows('plaza_videos')).length,1);assert.equal((await f.rows(COLLECTIONS.IDENTITIES)).length,0);
    await assert.rejects(f.call('OfflineVideo',{videoId:'atomic',expectedRevision:0}),/write failed/);
    assert.equal(isPublicVideo((await f.call('VideoDetail',{videoId:'atomic'})).video),true);
});

test('transaction rechecks a staff account disabled after the initial capability check',async()=>{
    const f=await fixture();await f.seed('race');
    const original=f.staff.requireCapability;let intercepted=false;
    f.staff.requireCapability=async params=>{
        const actor=await original(params);
        if(!intercepted&&params.capability==='content.edit') {
            intercepted=true;
            await f.staff.setAccountStatus({token:f.owner.token,accountId:f.editor.actor.accountId,status:'disabled'});
        }
        return actor;
    };
    await assert.rejects(f.call('SaveVideo',{videoId:'race',expectedRevision:0,video:{title:'停用后不能写入'}}),{code:'STAFF_SESSION_EXPIRED'});
    assert.equal((await f.rows('plaza_videos'))[0].title,'挥杆示范');
    assert.equal((await f.rows(COLLECTIONS.AUDIT)).length,0);
});

test('keyset reads cover inventory and options beyond one hundred rows',async()=>{
    const f=await fixture();
    for(let i=0;i<235;i++) {
        await f.seed(`video-${String(i).padStart(3,'0')}`);
        await f.db.collection('plaza_categories').doc(`extra-${i}`).set({id:`cat-${i}`,name:`分类${i}`,parentId:'swing'});
    }
    const a=await f.call('ListVideos',{page:1,pageSize:100}),b=await f.call('ListVideos',{page:2,pageSize:100}),c=await f.call('ListVideos',{page:3,pageSize:100});
    assert.equal(a.total,235);assert.equal(new Set([...a.videos,...b.videos,...c.videos].map(v=>v.videoId)).size,235);
    assert.equal((await f.call('GetOptions')).categories.length,237);
});

test('known source tasks deduplicate, hide editor checkpoints, and leases survive takeover without losing progress',async()=>{
    const f=await fixture();
    const a=await f.call('CreateImport',{url:'https://www.douyin.com/video/123456789?track=first'});
    const b=await f.call('CreateImport',{url:'https://www.douyin.com/video/123456789?track=second'});
    assert.equal(a.task.taskId,b.task.taskId);assert.equal(b.duplicate,true);
    const claims=await Promise.all([f.worker('ClaimTask',{workerId:'one'}),f.worker('ClaimTask',{workerId:'two'})]);
    assert.equal(claims.filter(x=>x.task).length,1);const first=claims.find(x=>x.task);
    const checkpoint={maxCursor:99,pendingVideos:[{sourceVideoId:'99999'}],vodFileId:'already-uploaded'};
    await f.worker('UpdateTask',{taskId:first.task.taskId,leaseToken:first.leaseToken,checkpoint,progress:40});
    const hidden=await f.call('CreateImport',{url:'https://www.douyin.com/video/123456789'});
    assert.equal(hidden.task.checkpoint,undefined);assert.equal(hidden.task.leaseToken,undefined);
    assert.equal((await f.call('ListTasks')).tasks[0].checkpoint,undefined);
    f.advance(301000);
    const next=await f.worker('ClaimTask',{workerId:'three'});
    assert.notEqual(next.leaseToken,first.leaseToken);assert.deepEqual(next.task.checkpoint,checkpoint);assert.equal(next.task.progress,40);
    await assert.rejects(f.worker('UpdateTask',{taskId:first.task.taskId,leaseToken:first.leaseToken,checkpoint:{maxCursor:0}}),{code:'LEASE_EXPIRED'});
    await f.worker('UpdateTask',{taskId:next.task.taskId,leaseToken:next.leaseToken,checkpoint:{classified:true},status:'completed'});
    const final=(await f.rows(COLLECTIONS.TASKS))[0];assert.equal(final.checkpoint.maxCursor,99);assert.equal(final.checkpoint.classified,true);
});

test('worker retries complete missing media through the source identity without re-reviewing or publishing',async()=>{
    const f=await fixture();const task=await f.call('CreateImport',{url:'https://www.douyin.com/video/777777'});
    const existing=await f.seed('missing-media',{sourceAwemeId:'777777',title:'尚无素材',vodFileId:'',vodURL:'',isAuthorized:false,workflowStatus:'pending_review'});
    let claimed=await f.worker('ClaimTask');
    await f.worker('UpdateTask',{taskId:task.task.taskId,leaseToken:claimed.leaseToken,status:'failed',error:{code:'MEDIA_DOWNLOAD_FAILED',message:'稍后重试'}});
    await f.call('RetryTask',{taskId:task.task.taskId});claimed=await f.worker('ClaimTask');
    const filled=await f.importDraft(claimed,{sourceAwemeId:'777777',title:'重试不应覆盖',vodFileId:'media-777',contentMetadata:{reviewStatus:'reviewed',reviewedBy:'forged'}});
    assert.equal(filled.video.videoId,existing.videoId);assert.equal(filled.video.vodFileId,'media-777');
    assert.equal(filled.video.title,'尚无素材');assert.equal(isPublicVideo(filled.video),false);
    assert.equal((await f.rows('plaza_videos')).length,1);
});

test('legacy source registration reuses the old video only when the verified asset is the same and does not reset live metadata',async()=>{
    const f=await fixture();await f.seed('legacy-source',{sourceAwemeId:'888888',vodURL:'https://1000000001.vod-qcloud.com/file-legacy-source.mp4'});
    const task=await f.call('CreateImport',{url:'https://www.douyin.com/video/888888'});const claimed=await f.worker('ClaimTask');
    const result=await f.importDraft(claimed,{sourceAwemeId:'888888',title:'不应覆盖',vodFileId:'file-legacy-source'});
    assert.equal(result.video.videoId,'legacy-source');assert.equal(result.task.duplicate,true);
    assert.equal(isPublicVideo(result.video),true);assert.equal((await f.rows('plaza_videos')).length,1);
});

test('scheduled author rounds reset transient counters and retain historical cursor and pending sources',async()=>{
    const f=await fixture();const url='https://www.douyin.com/user/author-one';
    await f.db.collection('plaza_coaches').doc('scheduled').set({id:'scheduled-author',name:'定时作者',autoFillEnabled:true,externalLinks:[{platform:'douyin',url}]});
    const taskId=`task_${crypto.createHash('sha256').update(`author:${url}`).digest('hex').slice(0,40)}`;
    const checkpoint={maxCursor:100,pendingVideos:[{id:'keep'}],exhausted:true,taskEnqueued:1,taskPages:20,latestCheckedThisTask:true,latestPendingVideos:[{id:'old-latest'}]};
    await f.db.collection(COLLECTIONS.TASKS).doc(taskId).set({taskId,kind:'author',url,status:'completed',checkpoint});
    const claimed=await f.worker('ClaimTask');assert.equal(claimed.task.taskId,taskId);
    assert.deepEqual(claimed.task.checkpoint,{maxCursor:100,pendingVideos:[{id:'keep'}],exhausted:true});
});

test('advanced feedback and its audit hide identities and contact details from manager while owner retains full evidence',async()=>{
    const f=await fixture();
    await f.db.collection('plaza_claims').doc('claim').set({videoId:'v',claimType:'coach_self',userId:'private-user',contactInfo:'private-phone',detail:'private-detail',status:'pending'});
    const manager=await f.call('GetFeedback',{},f.manager.token);assert.equal(manager.claims[0].userId,undefined);assert.equal(manager.claims[0].contactInfo,undefined);assert.equal(manager.claims[0].detail,undefined);
    const owner=await f.call('GetFeedback',{},f.owner.token);assert.equal(owner.claims[0].contactInfo,'private-phone');
    await f.call('ResolveFeedback',{kind:'claim',id:'claim',resolution:'已联系'},f.manager.token);
    const audit=await f.call('ListAudit',{},f.manager.token);assert.equal(JSON.stringify(audit).includes('private-user'),false);assert.equal(JSON.stringify(audit).includes('private-phone'),false);
});

test('author external links preserve all iOS display aliases and editor cannot change partnership tier',async()=>{
    const f=await fixture();
    const result=await f.call('SaveCoach',{coach:{id:'coach-one',name:'教练名称',tier:'official_partner',externalLinks:[{platform:'douyin',url:'https://www.douyin.com/user/x',displayId:'教练展示号'}]}});
    assert.equal(result.coach.tier,'curated');assert.equal(result.coach.externalLinks[0].displayName,'教练展示号');assert.equal(result.coach.externalLinks[0].label,'教练展示号');
});

test('installed CloudBase SDK carries transaction id through where and limit queries',async()=>{
    const {Db,CollectionReference}=require('@cloudbase/database');
    const original=Db.reqClass;const sent=[];
    Db.reqClass=class {async send(name,params){sent.push({name,params});return {data:{list:[]},requestId:'test'};}};
    try {
        await new CollectionReference({config:{}},'plaza_videos',{},'transaction-test-id').where({sourceAwemeId:'123456'}).limit(1).get();
        assert.equal(sent[0].params.transactionId,'transaction-test-id');assert.equal(sent[0].params.collectionName,'plaza_videos');
    } finally {Db.reqClass=original;}
});

test('automation is manager-only, pause keeps manual worker queues alive, and trigger only enqueues review work',async()=>{
    const f=await fixture();
    for(const name of ['GetAutomation','SetAutomation','TriggerSchedule'])await assert.rejects(f.call(name,{enabled:true}),{code:'STAFF_FORBIDDEN'});
    await f.db.collection('plaza_coaches').doc('scheduled').set({id:'auto-author',name:'作者',autoFillEnabled:true,
        externalLinks:[{platform:'douyin',url:'https://www.douyin.com/user/auto-author'}]});
    let config=await f.call('SetAutomation',{enabled:false,publishIntervalHours:2,videosPerRound:3},f.manager.token);
    assert.equal(config.automationEnabled,false);assert.equal(config.autoFillConfig.publishIntervalHours,2);
    const paused=await f.call('TriggerSchedule',{},f.manager.token);assert.equal(paused.enqueuedCount,0);
    await f.call('CreateImport',{url:'https://www.douyin.com/video/11111111'});
    assert.equal((await f.worker('GetWorkerConfig')).enabled,true);
    assert.equal((await f.worker('GetWorkerConfig')).autoFillConfig.enabled,false);
    const manual=await f.worker('ClaimTask',{workerId:'paused-worker'});assert.equal(manual.task.kind,'video');
    await f.call('SetAutomation',{enabled:true},f.manager.token);
    const triggered=await f.call('TriggerSchedule',{},f.manager.token);assert.equal(triggered.enqueuedCount,1);
    assert.equal(triggered.workerHeartbeat.workerId,'paused-worker');
    assert.equal((await f.rows('plaza_videos')).length,0);
    assert.equal((await f.rows(COLLECTIONS.AUDIT)).find(x=>x.action==='automation.save').actor.id,f.manager.actor.accountId);
});

test('legacy quality candidates join candidate inventory, support rejection and draft recovery, and disappear after source ingestion',async()=>{
    const f=await fixture();
    await f.db.collection('plaza_quality_candidates').doc('douyin_123456789').set({awemeId:'123456789',title:'待人工复核',coachId:'coach-one',qualityReview:{qualityScore:15,source:'heuristic'},status:'rejected'});
    let inventory=await f.call('ListVideos',{status:'candidate_review'});
    assert.equal(inventory.total,1);const id=inventory.videos[0].videoId;
    assert.equal(id,'candidate_douyin_123456789');assert.equal(inventory.videos[0].legacyCandidate,true);
    assert.equal(isPublicVideo(inventory.videos[0]),false);
    const detail=await f.call('VideoDetail',{videoId:id});assert.equal(detail.video.sourceURL,'https://www.douyin.com/video/123456789');
    await assert.rejects(f.call('PublishVideo',{videoId:id,expectedRevision:0}),{code:'MEDIA_REQUIRED'});
    let result=await f.call('RejectVideo',{videoId:id,expectedRevision:0,reason:'内容不适合'});
    assert.equal(result.video.workflowStatus,'rejected');
    result=await f.call('RestoreVideo',{videoId:id,expectedRevision:1});
    assert.equal(result.video.workflowStatus,'pending_review');assert.equal(result.video.isAuthorized,false);
    await f.call('CreateImport',{url:detail.video.sourceURL});const claimed=await f.worker('ClaimTask');
    const completed=await f.importDraft(claimed,{title:'已获取复核素材',sourceAwemeId:'123456789',vodFileId:'candidate-file'});
    inventory=await f.call('ListVideos',{status:'candidate_review'});
    assert.equal(inventory.total,1);assert.equal(inventory.videos[0].videoId,completed.video.videoId);
    assert.equal(inventory.videos[0].legacyCandidate,undefined);
    assert.equal(isPublicVideo(inventory.videos[0]),false);
});

test('task retry audit never persists lease or credential fields',async()=>{
    const f=await fixture();await f.call('CreateImport',{url:'https://www.douyin.com/video/987654321'});
    const claimed=await f.worker('ClaimTask');f.advance(301000);
    await f.call('RetryTask',{taskId:claimed.task.taskId});
    const audit=(await f.rows(COLLECTIONS.AUDIT)).find(entry=>entry.action==='import.retry');
    assert.equal(audit.before.leaseToken,undefined);assert.equal(JSON.stringify(audit).includes(claimed.leaseToken),false);
});

test('explicit restricted or hidden review decisions take live content offline and empty live author/category is rejected',async()=>{
    const f=await fixture();await f.seed('live-quality');
    await assert.rejects(f.call('SaveVideo',{videoId:'live-quality',expectedRevision:0,video:{coachId:''}}),{code:'LIVE_CONTENT_REQUIRED'});
    let result=await f.call('SaveVideo',{videoId:'live-quality',expectedRevision:0,video:{qualityStatus:'hidden'}});
    assert.equal(result.video.workflowStatus,'offline');assert.equal(result.video.isAuthorized,false);assert.equal(isPublicVideo(result.video),false);
    await f.seed('live-rights');
    result=await f.call('SaveVideo',{videoId:'live-rights',expectedRevision:0,video:{rightsStatus:'restricted'}});
    assert.equal(result.video.workflowStatus,'offline');assert.deepEqual(result.video.stats,{likes:2,favorites:3,views:4,comments:5});
});

test('media refresh uses stored file identity and repairs playback, cover and duration without losing same-file human review',async()=>{
    const received=[];
    const f=await fixture({mediaInfo:async input=>{
        received.push(input);
        return {success:true,mediaInfo:{vodURL:'https://1000000001.vod-qcloud.com/fresh.mp4',coverURL:'https://1000000001.vod-qcloud.com/fresh.jpg',duration:87,resolution:'1080p'}};
    }});
    const original=await f.seed('refresh',{duration:0,coverURL:'',firstAvailableAt:'2026-02-01T00:00:00Z',
        contentMetadata:{topicIds:['swing'],problemIds:['slice'],reviewStatus:'reviewed',reviewedBy:'trusted-coach',reviewedAt:'2026-02-01'},
        qualityStatus:'premium',qualityReview:{qualityScore:90,source:'manual',reviewedBy:'quality-coach',reviewedAt:'2026-02-01'}});
    const result=await f.call('RefreshMediaInfo',{videoId:'refresh',expectedRevision:0,vodFileId:'forged-file',vodURL:'https://evil.example/forged.mp4'});
    assert.deepEqual(received,[{fileId:'file-refresh'}]);
    assert.equal(result.video.vodFileId,'file-refresh');assert.equal(result.video.vodURL,'https://1000000001.vod-qcloud.com/fresh.mp4');
    assert.equal(result.video.coverURL,'https://1000000001.vod-qcloud.com/fresh.jpg');assert.equal(result.video.duration,87);assert.equal(result.video.resolution,'1080p');
    assert.equal(result.video.revision,1);assert.equal(isPublicVideo(result.video),true);
    assert.deepEqual(result.video.contentMetadata,original.contentMetadata);assert.deepEqual(result.video.qualityReview,original.qualityReview);
    assert.equal(result.video.qualityStatus,'premium');assert.equal(result.video.firstAvailableAt,original.firstAvailableAt);assert.deepEqual(result.video.stats,original.stats);
    const audit=(await f.rows(COLLECTIONS.AUDIT)).find(row=>row.action==='video.refreshMediaInfo');
    assert.equal(audit.actor.id,f.editor.actor.accountId);assert.equal(audit.before.duration,0);assert.equal(audit.after.duration,87);
    await f.seed('offline-refresh',{isAuthorized:false,status:'offline',workflowStatus:'offline'});
    assert.equal((await f.call('RefreshMediaInfo',{videoId:'offline-refresh',expectedRevision:0})).video.isAuthorized,false);
});

test('media refresh reports missing source files and unavailable media with friendly errors and no writes',async()=>{
    let mode='missing';
    const f=await fixture({mediaInfo:async()=>{
        if(mode==='throw')throw new Error('private technical error');
        if(mode==='empty')return {success:true,mediaInfo:{duration:60}};
        return {success:false,error:'internal-provider-code'};
    }});
    await f.seed('no-file',{vodFileId:''});await f.seed('not-found');
    await assert.rejects(f.call('RefreshMediaInfo',{videoId:'no-file',expectedRevision:0}),error=>error.code==='MEDIA_FILE_ID_REQUIRED'&&error.message.includes('重新上传'));
    await assert.rejects(f.call('RefreshMediaInfo',{videoId:'not-found',expectedRevision:0}),error=>error.code==='MEDIA_NOT_FOUND'&&!error.message.includes('internal-provider-code'));
    mode='throw';await assert.rejects(f.call('RefreshMediaInfo',{videoId:'not-found',expectedRevision:0}),error=>error.code==='MEDIA_UNCONFIRMED'&&!error.message.includes('technical'));
    mode='empty';await assert.rejects(f.call('RefreshMediaInfo',{videoId:'not-found',expectedRevision:0}),{code:'MEDIA_NOT_FOUND'});
    assert.equal((await f.rows(COLLECTIONS.AUDIT)).length,0);assert.equal((await f.call('VideoDetail',{videoId:'not-found'})).video.revision,0);
});

test('media refresh rechecks authorization and revision after provider lookup and rolls back if audit fails',async()=>{
    let f,mode='normal';
    f=await fixture({mediaInfo:async()=>{
        if(mode==='edit')await f.db.collection('plaza_videos').doc('refresh-race').update({revision:1,description:'其他人的修改'});
        if(mode==='disabled')await f.staff.setAccountStatus({token:f.owner.token,accountId:f.editor.actor.accountId,status:'disabled'});
        return {success:true,mediaInfo:{vodURL:'https://1000000001.vod-qcloud.com/repaired.mp4',duration:123}};
    }});
    await f.seed('refresh-race',{duration:0});
    f.db.failWriteCollection=COLLECTIONS.AUDIT;
    await assert.rejects(f.call('RefreshMediaInfo',{videoId:'refresh-race',expectedRevision:0}),/write failed/);
    assert.equal((await f.call('VideoDetail',{videoId:'refresh-race'})).video.duration,0);
    f.db.failWriteCollection=null;mode='edit';
    await assert.rejects(f.call('RefreshMediaInfo',{videoId:'refresh-race',expectedRevision:0}),{code:'EDIT_CONFLICT'});
    assert.equal((await f.call('VideoDetail',{videoId:'refresh-race'})).video.description,'其他人的修改');
    mode='disabled';
    await assert.rejects(f.call('RefreshMediaInfo',{videoId:'refresh-race',expectedRevision:1}),{code:'STAFF_SESSION_EXPIRED'});
    assert.equal((await f.rows('plaza_videos'))[0].duration,0);assert.equal((await f.rows(COLLECTIONS.AUDIT)).length,0);
});

test('manual media replacement returns to review and clears old quality credit, while identical media and editor-forged fields do not',async()=>{
    const f=await fixture();
    const review={topicIds:['swing'],problemIds:['slice'],reviewStatus:'reviewed',reviewedBy:'old-teacher',reviewedAt:'2026-01-01'};
    const qualityReview={qualityScore:90,source:'manual',reviewedBy:'old-scorer',reviewedAt:'2026-01-01'};
    const aiQualityReview={qualityScore:68,source:'llm',reason:'原素材的初始建议'};
    await f.seed('new-file',{contentMetadata:review,qualityReview,aiQualityReview,qualityStatus:'premium'});
    const changed=await f.call('SaveVideo',{videoId:'new-file',expectedRevision:0,video:{vodFileId:'different-file',
        contentMetadata:{reviewStatus:'reviewed',reviewedBy:'forged'},qualityReview:{qualityScore:99,source:'manual'}}},f.manager.token);
    assert.equal(changed.video.workflowStatus,'pending_review');assert.equal(changed.video.status,'unpublished');assert.equal(changed.video.isAuthorized,false);
    assert.equal(changed.video.contentMetadata.reviewStatus,'unreviewed');assert.equal(changed.video.contentMetadata.reviewedBy,'');assert.equal(changed.video.contentMetadata.reviewedAt,null);
    assert.deepEqual(changed.video.contentMetadata.topicIds,['swing']);assert.equal(changed.video.qualityReview.qualityScore,undefined);assert.equal(changed.video.qualityReview.reviewedBy,'');assert.equal(changed.video.qualityStatus,'standard');
    assert.equal(changed.video.aiQualityReview,null);
    await f.seed('new-url',{contentMetadata:review,qualityReview,qualityStatus:'premium'});
    const url=await f.call('SaveVideo',{videoId:'new-url',expectedRevision:0,video:{vodURL:'https://1000000001.vod-qcloud.com/different.mp4'}},f.owner.token);
    assert.equal(url.video.isAuthorized,false);assert.equal(url.video.qualityReview.qualityScore,undefined);
    await f.seed('same-media',{contentMetadata:review,qualityReview,aiQualityReview,qualityStatus:'premium'});
    const same=await f.call('SaveVideo',{videoId:'same-media',expectedRevision:0,video:{vodFileId:'file-same-media',vodURL:'https://1000000001.vod-qcloud.com/old.mp4',description:'只补充说明'}},f.manager.token);
    assert.equal(same.video.isAuthorized,true);assert.equal(same.video.contentMetadata.reviewedBy,'old-teacher');assert.equal(same.video.qualityReview.qualityScore,90);
    assert.deepEqual(same.video.aiQualityReview,aiQualityReview);
    const forged=await f.call('SaveVideo',{videoId:'same-media',expectedRevision:1,video:{vodFileId:'editor-forged',vodURL:'https://evil.example/forged.mp4'}});
    assert.equal(forged.video.vodFileId,'file-same-media');assert.equal(forged.video.isAuthorized,true);assert.equal(forged.video.qualityReview.qualityScore,90);
});

test('review buckets separate ready review and drafts from candidates without moving live, offline or rejected content',async()=>{
    const f=await fixture(),coverURL='https://1000000001.vod-qcloud.com/cover.jpg';
    const pending={workflowStatus:'pending_review',status:'unpublished',isAuthorized:false,coverURL};
    await f.seed('pending-ready',{...pending,qualityReview:{qualityScore:null}});
    await f.seed('draft-ready',{...pending,workflowStatus:'draft',vodURL:'invalid-address',playURL:'http://1000000001.vod-qcloud.com/fallback.mp4'});
    await f.seed('pending-no-media',{...pending,vodURL:'javascript:alert(1)',videoURL:'https://'});
    await f.seed('draft-no-cover',{...pending,workflowStatus:'draft',coverURL:'data:image/png;base64,not-public-media'});
    await f.seed('pending-hidden',{...pending,qualityStatus:'hidden',qualityReview:{qualityScore:88}});
    await f.seed('pending-low',{...pending,qualityReview:{qualityScore:'39'}});
    await f.seed('pending-unknown',{...pending,qualityReview:{qualityScore:''}});
    await f.seed('pending-boundary',{...pending,qualityReview:{qualityScore:40}});
    await f.seed('published-incomplete',{workflowStatus:'published',vodURL:'',coverURL:'',qualityStatus:'hidden'});
    await f.seed('published-complete',{workflowStatus:'published',coverURL,sourceAwemeId:'123456',sourceURL:'https://www.douyin.com/video/123456',
        sourcePublishTime:'2025-01-01T00:00:00Z',rightsStatus:'authorized',contentMetadata:{reviewStatus:'reviewed',reviewedBy:'teacher'}});
    await f.seed('offline-problems',{workflowStatus:'offline',status:'offline',isAuthorized:false,vodURL:'',qualityReview:{qualityScore:10}});
    await f.seed('rejected-problems',{status:'rejected',isAuthorized:false,vodURL:''});
    await f.db.collection('plaza_quality_candidates').doc('duplicate-live').set({awemeId:'123456',title:'已入库来源不重复'});
    await f.db.collection('plaza_quality_candidates').doc('unique-candidate').set({awemeId:'888888',title:'历史候选',updatedAt:2});
    await f.db.collection('plaza_quality_candidates').doc('duplicate-candidate').set({awemeId:'888888',title:'重复历史候选',updatedAt:1});
    const before=JSON.stringify(await f.rows('plaza_videos'));
    const result=await f.call('GetOverview',{status:'draft',query:'does-not-match',page:99,categoryId:'does-not-match'});
    assert.deepEqual(result.overview,{total:13,pending_review:3,candidate_review:5,media_pending:0,media_failed:0,draft:1,published:2,offline:1,rejected:1,needs_attention:1});
    const lists={};
    for(const status of ['pending_review','candidate_review','draft','published','offline','rejected','needs_attention']) {
        const list=await f.call('ListVideos',{status,pageSize:100});lists[status]=list;
        assert.equal(list.total,result.overview[status]);
        if(status!=='needs_attention')assert.ok(list.videos.every(video=>video.reviewBucket===status));
    }
    assert.deepEqual(lists.pending_review.videos.map(v=>v.videoId).sort(),['pending-boundary','pending-ready','pending-unknown']);
    assert.equal(lists.draft.videos[0].videoId,'draft-ready');
    assert.equal(lists.draft.videos[0].workflowStatus,'draft');
    const byId=Object.fromEntries(lists.candidate_review.videos.map(v=>[v.videoId,v]));
    assert.deepEqual(byId['pending-no-media'].reviewReasons,['no_media']);
    assert.deepEqual(byId['draft-no-cover'].reviewReasons,['no_cover']);
    assert.deepEqual(byId['pending-hidden'].reviewReasons,['quality_review']);
    assert.deepEqual(byId['pending-low'].reviewReasons,['quality_review']);
    assert.deepEqual(byId['candidate_unique-candidate'].reviewReasons,['no_media','no_cover','quality_review','legacy_candidate']);
    assert.equal(byId['draft-no-cover'].workflowStatus,'draft');
    assert.equal(lists.needs_attention.videos[0].videoId,'published-incomplete');
    assert.equal(JSON.stringify(await f.rows('plaza_videos')),before);
    assert.equal((await f.rows(COLLECTIONS.AUDIT)).length,0);
    const detail=await f.call('VideoDetail',{videoId:'pending-no-media'});
    assert.equal(detail.video.reviewBucket,'candidate_review');assert.equal(detail.video.workflowStatus,'pending_review');
    assert.deepEqual(detail.video.reviewReasons,['no_media']);
});

test('overview scans every inventory page and agrees with filtered list pagination after candidate deduplication',async()=>{
    const f=await fixture();
    for(let i=0;i<125;i++) {
        await f.seed(`ready-${i}`,{workflowStatus:'pending_review',isAuthorized:false,coverURL:'https://1000000001.vod-qcloud.com/cover.jpg',sourceAwemeId:String(100000+i)});
        await f.seed(`candidate-${i}`,{workflowStatus:'draft',isAuthorized:false,vodURL:'',coverURL:'https://1000000001.vod-qcloud.com/cover.jpg'});
        await f.db.collection('plaza_quality_candidates').doc(`dup-${i}`).set({awemeId:String(100000+i),title:'已有来源'});
        await f.db.collection('plaza_quality_candidates').doc(`new-${i}`).set({awemeId:String(200000+i),title:'独立候选'});
    }
    const overview=(await f.call('GetOverview')).overview;
    assert.equal(overview.total,375);assert.equal(overview.pending_review,125);assert.equal(overview.candidate_review,250);
    const ids=[];
    for(let page=1;page<=3;page++) {
        const result=await f.call('ListVideos',{status:'candidate_review',page,pageSize:100});
        assert.equal(result.total,250);ids.push(...result.videos.map(v=>v.videoId));
    }
    assert.equal(ids.length,250);assert.equal(new Set(ids).size,250);
    assert.equal((await f.call('ListVideos',{status:'pending_review',page:2,pageSize:100})).videos.length,25);
    assert.equal((await f.call('ListVideos',{status:'draft'})).total,0);
});

test('overview requires content access, does not expose raw inventory, and keeps original-time-only repairs in published attention',async()=>{
    const f=await fixture();
    await f.seed('only-date-missing',{workflowStatus:'published',sourceURL:'https://www.douyin.com/video/123456',rightsStatus:'authorized',
        categoryId:'slice',contentMetadata:{reviewStatus:'reviewed',reviewedBy:'teacher'}});
    await f.seed('complete-draft',{workflowStatus:'draft',isAuthorized:false,coverURL:'https://1000000001.vod-qcloud.com/cover.jpg'});
    await assert.rejects(f.call('GetOverview',{role:'owner'},null),{code:'STAFF_SESSION_REQUIRED'});
    const editor=await f.call('GetOverview'),manager=await f.call('GetOverview',{},f.manager.token),owner=await f.call('GetOverview',{},f.owner.token);
    assert.deepEqual(editor,manager);assert.deepEqual(editor,owner);assert.equal(editor.videos,undefined);
    assert.equal(editor.overview.needs_attention,1);assert.equal(editor.overview.draft,1);
    assert.equal((await f.call('ListVideos',{status:'needs_attention'})).videos[0].videoId,'only-date-missing');
    await f.staff.setAccountStatus({token:f.owner.token,accountId:f.editor.actor.accountId,status:'disabled'});
    await assert.rejects(f.call('GetOverview'),{code:'STAFF_SESSION_EXPIRED'});
});

test('exact task polling finds an old deduplicated task beyond page one and preserves role redaction and status filters',async()=>{
    const f=await fixture();
    for(let i=0;i<120;i++)await f.db.collection(COLLECTIONS.TASKS).doc(`task-${i}`).set({taskId:`task-${i}`,status:i===0?'completed':'queued',
        updatedAt:1000+i,resultVideoId:i===0?'existing-result':'',checkpoint:{videoInfo:{title:'来源资料'}},leaseToken:'fixture-lease',workerId:'fixture-worker'});
    const normal=await f.call('ListTasks',{pageSize:100});assert.equal(normal.total,120);assert.equal(normal.tasks.length,100);assert.ok(!normal.tasks.some(t=>t.taskId==='task-0'));
    const exact=await f.call('ListTasks',{taskId:'task-0',pageSize:100});assert.equal(exact.total,1);assert.equal(exact.tasks[0].resultVideoId,'existing-result');
    assert.equal(exact.tasks[0].checkpoint,undefined);assert.equal(exact.tasks[0].leaseToken,undefined);assert.equal(exact.tasks[0].workerId,undefined);
    assert.equal((await f.call('ListTasks',{taskId:'task-0',status:'failed'})).total,0);
    assert.equal((await f.call('ListTasks',{taskId:'not-found'})).total,0);
    const manager=await f.call('ListTasks',{taskId:'task-0',status:'completed'},f.manager.token);assert.ok(manager.tasks[0].checkpoint);assert.equal(manager.tasks[0].leaseToken,undefined);
    await f.staff.setAccountStatus({token:f.owner.token,accountId:f.editor.actor.accountId,status:'disabled'});
    await assert.rejects(f.call('ListTasks',{taskId:'task-0'}),{code:'STAFF_SESSION_EXPIRED'});
});

async function verificationLease(f,fileId='check-file') {
    const created=await f.call('CommitUpload',{fileId,video:{title:'素材检查',coachId:'coach-one',categoryId:'slice'}});
    const claim=await f.worker('ClaimTask');assert.equal(claim.task.kind,'verify_media');
    const target=await f.worker('ResolveTaskMedia',{taskId:claim.task.taskId,leaseToken:claim.leaseToken});
    const complete=(proof=f.proofFor(target.mediaTarget),extra={})=>f.worker('UpdateTask',{taskId:claim.task.taskId,leaseToken:claim.leaseToken,status:'completed',
        checkpoint:{mediaIntegrity:proof,verifiedAsset:target.asset},...extra});
    return {created,claim,target,complete};
}

test('browser proof fields cannot authorize uploads and duplicate upload commits enqueue exactly one verification task',async()=>{
    const f=await fixture();const fabricated={status:'verified',scope:'vod',checkVersion:'media-integrity-v1',videoId:'forged'};
    const input={fileId:'manual-check',video:{title:'上传',mediaIntegrity:fabricated,mediaIntegrityRequired:false,mediaRevision:0,mediaIntegrityStatus:'verified'}};
    const [a,b]=await Promise.all([f.call('CommitUpload',input),f.call('CommitUpload',input)]);
    assert.equal(a.video.videoId,b.video.videoId);assert.equal(a.video.mediaIntegrity,undefined);assert.equal(a.video.mediaIntegrityRequired,true);
    assert.equal(a.video.mediaVerification.status,'pending');assert.equal((await f.rows(COLLECTIONS.TASKS)).length,1);
    const task=(await f.rows(COLLECTIONS.TASKS))[0];assert.equal(task.kind,'verify_media');assert.equal(task.videoId,a.video.videoId);assert.equal(task.resultVideoId,a.video.videoId);
    const saved=await f.call('SaveVideo',{videoId:a.video.videoId,expectedRevision:1,video:{mediaIntegrity:fabricated,mediaIntegrityRequired:false,mediaIntegrityStatus:'verified'}});
    assert.equal(saved.video.mediaVerification.status,'pending');assert.equal(saved.video.mediaIntegrity,undefined);
    await assert.rejects(f.call('ResolveTaskMedia',{taskId:task.taskId},f.owner.token),{code:'WORKER_UNAUTHORIZED'});
});

test('proof admission rejects local, stale-format, cross-file, cross-source, wrong URL and malformed full-scan evidence',async()=>{
    const f=await fixture(),check=await verificationLease(f);
    const variants=[{scope:'local'},{schemaVersion:2},{checkVersion:'other'},{status:'passed'},{sourceId:'forged'},
        {vodFileId:'another-file'},{urlSha256:'f'.repeat(64)},{sha256:'not-a-hash'},{evidenceSha256:''},
        {fileBytes:0},{videoFrames:0},{width:0},{videoCodec:''},{expectedDuration:1},{decodedDuration:0},{verifiedAt:'invalid'}];
    for(const extra of variants)await assert.rejects(check.complete(f.proofFor(check.target.mediaTarget,extra)),{code:'MEDIA_INTEGRITY_REQUIRED'});
    await assert.rejects(f.worker('UpdateTask',{taskId:check.claim.task.taskId,leaseToken:check.claim.leaseToken,status:'needs_review'}),{code:'MEDIA_INTEGRITY_REQUIRED'});
    await assert.rejects(check.complete(f.proofFor(check.target.mediaTarget,{urlSha256:'f'.repeat(64)}),{
        checkpoint:{mediaTarget:{...check.target.mediaTarget,urlSha256:'f'.repeat(64)},mediaIntegrity:f.proofFor(check.target.mediaTarget,{urlSha256:'f'.repeat(64)})}}),{code:'MEDIA_INTEGRITY_REQUIRED'});
    assert.equal((await f.call('VideoDetail',{videoId:check.created.video.videoId})).video.mediaVerification.status,'processing');
    assert.equal((await f.rows(COLLECTIONS.TASKS))[0].status,'processing');
});

test('fresh source expected duration remains authoritative instead of shrinking to a damaged VOD header',async()=>{
    const f=await fixture({mediaInfo:async({fileId})=>({success:true,mediaInfo:{vodURL:`https://1000000001.vod-qcloud.com/${fileId}.mp4`,duration:18}})});
    await f.call('CreateImport',{url:'https://www.douyin.com/video/123456789'});const claim=await f.worker('ClaimTask');
    const target=await f.worker('ResolveTaskMedia',{taskId:claim.task.taskId,leaseToken:claim.leaseToken,vodFileId:'short-file',sourceId:'123456789',expectedDuration:195});
    assert.equal(target.asset.expectedDuration,195);assert.equal(target.asset.duration,18);
    const proof=f.proofFor(target.mediaTarget,{containerDuration:18,decodedDuration:18});
    await assert.rejects(f.worker('UpdateTask',{taskId:claim.task.taskId,leaseToken:claim.leaseToken,status:'completed',checkpoint:{mediaIntegrity:proof},
        draft:{sourceAwemeId:'123456789',vodFileId:'short-file',vodURL:target.asset.vodURL}}),{code:'MEDIA_INTEGRITY_FAILED'});
    assert.equal((await f.rows('plaza_videos')).length,0);
});

test('source drafts cannot be saved before the current lease resolves and validates their exact VOD asset',async()=>{
    const f=await fixture();await f.call('CreateImport',{url:'https://www.douyin.com/video/123456789'});const claim=await f.worker('ClaimTask');
    await assert.rejects(f.worker('UpdateTask',{taskId:claim.task.taskId,leaseToken:claim.leaseToken,status:'completed',draft:{sourceAwemeId:'123456789',vodFileId:'unverified',vodURL:'https://1000000001.vod-qcloud.com/unverified.mp4'}}),{code:'MEDIA_INTEGRITY_REQUIRED'});
    await assert.rejects(f.worker('ResolveTaskMedia',{taskId:claim.task.taskId,leaseToken:claim.leaseToken,vodFileId:'unverified',sourceId:'987654321',expectedDuration:60}),{code:'MEDIA_IDENTITY_MISMATCH'});
    const target=await f.worker('ResolveTaskMedia',{taskId:claim.task.taskId,leaseToken:claim.leaseToken,vodFileId:'verified-file',sourceId:'123456789',expectedDuration:60});
    const params={taskId:claim.task.taskId,leaseToken:claim.leaseToken,status:'completed',checkpoint:{mediaIntegrity:f.proofFor(target.mediaTarget),verifiedAsset:target.asset},
        draft:{sourceAwemeId:'123456789',vodFileId:'another-file',vodURL:target.asset.vodURL}};
    await assert.rejects(f.worker('UpdateTask',params),{code:'MEDIA_IDENTITY_MISMATCH'});
    params.draft.vodFileId='verified-file';const result=await f.worker('UpdateTask',params);
    assert.equal(result.video.mediaIntegrity.sourceId,'123456789');assert.equal(result.video.mediaVerification,undefined);
    assert.equal(result.video.mediaIntegrity.status,'verified');assert.equal(isPublicVideo(result.video),false);
    assert.equal((await f.rows('plaza_videos')).length,1);
});

async function scheduledFixture(extra={},options={}){
    const f=await fixture(),id='123456789';
    await f.db.collection('plaza_coaches').doc('coach').update({autoFillEnabled:true,externalLinks:[{platform:'douyin',url:'https://www.douyin.com/user/sec-one'}]});
    await f.db.collection('plaza_categories').doc('putt').set({id:'putt',name:'推杆',parentId:'swing'});
    const parent=await f.worker('ClaimTask');
    assert.equal(parent.task.kind,'author');
    await f.worker('UpdateTask',{taskId:parent.task.taskId,leaseToken:parent.leaseToken,status:'completed',
        checkpoint:{secUid:'sec-one'},enqueueVideos:[{sourceVideoId:id,videoInfo:{cover_url:'https://example.com/cover.jpg'}}]});
    const child=await f.worker('ClaimTask');assert.equal(child.task.source,'schedule');
    if(options.offline)await f.seed('offline-id',{sourceAwemeId:id,vodFileId:'file-123',vodURL:'https://1000000001.vod-qcloud.com/file-123.mp4',workflowStatus:'offline',status:'offline',isAuthorized:false,deleted:true});
    if(options.disabled)await f.db.collection('plaza_auto_fill').doc('config').set({enabled:false});
    const out=await f.importDraft(child,{title:'推杆距离练习',sourceAwemeId:id,vodFileId:'file-123',coachId:'coach-one',sourceAuthorId:'sec-one',qualityReview:{qualityScore:78,source:'heuristic'},...extra});
    return {f,out};
}
test('scheduled validated imports publish once, retain non-manual provenance and use catalog and source poster fallbacks',async()=>{
    const {f,out}=await scheduledFixture();
    assert.equal(out.task.stage,'published');assert.equal(isPublicVideo(out.video),true);
    assert.equal(out.video.categoryId,'putt');assert.equal(out.video.coverURL,'https://example.com/cover.jpg');
    assert.equal(out.video.publicationSource,'schedule');assert.equal(out.video.contentMetadata.reviewStatus,'unreviewed');
    assert.equal(out.video.contentMetadata.reviewedBy,'');assert.equal(out.video.qualityReview.source,'heuristic');
    assert.equal((await f.rows(COLLECTIONS.AUDIT)).filter(x=>x.action==='video.publishImport').length,1);
});
test('scheduled imports retain concrete exceptions; an existing offline item never returns to public',async()=>{
    for(const [extra,opts] of [[{rightsStatus:'restricted'},{}],[{qualityReview:{qualityScore:25}},{}],[{sourceAuthorId:'wrong'},{}],[{title:'未知主题'},{}],[{},{disabled:true}],[{},{offline:true}]]){
        const {f,out}=await scheduledFixture(extra,opts);
        assert.equal(isPublicVideo(out.video),false);
        assert.equal(out.task.stage,opts.offline?'existing_content':'publish_exception');
        if(opts.offline)assert.equal(out.video.workflowStatus,'offline');else assert.ok(out.task.publicationIssue);
        assert.equal((await f.rows(COLLECTIONS.AUDIT)).filter(x=>x.action==='video.publishImport').length,0);
    }
});
test('operator import release requires a matching completed receipt, checks revisions, and does not attest a manual review',async()=>{
    const f=await fixture();
    await f.call('CreateImport',{url:'https://www.douyin.com/video/123456789'});const claim=await f.worker('ClaimTask');
    const {video}=await f.importDraft(claim,{title:'推杆',sourceAwemeId:'123456789',vodFileId:'real-file',coachId:'coach-one',categoryId:'slice',coverURL:'https://example.com/cover.jpg',qualityReview:{qualityScore:65}});
    assert.equal(isPublicVideo(video),false);
    const p={videoId:video.videoId,taskId:claim.task.taskId,sourceId:'123456789',expectedRevision:video.revision};
    await assert.rejects(f.call('PublishReadyImport',{...p,sourceId:'other'},f.owner.token),{code:'IMPORT_MISMATCH'});
    await assert.rejects(f.call('PublishReadyImport',{...p,expectedRevision:0},f.owner.token),{code:'EDIT_CONFLICT'});
    const result=await f.call('PublishReadyImport',p,f.owner.token);assert.equal(isPublicVideo(result.video),true);
    assert.equal(result.video.publicationSource,'operator_import');assert.equal(result.video.contentMetadata.reviewedBy,'');
    assert.equal((await f.call('PublishReadyImport',p,f.owner.token)).duplicate,true);
});

test('a changed source asset cannot overwrite a nonempty legacy file or attach its new proof to the old live record',async()=>{
    const f=await fixture();await f.seed('old-live',{sourceAwemeId:'123456789'});
    await f.call('CreateImport',{url:'https://www.douyin.com/video/123456789'});const claim=await f.worker('ClaimTask');
    await assert.rejects(f.worker('ResolveTaskMedia',{taskId:claim.task.taskId,leaseToken:claim.leaseToken,vodFileId:'replacement',sourceId:'123456789',expectedDuration:60}),{code:'MEDIA_IDENTITY_CONFLICT'});
    const row=(await f.rows('plaza_videos'))[0];assert.equal(row.vodFileId,'file-old-live');assert.equal(row.mediaIntegrity,undefined);assert.equal(isPublicVideo(row),true);
});

test('media credential completion preserves concurrent editorial content and does not advance its content revision',async()=>{
    const f=await fixture(),check=await verificationLease(f);
    const before=check.created.video;
    const edited=await f.call('SaveVideo',{videoId:before.videoId,expectedRevision:before.revision,video:{title:'同时整理的标题'}});
    const completed=await check.complete();assert.equal(completed.video.title,'同时整理的标题');assert.equal(completed.video.revision,edited.video.revision);
    const next=await f.call('SaveVideo',{videoId:before.videoId,expectedRevision:edited.video.revision,video:{description:'普通说明'}});
    assert.equal(next.video.mediaVerification.status,'verified');assert.equal(next.video.mediaRevision,before.mediaRevision);assert.equal((await f.rows(COLLECTIONS.TASKS)).length,1);
});

test('late proof and old failed tasks cannot modify a replacement material or its new verification state',async()=>{
    const f=await fixture(),check=await verificationLease(f);
    const replaced=await f.call('SaveVideo',{videoId:check.created.video.videoId,expectedRevision:1,video:{vodFileId:'new-file'}},f.manager.token);
    assert.equal(replaced.video.mediaRevision,2);assert.equal(replaced.video.mediaVerification.status,'pending');
    await assert.rejects(check.complete(),{code:'MEDIA_TARGET_CHANGED'});
    await f.worker('UpdateTask',{taskId:check.claim.task.taskId,leaseToken:check.claim.leaseToken,status:'failed',error:{code:'MEDIA_INTEGRITY_FAILED',message:'旧片坏'}});
    const row=(await f.call('VideoDetail',{videoId:replaced.video.videoId})).video;
    assert.equal(row.vodFileId,'new-file');assert.equal(row.mediaVerification.status,'pending');assert.equal(row.mediaIntegrity,null);assert.equal((await f.rows('plaza_videos')).length,1);
    await assert.rejects(f.call('RetryTask',{taskId:check.claim.task.taskId}),{code:'MEDIA_TARGET_CHANGED'});
});

test('lease takeover invalidates old media targets and requires a new worker resolution before proof acceptance',async()=>{
    const f=await fixture(),check=await verificationLease(f);f.advance(301000);
    const next=await f.worker('ClaimTask',{workerId:'replacement-worker'});
    await assert.rejects(check.complete(),{code:'LEASE_EXPIRED'});
    await assert.rejects(f.worker('UpdateTask',{taskId:next.task.taskId,leaseToken:next.leaseToken,status:'completed',checkpoint:{mediaIntegrity:f.proofFor(check.target.mediaTarget)}}),{code:'MEDIA_INTEGRITY_REQUIRED'});
    const resolved=await f.worker('ResolveTaskMedia',{taskId:next.task.taskId,leaseToken:next.leaseToken});
    const completed=await f.worker('UpdateTask',{taskId:next.task.taskId,leaseToken:next.leaseToken,status:'completed',checkpoint:{mediaIntegrity:f.proofFor(resolved.mediaTarget)}});
    assert.equal(completed.video.mediaIntegrity.status,'verified');assert.equal(completed.video.revision,1);
});

test('media proof, task completion and server audit are atomic and no proof can survive audit failure',async()=>{
    const f=await fixture(),check=await verificationLease(f);f.db.failWriteCollection=COLLECTIONS.AUDIT;
    await assert.rejects(check.complete(),/write failed/);
    const row=(await f.rows('plaza_videos'))[0];assert.equal(row.mediaIntegrity,undefined);assert.equal(row.mediaIntegrityStatus,'processing');
    assert.equal((await f.rows(COLLECTIONS.TASKS))[0].status,'processing');
    f.db.failWriteCollection=null;await check.complete();
    const audit=(await f.rows(COLLECTIONS.AUDIT)).find(row=>row.action==='video.mediaVerified');assert.equal(audit.actor.role,'worker');assert.equal(audit.after.mediaIntegrity.videoId,check.created.video.videoId);
});

test('failed media checks have safe persistent status, retry the same task and remain distinct from old published inventory',async()=>{
    const f=await fixture(),check=await verificationLease(f);await f.seed('legacy-published',{coverURL:'https://1000000001.vod-qcloud.com/cover.jpg'});
    await f.worker('UpdateTask',{taskId:check.claim.task.taskId,leaseToken:check.claim.leaseToken,status:'failed',error:{code:'MEDIA_DOWNLOAD_FAILED',message:'private signed URL and transport internals'}});
    let overview=(await f.call('GetOverview')).overview;assert.equal(overview.media_failed,1);assert.equal(overview.published,1);
    const failed=(await f.call('ListVideos',{status:'media_failed'})).videos[0];assert.equal(failed.videoId,check.created.video.videoId);assert.match(failed.mediaVerification.safeMessage,/稍后重试/);assert.doesNotMatch(failed.mediaVerification.safeMessage,/private/);
    await f.call('RetryTask',{taskId:check.claim.task.taskId});
    overview=(await f.call('GetOverview')).overview;assert.equal(overview.media_pending,1);assert.equal(overview.media_failed,0);assert.equal(overview.published,1);
    assert.equal((await f.rows(COLLECTIONS.TASKS)).length,1);assert.equal((await f.call('VideoDetail',{videoId:'legacy-published'})).video.mediaVerification.status,'legacy');
});

test('CommitUpload may replace media on the original video for an editor without duplicating identity or trusting publication fields',async()=>{
    const f=await fixture(),old=await f.seed('original-upload',{contentMetadata:{reviewStatus:'reviewed',reviewedBy:'teacher'}});
    const replaced=await f.call('CommitUpload',{videoId:old.videoId,expectedRevision:0,fileId:'new-upload',video:{isAuthorized:true,workflowStatus:'published',mediaIntegrity:{status:'verified'}}});
    assert.equal(replaced.video.videoId,old.videoId);assert.equal(replaced.video.vodFileId,'new-upload');assert.equal(replaced.video.isAuthorized,false);
    assert.equal(replaced.video.contentMetadata.reviewStatus,'unreviewed');assert.equal(replaced.video.mediaVerification.status,'pending');assert.equal(replaced.video.mediaIntegrity,null);
    assert.deepEqual(replaced.video.stats,old.stats);assert.equal((await f.rows('plaza_videos')).length,1);assert.equal((await f.rows(COLLECTIONS.TASKS)).length,1);
});

test('server-authoritative media resolution rejects private, arbitrary, credentialed and non-HTTPS URLs without creating drafts',async()=>{
    for(const url of ['http://169.254.169.254/latest/meta-data','https://127.0.0.1/video.mp4','https://evil.example/video.mp4','http://1000000001.vod-qcloud.com/v.mp4','https://user:password@1000000001.vod-qcloud.com/v.mp4']) {
        const f=await fixture({mediaInfo:async()=>({success:true,mediaInfo:{vodURL:url,duration:60}})});
        await assert.rejects(f.call('CommitUpload',{fileId:'not-trusted'}),{code:'MEDIA_UNCONFIRMED'});
        assert.equal((await f.rows('plaza_videos')).length,0);assert.equal((await f.rows(COLLECTIONS.TASKS)).length,0);
    }
});

test('legacy add aliases and media or publication changes require the workbench, while same-media public edits remain compatible',async()=>{
    const fs=require('fs'),vm=require('vm'),{createRequire}=require('module');
    const db=createPlazaTestDatabase(),filename=`${__dirname}/index.js`,realRequire=createRequire(filename),module={exports:{}};
    vm.runInNewContext(fs.readFileSync(filename,'utf8'),{require:name=>name==='@cloudbase/node-sdk'?{init:()=>({database:()=>db})}:name==='nodemailer'?{createTransport:()=>({})}:realRequire(name),module,exports:module.exports,
        process:{env:{PLAZA_ADMIN_KEY:'legacy-owner-test'}},console:{log(){},error(){}},Buffer,Date,URL,URLSearchParams},{filename});
    const call=(action,params={})=>module.exports.main({action,adminKey:'legacy-owner-test',...params});
    for(const action of ['addVideo','adminAddVideo']) {
        const result=await call(action,{videoId:'new',title:'不得从旧入口新增',vodURL:'https://1000000001.vod-qcloud.com/new.mp4',isAuthorized:true});
        assert.equal(result.code,'WORKBENCH_MEDIA_REQUIRED');assert.match(result.error,/内容工作台/);
        assert.equal((await db.collection('plaza_videos').where({}).get()).data.length,0);
    }
    await db.collection('plaza_categories').doc('slice').set({id:'slice',parentId:'swing'});
    const seed=async(id,extra={})=>db.collection('plaza_videos').doc(id).set({videoId:id,title:'原公开片',vodFileId:'same-file',vodURL:'https://1000000001.vod-qcloud.com/same.mp4',isAuthorized:true,status:'published',qualityStatus:'standard',...extra});
    await seed('legacy');
    for(const action of ['updateVideo','adminUpdateVideo']) {
        assert.equal((await call(action,{videoId:'legacy',title:'普通文字分类编辑',categoryId:'slice',vodFileId:'same-file',vodURL:'https://1000000001.vod-qcloud.com/same.mp4',isAuthorized:true})).success,true);
        for(const patch of [{vodFileId:'different-file'},{vodURL:'https://1000000001.vod-qcloud.com/different.mp4'},{playURL:'https://evil.example/new.mp4'}]) {
            assert.equal((await call(action,{videoId:'legacy',...patch})).code,'WORKBENCH_MEDIA_REQUIRED');
        }
        const current=(await db.collection('plaza_videos').doc('legacy').get()).data[0];assert.equal(current.isAuthorized,true);assert.equal(current.vodFileId,'same-file');
    }
    await seed('not-public',{isAuthorized:false,status:'unpublished'});
    assert.equal((await call('updateVideo',{videoId:'not-public',isAuthorized:true})).code,'WORKBENCH_MEDIA_REQUIRED');
    await seed('restricted',{rightsStatus:'restricted'});
    assert.equal((await call('updateVideo',{videoId:'restricted',rightsStatus:'authorized'})).code,'WORKBENCH_MEDIA_REQUIRED');
    await seed('hidden',{qualityStatus:'hidden'});
    assert.equal((await call('updateVideo',{videoId:'hidden',qualityStatus:'standard'})).code,'WORKBENCH_MEDIA_REQUIRED');
    const original=db.runTransaction.bind(db);let raced=false;
    db.runTransaction=async callback=>{
        if(!raced){raced=true;await db.collection('plaza_videos').doc('legacy').update({vodFileId:'coworker-replacement'});}
        return original(callback);
    };
    assert.equal((await call('updateVideo',{videoId:'legacy',vodFileId:'same-file',title:'不能绕过事务最新素材'})).code,'WORKBENCH_MEDIA_REQUIRED');
    assert.equal((await db.collection('plaza_videos').doc('legacy').get()).data[0].vodFileId,'coworker-replacement');
});

test('adding the new verification flow never mutates or reclassifies the existing 333 published records',async()=>{
    const f=await fixture();for(let i=0;i<333;i++)await f.seed(`published-${i}`,{coverURL:'https://1000000001.vod-qcloud.com/cover.jpg'});
    const before=JSON.stringify(await f.rows('plaza_videos'));
    const overview=await f.call('GetOverview');assert.equal(overview.overview.published,333);assert.equal(overview.overview.media_pending,0);
    const published=await f.call('ListVideos',{status:'published',pageSize:100});assert.equal(published.total,333);assert.ok(published.videos.every(v=>v.mediaVerification.status==='legacy'));
    assert.equal(JSON.stringify(await f.rows('plaza_videos')),before);
    await f.call('CommitUpload',{fileId:'new-private'});
    assert.equal((await f.call('GetOverview')).overview.published,333);assert.equal((await f.call('ListVideos',{status:'media_pending'})).total,1);
    const old=(await f.rows('plaza_videos')).filter(v=>v.videoId.startsWith('published-'));assert.equal(JSON.stringify(old),before);
});

test('failed or pending integrity takes priority over missing covers and screening issues, while checked coverless media remains candidate',async()=>{
    const f=await fixture(),check=await verificationLease(f,'coverless');
    await f.call('SaveVideo',{videoId:check.created.video.videoId,expectedRevision:1,video:{coverURL:'',qualityStatus:'hidden'}});
    let detail=(await f.call('VideoDetail',{videoId:check.created.video.videoId})).video;
    assert.equal(detail.reviewBucket,'media_pending');assert.deepEqual(detail.reviewReasons,['no_cover','quality_review']);
    await f.worker('UpdateTask',{taskId:check.claim.task.taskId,leaseToken:check.claim.leaseToken,status:'failed',error:{code:'MEDIA_INTEGRITY_FAILED',message:'不完整'}});
    detail=(await f.call('VideoDetail',{videoId:check.created.video.videoId})).video;assert.equal(detail.reviewBucket,'media_failed');
    let stats=(await f.call('GetOverview')).overview;assert.equal(stats.media_failed,1);assert.equal(stats.candidate_review,0);
    await f.call('RetryTask',{taskId:check.claim.task.taskId});await f.completeMedia();
    detail=(await f.call('VideoDetail',{videoId:check.created.video.videoId})).video;assert.equal(detail.mediaVerification.status,'verified');assert.equal(detail.reviewBucket,'candidate_review');
    for(const state of ['published','offline','rejected'])await f.seed(`keep-${state}`,{workflowStatus:state,status:state,isAuthorized:state==='published',coverURL:'',mediaIntegrityRequired:true,mediaIntegrityStatus:'failed'});
    stats=(await f.call('GetOverview')).overview;assert.equal(stats.published,1);assert.equal(stats.offline,1);assert.equal(stats.rejected,1);assert.equal(stats.media_failed,3);assert.equal(stats.candidate_review,1);
    assert.equal((await f.call('ListVideos',{status:'media_failed'})).total,3);
});

test('proof file bytes must match authoritative VOD size when available and size alone never replaces full-scan attestation',async()=>{
    const f=await fixture({mediaInfo:async({fileId})=>({success:true,mediaInfo:{vodURL:`https://1000000001.vod-qcloud.com/${fileId}.mp4`,duration:60,size:50000}})});
    const check=await verificationLease(f);assert.equal(check.target.mediaTarget.expectedFileBytes,50000);
    await assert.rejects(check.complete(),{code:'MEDIA_INTEGRITY_FAILED'});
    await assert.rejects(check.complete(f.proofFor(check.target.mediaTarget,{fileBytes:50000,videoFrames:0})),{code:'MEDIA_INTEGRITY_REQUIRED'});
    const result=await check.complete(f.proofFor(check.target.mediaTarget,{fileBytes:50000}));
    assert.equal(result.video.mediaExpectedFileBytes,50000);assert.equal(result.video.mediaIntegrity.fileBytes,50000);
});

test('CheckMedia gives legacy published content a deduplicated real verification task without touching publication or editorial review',async()=>{
    const f=await fixture();const original=await f.seed('legacy-check',{vodURL:'https://1000000001.vod-qcloud.com/file-legacy-check.mp4',
        contentMetadata:{reviewStatus:'reviewed',reviewedBy:'teacher'},qualityReview:{qualityScore:88,source:'manual'},qualityStatus:'premium'});
    const params={videoId:original.videoId,expectedVodFileId:original.vodFileId,expectedMediaRevision:0};
    const results=await Promise.all([f.call('CheckMedia',params),f.call('CheckMedia',params)]);
    assert.equal(results.filter(result=>result.duplicate).length,1);assert.equal(results[0].task.taskId,results[1].task.taskId);
    assert.equal((await f.rows(COLLECTIONS.TASKS)).length,1);assert.equal(results[0].video.mediaVerification.status,'pending');
    assert.equal(results[0].video.reviewBucket,'published');assert.equal(results[0].video.revision,0);assert.equal(results[0].video.mediaRevision,0);
    assert.equal(isPublicVideo(results[0].video),true);assert.deepEqual(results[0].video.contentMetadata,original.contentMetadata);assert.deepEqual(results[0].video.qualityReview,original.qualityReview);
    assert.deepEqual(results[0].video.stats,original.stats);assert.equal(results[0].video.publishTime,original.publishTime);
    const claim=await f.worker('ClaimTask');
    const again=await f.call('CheckMedia',params);assert.equal(again.duplicate,true);assert.equal(again.task.status,'processing');assert.equal(again.task.leaseToken,undefined);
    assert.equal((await f.rows(COLLECTIONS.TASKS))[0].leaseToken,claim.leaseToken);assert.equal(again.video.mediaVerification.status,'processing');
    const target=await f.worker('ResolveTaskMedia',{taskId:claim.task.taskId,leaseToken:claim.leaseToken});
    const checked=await f.worker('UpdateTask',{taskId:claim.task.taskId,leaseToken:claim.leaseToken,status:'completed',checkpoint:{mediaIntegrity:f.proofFor(target.mediaTarget)}});
    assert.equal(checked.video.mediaIntegrity.status,'verified');assert.equal(checked.video.revision,original.revision);assert.equal(isPublicVideo(checked.video),true);
});

test('published failures stay public and are visible in overlapping failed and pending filters and overview counts',async()=>{
    const f=await fixture();await f.seed('public-failed',{coverURL:'',vodURL:'https://1000000001.vod-qcloud.com/file-public-failed.mp4'});
    await f.seed('untouched-legacy');
    await f.call('CheckMedia',{videoId:'public-failed'});
    let stats=(await f.call('GetOverview')).overview;
    assert.equal(stats.total,2);assert.equal(stats.published,2);assert.equal(stats.media_pending,1);assert.equal(stats.media_failed,0);
    const pending=await f.call('ListVideos',{status:'media_pending'});assert.equal(pending.total,1);assert.equal(pending.videos[0].reviewBucket,'published');
    const claim=await f.worker('ClaimTask');await f.worker('UpdateTask',{taskId:claim.task.taskId,leaseToken:claim.leaseToken,status:'failed',error:{code:'MEDIA_INTEGRITY_FAILED',message:'worker详细信息不展示'}});
    const video=(await f.call('VideoDetail',{videoId:'public-failed'})).video;
    assert.equal(video.mediaVerification.status,'failed');assert.equal(video.reviewBucket,'published');assert.equal(video.revision,0);assert.equal(isPublicVideo(video),true);
    stats=(await f.call('GetOverview')).overview;assert.equal(stats.published,2);assert.equal(stats.media_failed,1);assert.equal(stats.media_pending,0);
    const failed=await f.call('ListVideos',{status:'media_failed'});assert.equal(failed.total,1);assert.equal(failed.videos[0].videoId,'public-failed');
    assert.equal((await f.call('ListVideos',{status:'published'})).total,2);
    const retry=await f.call('CheckMedia',{videoId:'public-failed',expectedVodFileId:'file-public-failed',expectedMediaRevision:0});
    assert.equal(retry.task.taskId,claim.task.taskId);assert.equal(retry.task.status,'queued');assert.equal(retry.video.mediaVerification.status,'pending');assert.equal(isPublicVideo(retry.video),true);
});

test('CheckMedia rejects changed media CAS and missing identity without creating a task or changing any record',async()=>{
    const f=await fixture();await f.seed('cas-check');const before=JSON.stringify(await f.rows('plaza_videos'));
    for(const extra of [{expectedVodFileId:'stale-file'},{expectedMediaRevision:1},{expectedMediaRevision:'not-a-number'}]) {
        await assert.rejects(f.call('CheckMedia',{videoId:'cas-check',...extra}),{code:'MEDIA_TARGET_CHANGED'});
    }
    assert.equal(JSON.stringify(await f.rows('plaza_videos')),before);assert.equal((await f.rows(COLLECTIONS.TASKS)).length,0);
    await assert.rejects(f.call('CheckMedia',{videoId:'cas-check'},null),{code:'STAFF_SESSION_REQUIRED'});
    await f.seed('without-file',{vodFileId:''});await assert.rejects(f.call('CheckMedia',{videoId:'without-file'}),{code:'MEDIA_FILE_ID_REQUIRED'});
    assert.equal((await f.rows(COLLECTIONS.TASKS)).length,0);
});

test('explicit rechecking clears a verified proof and reuses the same completed task without advancing material or editorial revision',async()=>{
    const f=await fixture(),check=await verificationLease(f);await check.complete();
    const before=(await f.call('VideoDetail',{videoId:check.created.video.videoId})).video;assert.equal(before.mediaVerification.status,'verified');
    const result=await f.call('CheckMedia',{videoId:before.videoId,expectedVodFileId:before.vodFileId,expectedMediaRevision:before.mediaRevision});
    assert.equal(result.task.taskId,check.claim.task.taskId);assert.equal(result.task.status,'queued');assert.equal(result.duplicate,false);
    assert.equal(result.video.mediaIntegrity,null);assert.equal(result.video.mediaVerification.status,'pending');
    assert.equal(result.video.revision,before.revision);assert.equal(result.video.mediaRevision,before.mediaRevision);assert.deepEqual(result.video.contentMetadata,before.contentMetadata);
    await assert.rejects(check.complete(),{code:'LEASE_EXPIRED'});
    await f.completeMedia();assert.equal((await f.call('VideoDetail',{videoId:before.videoId})).video.mediaVerification.status,'verified');
    assert.equal((await f.rows(COLLECTIONS.TASKS)).length,1);
});

test('CheckMedia atomically rolls back task creation and proof invalidation if its server audit fails',async()=>{
    const f=await fixture(),check=await verificationLease(f);await check.complete();
    const before=JSON.stringify(await f.rows('plaza_videos')),tasksBefore=JSON.stringify(await f.rows(COLLECTIONS.TASKS));
    f.db.failWriteCollection=COLLECTIONS.AUDIT;
    await assert.rejects(f.call('CheckMedia',{videoId:check.created.video.videoId}),/write failed/);
    assert.equal(JSON.stringify(await f.rows('plaza_videos')),before);assert.equal(JSON.stringify(await f.rows(COLLECTIONS.TASKS)),tasksBefore);
});

test('old-version or stale-fingerprint credentials never render verified merely because stored status says verified',async()=>{
    const f=await fixture(),check=await verificationLease(f);await check.complete();
    const id=check.created.video.videoId,ref=f.db.collection('plaza_videos').doc(id),valid=(await ref.get()).data[0];
    await ref.update({mediaIntegrity:{...valid.mediaIntegrity,checkVersion:'retired-media-check'},mediaIntegrityStatus:'verified'});
    let detail=(await f.call('VideoDetail',{videoId:id})).video;assert.equal(detail.mediaVerification.status,'pending');assert.equal(detail.reviewBucket,'media_pending');
    await ref.update({mediaIntegrity:valid.mediaIntegrity,vodURL:'https://1000000001.vod-qcloud.com/replaced-outside-workbench.mp4',mediaIntegrityStatus:'verified'});
    detail=(await f.call('VideoDetail',{videoId:id})).video;assert.equal(detail.mediaVerification.status,'pending');
    await f.seed('untouched-proof-legacy',{mediaIntegrityRequired:false,mediaIntegrityStatus:'verified',mediaIntegrity:{checkVersion:'old',status:'verified'}});
    assert.equal((await f.call('VideoDetail',{videoId:'untouched-proof-legacy'})).video.mediaVerification.status,'legacy');
});

test('same-file automatic reuse may fill missing cover and duration without changing material revision or rejecting its fresh proof',async()=>{
    const f=await fixture();const original=await f.seed('same-file-fill',{sourceAwemeId:'123456789',mediaRevision:4,
        vodURL:'https://1000000001.vod-qcloud.com/file-same-file-fill.mp4',coverURL:'',duration:0,
        contentMetadata:{reviewStatus:'reviewed',reviewedBy:'existing-teacher'},qualityReview:{qualityScore:90,source:'manual'}});
    await f.call('CreateImport',{url:'https://www.douyin.com/video/123456789'});const claim=await f.worker('ClaimTask');
    const result=await f.importDraft(claim,{sourceAwemeId:'123456789',vodFileId:original.vodFileId,duration:60,
        coverURL:'https://1000000001.vod-qcloud.com/filled-cover.jpg',title:'不得覆盖原标题'});
    assert.equal(result.task.duplicate,true);assert.equal(result.video.videoId,original.videoId);assert.equal(result.video.mediaRevision,4);
    assert.equal(result.video.duration,60);assert.equal(result.video.coverURL,'https://1000000001.vod-qcloud.com/filled-cover.jpg');
    assert.equal(result.video.mediaIntegrity.status,'verified');assert.equal(result.video.mediaIntegrity.mediaRevision,4);assert.equal(isPublicVideo(result.video),true);
    assert.deepEqual(result.video.contentMetadata,original.contentMetadata);assert.deepEqual(result.video.qualityReview,original.qualityReview);assert.deepEqual(result.video.stats,original.stats);
    assert.equal((await f.rows('plaza_videos')).length,1);
});

test('a duplicate upload filling only cover and duration preserves an already valid credential and does not enqueue a new check',async()=>{
    const f=await fixture(),check=await verificationLease(f,'same-verified');await check.complete();
    const ref=f.db.collection('plaza_videos').doc(check.created.video.videoId);await ref.update({coverURL:'',duration:0});
    const before=(await ref.get()).data[0];const repeated=await f.call('CommitUpload',{fileId:'same-verified'});
    assert.equal(repeated.duplicate,true);assert.equal(repeated.video.videoId,before.videoId);assert.equal(repeated.video.duration,60);
    assert.equal(repeated.video.mediaRevision,before.mediaRevision);assert.deepEqual(repeated.video.mediaIntegrity,before.mediaIntegrity);assert.equal(repeated.video.mediaVerification.status,'verified');
    assert.equal(repeated.video.mediaVerification.taskId,check.claim.task.taskId);assert.equal((await f.rows(COLLECTIONS.TASKS)).length,1);assert.equal((await f.rows(COLLECTIONS.TASKS))[0].status,'completed');
});

test('late same-file upload metadata can arrive while a check is processing without invalidating its resolved target',async()=>{
    let metadataReady=false;const f=await fixture({mediaInfo:async({fileId})=>({success:true,mediaInfo:{vodURL:`https://1000000001.vod-qcloud.com/${fileId}.mp4`,
        duration:metadataReady?60:0,coverURL:metadataReady?'https://1000000001.vod-qcloud.com/ready-cover.jpg':''}})});
    const created=await f.call('CommitUpload',{fileId:'late-metadata'});metadataReady=true;
    const claim=await f.worker('ClaimTask'),resolved=await f.worker('ResolveTaskMedia',{taskId:claim.task.taskId,leaseToken:claim.leaseToken});
    const repeated=await f.call('CommitUpload',{fileId:'late-metadata'});
    assert.equal(repeated.video.mediaRevision,created.video.mediaRevision);assert.equal(repeated.video.mediaVerification.status,'processing');assert.equal(repeated.video.duration,60);
    const completed=await f.worker('UpdateTask',{taskId:claim.task.taskId,leaseToken:claim.leaseToken,status:'completed',checkpoint:{mediaIntegrity:f.proofFor(resolved.mediaTarget),verifiedAsset:resolved.asset}});
    assert.equal(completed.video.mediaIntegrity.status,'verified');assert.equal(completed.video.mediaRevision,1);assert.equal((await f.rows(COLLECTIONS.TASKS)).length,1);
});

async function repairFixture(extra={},options={}) {
    const entry=REPAIR_ALLOWLIST['fixture-repair-video'];
    const f=await fixture({mediaInfo:async({fileId})=>({success:true,mediaInfo:{vodURL:`https://1000000001.vod-qcloud.com/${fileId}.mp4`,
        coverURL:'https://1000000001.vod-qcloud.com/new-cover.jpg',duration:entry.expectedDuration,size:entry.fileBytes,resolution:'1080x1920'}}),...options});
    await f.seed(entry.videoId,{sourceAwemeId:entry.sourceId,vodFileId:entry.oldVodFileId,vodURL:entry.oldVodURL,
        workflowStatus:'published',status:'active',revision:7,mediaRevision:2,coverURL:'https://1000000001.vod-qcloud.com/editor-cover.jpg',
        qualityStatus:'premium',qualityReview:{qualityScore:89,source:'manual',reviewedBy:'old-human',reviewedAt:'2026-03-01'},
        contentMetadata:{reviewStatus:'reviewed',reviewedBy:'old-teacher',reviewedAt:'2026-03-02',topicIds:['swing']},...extra});
    const sourceIdentityId=crypto.createHash('sha256').update(`douyin:${entry.sourceId}`).digest('hex');
    await f.db.collection(COLLECTIONS.IDENTITIES).doc(sourceIdentityId).set({identity:`douyin:${entry.sourceId}`,documentId:entry.videoId,videoId:entry.videoId});
    const params={videoId:entry.videoId,expectedRevision:7,expectedMediaRevision:2,expectedOldVodFileId:entry.oldVodFileId,
        expectedOldVodURL:entry.oldVodURL,newVodFileId:'1000000000002222'};
    const prepare=(patch={},token=f.owner.token)=>f.call('PrepareMediaRepair',{...params,...patch},token);
    const claim=()=>f.worker('ClaimTask',{workerCapabilities:['repair_media_v1']});
    const resolve=task=>f.worker('ResolveTaskMedia',{taskId:task.task.taskId,leaseToken:task.leaseToken});
    const complete=(task,target,proofPatch={})=>f.worker('UpdateTask',{taskId:task.task.taskId,leaseToken:task.leaseToken,status:'completed',
        checkpoint:{mediaIntegrity:f.proofFor(target.mediaTarget,{sha256:entry.sha256,fileBytes:entry.fileBytes,...proofPatch}),verifiedAsset:target.asset}});
    return {...f,entry,params,prepare,claim,resolve,complete,sourceIdentityId};
}

test('the isolated repair fixture is immutable and binds unique source/video assets',()=>{
    const entries=Object.values(REPAIR_ALLOWLIST);assert.equal(entries.length,1);assert.equal(new Set(entries.map(x=>x.sourceId)).size,1);
    assert.equal(new Set(entries.map(x=>x.oldVodFileId)).size,1);assert.equal(Object.isFrozen(REPAIR_ALLOWLIST),true);
    for(const entry of entries){assert.match(entry.sha256,/^[a-f0-9]{64}$/);assert.ok(entry.fileBytes>0);assert.ok(entry.expectedDuration>0);assert.equal(Object.isFrozen(entry),true);}
});

test('only an owner can prepare frozen historical repairs with all explicit old-asset and revision guards',async()=>{
    const f=await repairFixture(),before=await f.rows('plaza_videos');
    for(const token of [f.editor.token,f.manager.token])await assert.rejects(f.prepare({role:'owner'},token),{code:'STAFF_FORBIDDEN'});
    await assert.rejects(f.prepare({videoId:'not-in-cohort'}),{code:'MEDIA_REPAIR_NOT_ALLOWED'});
    for(const patch of [{expectedRevision:undefined},{expectedMediaRevision:undefined},{expectedOldVodFileId:'wrong'},
        {expectedOldVodURL:'https://1000000001.vod-qcloud.com/wrong.mp4'},{newVodFileId:f.entry.oldVodFileId}]) {
        await assert.rejects(f.prepare(patch),{code:'MEDIA_REPAIR_GUARD_REQUIRED'});
    }
    await assert.rejects(f.prepare({expectedRevision:6}),{code:'MEDIA_TARGET_CHANGED'});
    await assert.rejects(f.prepare({expectedMediaRevision:1}),{code:'MEDIA_TARGET_CHANGED'});
    assert.deepEqual(await f.rows('plaza_videos'),before);assert.equal((await f.rows(COLLECTIONS.TASKS)).length,0);
});

test('repair preparation validates authority size and rejects a candidate already owned by another video',async()=>{
    const bad=await repairFixture({}, {mediaInfo:async()=>({success:true,mediaInfo:{vodURL:'https://1000000001.vod-qcloud.com/new.mp4',duration:235,size:123}})});
    await assert.rejects(bad.prepare(),{code:'MEDIA_INTEGRITY_FAILED'});assert.equal((await bad.rows(COLLECTIONS.TASKS)).length,0);
    const f=await repairFixture();await f.seed('another',{vodFileId:f.params.newVodFileId});
    await assert.rejects(f.prepare(),{code:'MEDIA_IDENTITY_CONFLICT'});assert.equal((await f.rows(COLLECTIONS.TASKS)).length,0);
});

test('repair preparation and processing leave the original video untouched; retries deduplicate and old workers cannot claim it',async()=>{
    const f=await repairFixture(),before=await f.rows('plaza_videos'),sourceBefore=(await f.rows(COLLECTIONS.IDENTITIES))[0];
    const [a,b]=await Promise.all([f.prepare(),f.prepare()]);assert.equal(a.task.taskId,b.task.taskId);assert.equal(Number(a.duplicate)+Number(b.duplicate),1);
    assert.equal((await f.rows(COLLECTIONS.TASKS)).length,1);assert.deepEqual(await f.rows('plaza_videos'),before);
    assert.equal((await f.worker('ClaimTask')).task,null);
    const claim=await f.claim();assert.equal(claim.task.kind,'repair_media');await f.resolve(claim);
    assert.deepEqual(await f.rows('plaza_videos'),before);
    assert.deepEqual((await f.rows(COLLECTIONS.IDENTITIES)).find(x=>x._id===f.sourceIdentityId),sourceBefore);
});

test('successful repair swaps only verified full-source media in place and archives human review without inventing a new review',async()=>{
    const f=await repairFixture({aiQualityReview:{qualityScore:58,source:'llm'}});await f.db.collection('plaza_comments').doc('existing-comment').set({videoId:f.entry.videoId,text:'保留评论'});
    await f.db.collection('plaza_likes').doc('existing-like').set({videoId:f.entry.videoId,userId:'existing-user'});
    const before=(await f.rows('plaza_videos'))[0],sourceBefore=(await f.rows(COLLECTIONS.IDENTITIES))[0];
    await f.prepare();const claim=await f.claim(),target=await f.resolve(claim);
    assert.equal(target.asset.vodFileId,f.params.newVodFileId);assert.equal(target.asset.expectedDuration,f.entry.expectedDuration);
    assert.equal(target.mediaTarget.expectedSha256,f.entry.sha256);assert.equal(target.mediaTarget.mediaRevision,3);
    const result=await f.complete(claim,target),video=result.video;
    assert.equal(video.videoId,before.videoId);assert.equal(video.vodFileId,f.params.newVodFileId);assert.equal(video.vodURL,target.asset.vodURL);
    assert.equal(video.mediaIntegrity.sha256,f.entry.sha256);assert.equal(video.mediaIntegrity.scope,'vod');assert.equal(video.revision,8);assert.equal(video.mediaRevision,3);
    for(const key of ['workflowStatus','status','isAuthorized','categoryId','parentCategoryId','coachId','stats','publishTime','coverURL','qualityStatus'])assert.deepEqual(video[key],before[key],key);
    assert.equal(isPublicVideo(video),true);assert.equal(video.contentMetadata.reviewStatus,'unreviewed');assert.equal(video.contentMetadata.reviewedBy,'');
    assert.deepEqual(video.contentMetadata.topicIds,before.contentMetadata.topicIds);assert.equal(video.qualityReview.qualityScore,undefined);assert.equal(video.qualityReview.reviewedBy,'');
    assert.deepEqual(video.mediaRepair.previousReview.contentMetadata,before.contentMetadata);assert.deepEqual(video.mediaRepair.previousReview.qualityReview,before.qualityReview);
    assert.equal(video.aiQualityReview,null);assert.deepEqual(video.mediaRepair.previousReview.aiQualityReview,before.aiQualityReview);
    assert.equal(video.mediaRepair.previousReview.vodFileId,before.vodFileId);assert.equal(video.mediaRepair.previousReview.mediaRevision,2);assert.equal(video.mediaRepair.humanReview,'not_performed');
    assert.equal(video.mediaRepair.previousAsset.vodURL,before.vodURL);assert.equal(result.task.status,'completed');assert.equal(result.task.leaseToken,'');
    assert.equal((await f.rows('plaza_videos')).length,1);assert.equal((await f.rows('plaza_comments')).length,1);assert.equal((await f.rows('plaza_likes')).length,1);
    assert.deepEqual((await f.rows(COLLECTIONS.IDENTITIES)).find(x=>x._id===f.sourceIdentityId),sourceBefore);
    const audits=(await f.rows(COLLECTIONS.AUDIT)).filter(x=>x.action==='video.mediaRepaired');assert.equal(audits.length,1);
    assert.equal(audits[0].before.vodFileId,before.vodFileId);assert.equal(audits[0].after.vodFileId,f.params.newVodFileId);
    await assert.rejects(f.call('SaveVideo',{videoId:before.videoId,expectedRevision:7,video:{title:'过期编辑'}}),{code:'EDIT_CONFLICT'});
});

test('bad or unavailable repair candidates fail only the task; owner retry keeps original publication unchanged',async()=>{
    const f=await repairFixture(),before=await f.rows('plaza_videos');await f.prepare();const claim=await f.claim();
    const failed=await f.worker('UpdateTask',{taskId:claim.task.taskId,leaseToken:claim.leaseToken,status:'failed',error:{code:'MEDIA_INTEGRITY_FAILED',message:'素材不完整',retryable:true}});
    assert.equal(failed.task.status,'failed');assert.deepEqual(await f.rows('plaza_videos'),before);
    await assert.rejects(f.call('RetryTask',{taskId:claim.task.taskId},f.manager.token),{code:'STAFF_FORBIDDEN'});
    await f.call('RetryTask',{taskId:claim.task.taskId},f.owner.token);assert.deepEqual(await f.rows('plaza_videos'),before);
    const retry=await f.claim(),target=await f.resolve(retry);await f.complete(retry,target);
    assert.equal((await f.rows('plaza_videos'))[0].vodFileId,f.params.newVodFileId);
});

test('repair rejects missing proof, altered source hash, size and a lost lease without changing the original',async()=>{
    const f=await repairFixture(),before=await f.rows('plaza_videos');await f.prepare();const claim=await f.claim(),target=await f.resolve(claim);
    await assert.rejects(f.worker('UpdateTask',{taskId:claim.task.taskId,leaseToken:claim.leaseToken,status:'completed'}),{code:'MEDIA_INTEGRITY_REQUIRED'});
    for(const patch of [{sha256:'c'.repeat(64)},{fileBytes:f.entry.fileBytes-1}])await assert.rejects(f.complete(claim,target,patch),{code:'MEDIA_INTEGRITY_FAILED'});
    await assert.rejects(f.complete(claim,target,{sourceId:'different'}),{code:'MEDIA_INTEGRITY_REQUIRED'});
    assert.deepEqual(await f.rows('plaza_videos'),before);
    f.advance(301000);await assert.rejects(f.complete(claim,target),{code:'LEASE_EXPIRED'});
    const second=await f.claim();assert.notEqual(second.leaseToken,claim.leaseToken);
    await assert.rejects(f.complete(second,target),{code:'MEDIA_INTEGRITY_REQUIRED'});
    await f.complete(second,await f.resolve(second));
});

test('any concurrent editorial change aborts the final repair CAS instead of overwriting a colleague',async()=>{
    const f=await repairFixture();await f.prepare();const claim=await f.claim(),target=await f.resolve(claim);
    const saved=await f.call('SaveVideo',{videoId:f.entry.videoId,expectedRevision:7,video:{title:'同事刚修改标题'}});
    const before=await f.rows('plaza_videos');await assert.rejects(f.complete(claim,target),{code:'MEDIA_TARGET_CHANGED'});
    assert.deepEqual(await f.rows('plaza_videos'),before);assert.equal(saved.video.vodFileId,f.entry.oldVodFileId);assert.equal(isPublicVideo(saved.video),true);
});

test('repair validates source and new media identity locks again at commit',async()=>{
    for(const which of ['source','candidate']) {
        const f=await repairFixture();await f.prepare();const claim=await f.claim(),target=await f.resolve(claim),before=await f.rows('plaza_videos');
        const id=which==='source'?f.sourceIdentityId:crypto.createHash('sha256').update(`vod:${f.params.newVodFileId}`).digest('hex');
        await f.db.collection(COLLECTIONS.IDENTITIES).doc(id).set({identity:which,documentId:'other',videoId:'other'});
        await assert.rejects(f.complete(claim,target),{code:'MEDIA_IDENTITY_CONFLICT'});assert.deepEqual(await f.rows('plaza_videos'),before);
    }
});

test('repair transaction atomically rolls back candidate reservation and all swap effects if audit cannot persist',async()=>{
    const f=await repairFixture(),before=await f.rows('plaza_videos');f.db.failWriteCollection=COLLECTIONS.AUDIT;
    await assert.rejects(f.prepare(),/write failed/);assert.equal((await f.rows(COLLECTIONS.TASKS)).length,0);assert.equal((await f.rows(COLLECTIONS.IDENTITIES)).length,1);
    f.db.failWriteCollection=null;await f.prepare();const claim=await f.claim(),target=await f.resolve(claim);f.db.failWriteCollection=COLLECTIONS.AUDIT;
    await assert.rejects(f.complete(claim,target),/write failed/);assert.deepEqual(await f.rows('plaza_videos'),before);
    const task=(await f.rows(COLLECTIONS.TASKS))[0];assert.equal(task.status,'processing');assert.equal(task.leaseToken,claim.leaseToken);
    const candidate=(await f.rows(COLLECTIONS.IDENTITIES)).find(x=>x.repairTaskId);assert.equal(candidate.reservedForRepair,true);
});

test('repair never promotes offline, rejected or hidden content and cannot enqueue unrelated content',async()=>{
    for(const extra of [{workflowStatus:'offline',status:'offline',isAuthorized:false},{workflowStatus:'rejected',status:'rejected',isAuthorized:false},
        {qualityStatus:'hidden',isAuthorized:true},{qualityReview:{status:'hidden'},isAuthorized:true},
        {contentMetadata:{reviewStatus:'rejected'},isAuthorized:true}]) {
        const f=await repairFixture(extra);await f.prepare();const claim=await f.claim(),target=await f.resolve(claim);
        await assert.rejects(f.worker('UpdateTask',{taskId:claim.task.taskId,leaseToken:claim.leaseToken,enqueueVideos:[{sourceVideoId:'123456',url:'https://www.douyin.com/video/123456'}]}),{code:'INVALID_TASK'});
        const result=await f.complete(claim,target);assert.equal(isPublicVideo(result.video),false);
        for(const [key,value]of Object.entries(extra)) {
            if(key==='qualityReview')assert.equal(result.video.qualityReview.status,value.status);
            else if(key==='contentMetadata')assert.equal(result.video.contentMetadata.reviewStatus,value.reviewStatus);
            else assert.equal(result.video[key],value);
        }
        assert.equal((await f.rows('plaza_videos')).length,1);assert.equal((await f.rows(COLLECTIONS.TASKS)).length,1);
    }
});

test('historical repair cannot silently expand low-score recommendation eligibility by archiving the old score',async()=>{
    const f=await repairFixture({qualityStatus:'standard',qualityReview:{qualityScore:20,source:'automation'}});
    const before=await f.rows('plaza_videos');assert.equal(isPublicVideo(before[0]),true);assert.equal(isEligible(before[0]),false);
    await f.prepare();const claim=await f.claim(),target=await f.resolve(claim);
    await assert.rejects(f.complete(claim,target),{code:'MEDIA_REPAIR_POLICY_CONFLICT'});assert.deepEqual(await f.rows('plaza_videos'),before);
});
