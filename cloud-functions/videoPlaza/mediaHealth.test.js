'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const crypto=require('crypto');
const {createPlazaTestDatabase}=require('../testSupport/plazaDatabase');
const {createContentWorkbench,COLLECTIONS}=require('./contentWorkbench');
const {weekKey,nextScheduledAt,durationExpectation}=require('./mediaHealth');
const {isPublicVideo}=require('./publicSource');
const hash=value=>crypto.createHash('sha256').update(value).digest('hex');

async function fixture(options={}) {
    let time=Date.UTC(2026,11,1,8);const db=createPlazaTestDatabase(),metadata=new Map();
    const actor=token=>{
        if(!['owner','editor'].includes(token))throw Object.assign(new Error('required'),{code:'STAFF_SESSION_REQUIRED'});
        return {id:token,accountId:token,displayName:token,role:token,capabilities:['content.read','content.edit',...(token==='owner'?['content.advanced']:[])]};
    };
    const staff={authenticateIn:async({token})=>actor(token),requireCapability:async({token,capability})=>{const value=actor(token);if(!value.capabilities.includes(capability))throw Object.assign(new Error('forbidden'),{code:'STAFF_FORBIDDEN'});return value;}};
    const mediaInfo=async({fileId})=>({success:true,mediaInfo:metadata.get(fileId)||{vodURL:`https://1000000001.vod-qcloud.com/${fileId}.mp4`,size:12000,duration:60,resolution:'720x1280'}});
    const service=createContentWorkbench(db,staff,{now:()=>time,workerKey:'health-worker-key',mediaInfo,...options});
    const call=(name,params={},token='editor')=>service.handle(name,params,token);
    const worker=(name,params={})=>call(name,{workerKey:'health-worker-key',...params},null);
    const rows=async name=>(await db.collection(name).where({}).get()).data;
    const seed=async(index=0,extra={})=>{
        const videoId=`video-${String(index).padStart(4,'0')}`,vodFileId=`file-${index}`,sourceAwemeId=`98765432109876${String(index).padStart(5,'0')}`;
        const video={videoId,vodFileId,sourceAwemeId,vodURL:`https://1000000001.vod-qcloud.com/${vodFileId}.mp4`,title:`示例${index}`,duration:60,
            workflowStatus:'published',isAuthorized:true,categoryId:'slice',coachId:'coach',revision:3,mediaRevision:2,
            stats:{views:7,likes:2,comments:1,favorites:3},...extra};
        await db.collection('plaza_videos').doc(videoId).set(video);return video;
    };
    const start=()=>worker('StartMediaHealthRun',{workerId:'weekly-worker'});
    const claim=async(runId,extra={})=>(await worker('ClaimMediaHealthBatch',{runId,workerId:'weekly-worker',limit:1,leaseSeconds:900,...extra}));
    const params=(runId,target)=>({runId,targetId:target.targetId,leaseToken:target.leaseToken});
    const proof=(target,extra={})=>({schemaVersion:1,checkVersion:'media-integrity-v1',status:'verified',scope:'vod',sourceId:target.sourceId,
        vodFileId:target.asset.vodFileId,urlSha256:hash(target.asset.vodURL),sha256:'a'.repeat(64),fileBytes:target.asset.fileBytes,expectedDuration:target.expectedDuration,
        containerDuration:60,decodedDuration:60,videoFrames:1800,width:720,height:1280,videoCodec:'h264',audioCodec:'aac',verifiedAt:new Date(time).toISOString(),evidenceSha256:'b'.repeat(64),...extra});
    const bad=(target,extra={})=>({schemaVersion:1,checkVersion:'media-integrity-v1',status:'confirmed_bad',scope:'vod',sourceId:target.sourceId,
        vodFileId:target.asset.vodFileId,urlSha256:hash(target.asset.vodURL),sha256:'d'.repeat(64),fileBytes:target.asset.fileBytes,transportComplete:true,fullScanCompleted:true,
        expectedDuration:target.expectedDuration,containerDuration:60,decodedDuration:6,videoFrames:180,evidenceSha256:'e'.repeat(64),reasonCodes:['truncated_mp4_structure'],checkedAt:new Date(time).toISOString(),...extra});
    const candidate=(target,extra={})=>{
        metadata.set('new-file',{vodURL:'https://1000000001.vod-qcloud.com/new-file.mp4',size:15000,duration:60,resolution:'1080x1920'});
        const localProof=proof(target,{scope:'local',vodFileId:'',urlSha256:'',sha256:'c'.repeat(64),fileBytes:15000,...extra});
        return {newVodFileId:'new-file',localProof,sourceEvidence:{platform:'douyin',requestedSourceId:target.sourceId,actualSourceId:target.sourceId,expectedDuration:60,checkedAt:new Date(time).toISOString()}};
    };
    const confirmBad=(runId,target,extra={})=>worker('ReportMediaHealthTarget',{...params(runId,target),result:'confirmed_bad',failureEvidence:bad(target,extra)});
    return {db,service,call,worker,rows,seed,start,claim,params,proof,bad,candidate,confirmBad,metadata,advance:ms=>{time+=ms;}};
}

test('weekly identity uses China ISO weeks and the plan is Monday 03:00 China time',()=>{
    assert.equal(weekKey(Date.parse('2026-12-06T15:59:59Z')),'2026-W49');
    assert.equal(weekKey(Date.parse('2026-12-06T19:00:00Z')),'2026-W50');
    assert.equal(nextScheduledAt(Date.parse('2026-12-01T00:00:00Z')),'2026-12-06T19:00:00.000Z');
    assert.equal(nextScheduledAt(Date.parse('2026-12-06T19:00:00Z')),'2026-12-13T19:00:00.000Z');
    assert.equal(weekKey(Date.parse('2026-12-31T23:00:00Z')),'2026-W53');
});

test('worker-only health APIs reject staff tokens and forged roles; safe reports are readable by editors',async()=>{
    const f=await fixture();await f.seed();
    for(const action of ['StartMediaHealthRun','ClaimMediaHealthBatch','RenewMediaHealthTarget','ReportMediaHealthTarget','RetryUnverifiedMediaHealthTargets','PrepareHealthRepair','QuarantineMediaHealthTarget'])
        await assert.rejects(f.call(action,{role:'owner'},'owner'),{code:'WORKER_UNAUTHORIZED'});
    await assert.rejects(f.call('GetMediaHealthOverview',{},null),{code:'STAFF_SESSION_REQUIRED'});
    assert.equal((await f.call('GetMediaHealthOverview')).success,true);
    const run=await f.start(),target=(await f.claim(run.runId)).targets[0];
    const detail=await f.call('GetMediaHealthRun',{runId:run.runId});assert.equal(detail.total,1);
    const body=JSON.stringify(detail);for(const secret of [target.leaseToken,'health-worker-key',target.asset.vodURL,'leaseHash','checkpoint'])assert.equal(body.includes(secret),false);
});

test('same weekly run deduplicates and all 125 current rows are audited through durable pages beyond one hundred',async()=>{
    const f=await fixture();for(let index=0;index<125;index++)await f.seed(index);
    const [a,b]=await Promise.all([f.start(),f.start()]);assert.equal(a.runId,b.runId);assert.equal((await f.rows(COLLECTIONS.RUNS)).length,1);
    const seen=new Set();let done=false;
    for(let iteration=0;iteration<60&&!done;iteration++) {
        const batch=await f.claim(a.runId,{limit:5});done=batch.done;
        for(const target of batch.targets){assert.equal(seen.has(target.videoId),false);seen.add(target.videoId);await f.worker('ReportMediaHealthTarget',{...f.params(a.runId,target),result:'verified',proof:f.proof(target)});}
    }
    assert.equal(done,true);assert.equal(seen.size,125);
    const overview=(await f.call('GetMediaHealthOverview')).overview;
    assert.equal(overview.latestRunStatus,'completed');assert.deepEqual(overview.totals,{discovered:125,verified:125,confirmedBad:0,repaired:0,quarantined:0,unverified:0,pending:0});
    const detail=await f.call('GetMediaHealthRun',{runId:a.runId,page:2,pageSize:100});assert.equal(detail.targets.length,25);
    assert.equal((await f.start()).run.status,'completed');assert.equal((await f.claim(a.runId)).targets.length,0);
});

test('expired target leases transfer with a new random token while candidate checkpoints survive restart',async()=>{
    const f=await fixture();await f.seed();const {runId}=await f.start(),target=(await f.claim(runId)).targets[0];await f.confirmBad(runId,target);
    const candidate=f.candidate(target);await f.worker('RenewMediaHealthTarget',{...f.params(runId,target),checkpoint:{sourceEvidence:candidate.sourceEvidence,candidate:{newVodFileId:candidate.newVodFileId,localProof:candidate.localProof}}});
    assert.equal((await f.claim(runId)).targets.length,0);f.advance(901000);
    const next=(await f.claim(runId)).targets[0];assert.notEqual(next.leaseToken,target.leaseToken);assert.equal(next.outcome,'confirmed_bad');
    assert.equal(next.checkpoint.candidate.newVodFileId,'new-file');assert.deepEqual(next.checkpoint.candidate.localProof,candidate.localProof);
    await assert.rejects(f.worker('RenewMediaHealthTarget',f.params(runId,target)),{code:'LEASE_EXPIRED'});
    await assert.rejects(f.worker('QuarantineMediaHealthTarget',f.params(runId,target)),{code:'LEASE_EXPIRED'});
});

test('verified and unverified reports are idempotent and preserve all editorial and publication fields',async()=>{
    const f=await fixture();await f.seed(0);await f.seed(1);const before=await f.rows('plaza_videos'),{runId}=await f.start(),targets=(await f.claim(runId,{limit:2})).targets;
    for(const [index,target]of targets.entries()) {
        const request={...f.params(runId,target),result:index?'unverified':'verified',...(index?{error:{code:'MEDIA_DOWNLOAD_FAILED',message:'secret internal contact'}}:{proof:f.proof(target)})};
        await f.worker('ReportMediaHealthTarget',request);assert.equal((await f.worker('ReportMediaHealthTarget',request)).duplicate,true);
    }
    const mediaFields=new Set(['mediaIntegrity','mediaIntegrityRequired','mediaIntegrityStatus','mediaIntegrityMessage','mediaExpectedDuration','mediaExpectedFileBytes','mediaVerificationTaskId','mediaIntegrityUpdatedAt']);
    const editorial=value=>Object.fromEntries(Object.entries(value).filter(([key])=>!mediaFields.has(key)));
    const after=await f.rows('plaza_videos');assert.deepEqual(after.map(editorial),before.map(editorial));
    assert.equal(after[0].mediaIntegrity.status,'verified');assert.deepEqual(after[1],before[1]);
    assert.equal((await f.rows(COLLECTIONS.AUDIT)).filter(row=>row.action==='video.mediaHealthVerified').length,1);
    const report=await f.call('GetMediaHealthRun',{runId});assert.equal(JSON.stringify(report).includes('secret internal contact'),false);
    assert.equal(report.run.totals.verified,1);assert.equal(report.run.totals.unverified,1);
});

test('temporary metadata, network and tool failures cannot produce bad evidence or quarantine',async()=>{
    const f=await fixture();await f.seed();const before=await f.rows('plaza_videos'),{runId}=await f.start(),target=(await f.claim(runId)).targets[0];
    for(const patch of [{transportComplete:false},{fullScanCompleted:false},{fileBytes:11999},{reasonCodes:['catalog_duration_mismatch']},
        {reasonCodes:['truncated_mp4_structure','decoder_or_tool_unavailable']},{vodFileId:'another'},{urlSha256:'f'.repeat(64)},{sourceId:'different'}])
        await assert.rejects(f.confirmBad(runId,target,patch),{code:'MEDIA_BAD_EVIDENCE_REQUIRED'});
    await assert.rejects(f.worker('QuarantineMediaHealthTarget',f.params(runId,target)),{code:'MEDIA_BAD_EVIDENCE_REQUIRED'});
    await f.worker('ReportMediaHealthTarget',{...f.params(runId,target),result:'unverified',error:{code:'MEDIA_CHECK_UNAVAILABLE'}});
    assert.deepEqual(await f.rows('plaza_videos'),before);
});

test('a non-VOD metadata address is never requested and cannot be classified as confirmed bad',async()=>{
    let calls=0;const f=await fixture({mediaInfo:async()=>{calls++;throw new Error('must not request');}});
    await f.seed(0,{vodFileId:'',vodURL:'http://169.254.169.254/latest/meta-data/'});
    const {runId}=await f.start(),target=(await f.claim(runId)).targets[0];assert.equal(calls,0);assert.equal(target.asset,null);assert.equal(target.mediaError.code,'MEDIA_CHECK_UNAVAILABLE');
    await assert.rejects(f.worker('ReportMediaHealthTarget',{...f.params(runId,target),result:'confirmed_bad',failureEvidence:{}}),{code:'MEDIA_BAD_EVIDENCE_REQUIRED'});
    await f.worker('ReportMediaHealthTarget',{...f.params(runId,target),result:'unverified'});assert.equal((await f.rows('plaza_videos'))[0].isAuthorized,true);
});

test('a confirmed bad current asset may be quarantined atomically while preserving its historical visibility and interactions',async()=>{
    const f=await fixture();const original=await f.seed();await f.db.collection('plaza_comments').doc('comment').set({videoId:original.videoId,text:'keep'});
    const {runId}=await f.start(),target=(await f.claim(runId)).targets[0];await f.confirmBad(runId,target);
    assert.deepEqual((await f.rows('plaza_videos'))[0],{_id:original.videoId,...original});
    const result=await f.worker('QuarantineMediaHealthTarget',{...f.params(runId,target),reason:'原始来源已不可用'});
    const video=(await f.rows('plaza_videos'))[0];assert.equal(isPublicVideo(video),false);assert.equal(video.workflowStatus,'offline');assert.equal(video.revision,4);assert.equal(video.mediaRevision,2);
    assert.deepEqual(video.stats,original.stats);assert.equal(video.categoryId,original.categoryId);assert.equal(video.vodFileId,original.vodFileId);
    assert.equal(video.mediaHealthQuarantine.previousVisibility.isAuthorized,true);assert.equal(video.mediaHealthQuarantine.previousVisibility.workflowStatus,'published');
    assert.equal((await f.rows('plaza_comments')).length,1);assert.equal(result.target.outcome,'quarantined');
    assert.equal((await f.worker('QuarantineMediaHealthTarget',f.params(runId,target))).duplicate,true);
    assert.equal((await f.rows(COLLECTIONS.AUDIT)).filter(x=>x.action==='video.mediaQuarantined').length,1);
    const overview=(await f.call('GetMediaHealthOverview')).overview;assert.equal(overview.totals.confirmedBad,1);assert.equal(overview.totals.quarantined,1);
});

test('quarantine requires matching media and content revision and audit failure rolls back all effects',async()=>{
    const f=await fixture();await f.seed();const {runId}=await f.start(),target=(await f.claim(runId)).targets[0];await f.confirmBad(runId,target);
    const before=await f.rows('plaza_videos');f.db.failWriteCollection=COLLECTIONS.AUDIT;
    await assert.rejects(f.worker('QuarantineMediaHealthTarget',f.params(runId,target)),/write failed/);assert.deepEqual(await f.rows('plaza_videos'),before);
    f.db.failWriteCollection=null;await f.db.collection('plaza_videos').doc(target.videoId).update({revision:4,title:'同事修改'});
    const latest=await f.rows('plaza_videos');await assert.rejects(f.worker('QuarantineMediaHealthTarget',f.params(runId,target)),{code:'MEDIA_TARGET_CHANGED'});assert.deepEqual(await f.rows('plaza_videos'),latest);
});

test('new non-allowlisted same-source recovery requires bad evidence, exact fresh identity and local plus VOD proofs',async()=>{
    const f=await fixture();const old=await f.seed(),{runId}=await f.start(),target=(await f.claim(runId)).targets[0],candidate=f.candidate(target);
    await assert.rejects(f.worker('PrepareHealthRepair',{...f.params(runId,target),...candidate}),{code:'MEDIA_BAD_EVIDENCE_REQUIRED'});
    await f.confirmBad(runId,target);
    await assert.rejects(f.worker('PrepareHealthRepair',{...f.params(runId,target),...candidate,sourceEvidence:{...candidate.sourceEvidence,actualSourceId:'another'}}),{code:'MEDIA_IDENTITY_MISMATCH'});
    await assert.rejects(f.worker('PrepareHealthRepair',{...f.params(runId,target),...candidate,localProof:{...candidate.localProof,scope:'vod'}}),{code:'MEDIA_INTEGRITY_REQUIRED'});
    const prepared=await f.worker('PrepareHealthRepair',{...f.params(runId,target),...candidate});assert.equal(prepared.task.kind,'repair_media');assert.equal(prepared.task.source,'media_health');
    assert.deepEqual((await f.rows('plaza_videos'))[0],{_id:old.videoId,...old});
    assert.equal((await f.worker('ClaimTask',{workerCapabilities:['repair_media_v1']})).task,null);
    await assert.rejects(f.call('RetryTask',{taskId:prepared.taskId},'owner'),{code:'MEDIA_HEALTH_MANAGED'});
    const resolved=await f.worker('ResolveTaskMedia',{taskId:prepared.taskId,leaseToken:prepared.leaseToken});
    const good=f.proof({...target,asset:resolved.asset},{sha256:candidate.localProof.sha256,fileBytes:15000});
    await assert.rejects(f.worker('UpdateTask',{taskId:prepared.taskId,leaseToken:prepared.leaseToken,status:'completed',checkpoint:{mediaIntegrity:{...good,sha256:'f'.repeat(64)},verifiedAsset:resolved.asset}}),{code:'MEDIA_INTEGRITY_FAILED'});
    const done=await f.worker('UpdateTask',{taskId:prepared.taskId,leaseToken:prepared.leaseToken,status:'completed',checkpoint:{mediaIntegrity:good,verifiedAsset:resolved.asset}});
    assert.equal(done.video.videoId,old.videoId);assert.equal(done.video.vodFileId,'new-file');assert.equal(isPublicVideo(done.video),true);assert.equal(done.video.revision,4);assert.equal(done.video.mediaRevision,3);
    assert.deepEqual(done.video.stats,old.stats);assert.equal(done.video.mediaRepair.version,'media-health-v1');assert.equal(done.video.mediaRepair.humanReview,'not_performed');
    const report=await f.call('GetMediaHealthRun',{runId});assert.equal(report.targets[0].outcome,'repaired');assert.equal(report.run.status,'completed');
    assert.deepEqual(report.run.totals,{discovered:1,verified:0,confirmedBad:1,repaired:1,quarantined:0,unverified:0,pending:0});
});

test('health repair cannot outlive its bad-target lease or overwrite an editor change',async()=>{
    for(const change of ['lease','revision','fingerprint']) {
        const f=await fixture();await f.seed();const {runId}=await f.start(),target=(await f.claim(runId)).targets[0];await f.confirmBad(runId,target);
        const candidate=f.candidate(target),prepared=await f.worker('PrepareHealthRepair',{...f.params(runId,target),...candidate});
        const resolved=await f.worker('ResolveTaskMedia',{taskId:prepared.taskId,leaseToken:prepared.leaseToken});
        if(change==='lease')f.advance(901000);
        else await f.db.collection('plaza_videos').doc(target.videoId).update(change==='revision'?{revision:4,title:'新标题'}:{vodFileId:'new-colleague-file',mediaRevision:3});
        const before=await f.rows('plaza_videos');
        await assert.rejects(f.worker('UpdateTask',{taskId:prepared.taskId,leaseToken:prepared.leaseToken,status:'completed',checkpoint:{mediaIntegrity:f.proof({...target,asset:resolved.asset},{sha256:candidate.localProof.sha256,fileBytes:15000}),verifiedAsset:resolved.asset}}),{code:change==='lease'?'LEASE_EXPIRED':'MEDIA_TARGET_CHANGED'});
        assert.deepEqual(await f.rows('plaza_videos'),before);
    }
});

test('a changed audited media target is deferred and never inherits old good or bad evidence',async()=>{
    const f=await fixture();await f.seed();const {runId}=await f.start(),target=(await f.claim(runId)).targets[0];
    await f.db.collection('plaza_videos').doc(target.videoId).update({vodFileId:'replacement',vodURL:'https://1000000001.vod-qcloud.com/replacement.mp4',mediaRevision:3});
    const result=await f.confirmBad(runId,target);assert.equal(result.target.outcome,'unverified');
    assert.equal((await f.rows(COLLECTIONS.TARGETS))[0].badEvidence,undefined);assert.equal((await f.rows('plaza_videos'))[0].isAuthorized,true);
});

test('source recovery network failure cannot erase a confirmed bad current-media verdict',async()=>{
    const f=await fixture();await f.seed();const {runId}=await f.start(),target=(await f.claim(runId)).targets[0];await f.confirmBad(runId,target);
    await assert.rejects(f.worker('ReportMediaHealthTarget',{...f.params(runId,target),result:'unverified',error:{code:'MEDIA_DOWNLOAD_FAILED'}}),{code:'MEDIA_BAD_REQUIRES_RECOVERY'});
    assert.equal((await f.rows(COLLECTIONS.TARGETS))[0].outcome,'confirmed_bad');
    await f.worker('QuarantineMediaHealthTarget',{...f.params(runId,target),reason:'当前素材已损坏，原作暂时无法连接，等待下次恢复'});
    assert.equal(isPublicVideo((await f.rows('plaza_videos'))[0]),false);
});

test('future recovery restores only an unchanged automatic quarantine publication state and preserves later human decisions',async()=>{
    for(const humanEdited of [false,true]) {
        const f=await fixture();const old=await f.seed();const first=await f.start(),target=(await f.claim(first.runId)).targets[0];
        await f.confirmBad(first.runId,target);await f.worker('QuarantineMediaHealthTarget',f.params(first.runId,target));
        if(humanEdited)await f.db.collection('plaza_videos').doc(old.videoId).update({revision:5,title:'人工决定保持下架'});
        f.advance(7*86400000);const second=await f.start(),newTarget=(await f.claim(second.runId)).targets[0];
        await f.confirmBad(second.runId,newTarget);const candidate=f.candidate(newTarget);
        const prepared=await f.worker('PrepareHealthRepair',{...f.params(second.runId,newTarget),...candidate});
        const resolved=await f.worker('ResolveTaskMedia',{taskId:prepared.taskId,leaseToken:prepared.leaseToken});
        const complete=await f.worker('UpdateTask',{taskId:prepared.taskId,leaseToken:prepared.leaseToken,status:'completed',
            checkpoint:{mediaIntegrity:f.proof({...newTarget,asset:resolved.asset},{sha256:candidate.localProof.sha256,fileBytes:15000}),verifiedAsset:resolved.asset}});
        assert.equal(complete.video.vodFileId,'new-file');assert.deepEqual(complete.video.stats,old.stats);
        assert.equal(isPublicVideo(complete.video),!humanEdited);
        if(humanEdited){assert.equal(complete.video.title,'人工决定保持下架');assert.equal(complete.video.workflowStatus,'offline');assert.equal(complete.video.mediaRepair.restoredAutomaticVisibility,undefined);}
        else{assert.equal(complete.video.workflowStatus,'published');assert.equal(complete.video.mediaRepair.restoredAutomaticVisibility,true);assert.ok(complete.video.mediaHealthQuarantine.restoredAt);}
    }
});

test('an expired health lease cannot finalize a repair even if its separate repair-task lease was renewed',async()=>{
    const f=await fixture();await f.seed();const {runId}=await f.start(),target=(await f.claim(runId)).targets[0];await f.confirmBad(runId,target);
    const candidate=f.candidate(target),prepared=await f.worker('PrepareHealthRepair',{...f.params(runId,target),...candidate});
    const resolved=await f.worker('ResolveTaskMedia',{taskId:prepared.taskId,leaseToken:prepared.leaseToken});
    f.advance(800000);await f.worker('UpdateTask',{taskId:prepared.taskId,leaseToken:prepared.leaseToken,stage:'checking'});f.advance(101000);
    const before=await f.rows('plaza_videos');await assert.rejects(f.worker('UpdateTask',{taskId:prepared.taskId,leaseToken:prepared.leaseToken,status:'completed',
        checkpoint:{mediaIntegrity:f.proof({...target,asset:resolved.asset},{sha256:candidate.localProof.sha256,fileBytes:15000}),verifiedAsset:resolved.asset}}),{code:'MEDIA_TARGET_CHANGED'});
    assert.deepEqual(await f.rows('plaza_videos'),before);
});

test('a good SDK original URL cannot verify a different playback URL that users actually receive',async()=>{
    const f=await fixture();await f.seed(0,{vodURL:'https://1000000001.vod-qcloud.com/old-or-wrong-pointer.mp4'});
    const before=await f.rows('plaza_videos'),{runId}=await f.start(),target=(await f.claim(runId)).targets[0];
    assert.equal(target.asset,null);assert.equal(target.mediaError.code,'MEDIA_POINTER_MISMATCH');
    const fake={...target,asset:{vodFileId:'file-0',vodURL:'https://1000000001.vod-qcloud.com/file-0.mp4',fileBytes:12000}};
    await assert.rejects(f.worker('ReportMediaHealthTarget',{...f.params(runId,target),result:'verified',proof:f.proof(fake)}),{code:'MEDIA_CHECK_UNAVAILABLE'});
    await assert.rejects(f.worker('ReportMediaHealthTarget',{...f.params(runId,target),result:'confirmed_bad',failureEvidence:f.bad(fake)}),{code:'MEDIA_BAD_EVIDENCE_REQUIRED'});
    await f.worker('ReportMediaHealthTarget',{...f.params(runId,target),result:'unverified'});
    const run=await f.call('GetMediaHealthRun',{runId});assert.equal(run.targets[0].outcome,'unverified');assert.match(run.targets[0].safeMessage,/播放资料不一致/);
    assert.deepEqual(await f.rows('plaza_videos'),before);
});

test('repeated weekly quarantine retains the first automatic visibility but never revives superseded human decisions',async()=>{
    for(const humanEdited of [false,true]) {
        const f=await fixture();await f.seed();let started=await f.start(),target=(await f.claim(started.runId)).targets[0];
        await f.confirmBad(started.runId,target);await f.worker('QuarantineMediaHealthTarget',f.params(started.runId,target));
        if(humanEdited)await f.db.collection('plaza_videos').doc(target.videoId).update({revision:5,title:'人工继续下架'});
        f.advance(7*86400000);started=await f.start();target=(await f.claim(started.runId)).targets[0];
        await f.confirmBad(started.runId,target);await f.worker('QuarantineMediaHealthTarget',f.params(started.runId,target));
        const quarantined=(await f.rows('plaza_videos'))[0];assert.equal(quarantined.mediaHealthQuarantine.previousVisibility.isAuthorized,!humanEdited);
        f.advance(7*86400000);started=await f.start();target=(await f.claim(started.runId)).targets[0];
        await f.confirmBad(started.runId,target);const candidate=f.candidate(target),prepared=await f.worker('PrepareHealthRepair',{...f.params(started.runId,target),...candidate});
        const resolved=await f.worker('ResolveTaskMedia',{taskId:prepared.taskId,leaseToken:prepared.leaseToken});
        const result=await f.worker('UpdateTask',{taskId:prepared.taskId,leaseToken:prepared.leaseToken,status:'completed',checkpoint:{mediaIntegrity:f.proof({...target,asset:resolved.asset},{sha256:candidate.localProof.sha256,fileBytes:15000}),verifiedAsset:resolved.asset}});
        assert.equal(isPublicVideo(result.video),!humanEdited);if(humanEdited)assert.equal(result.video.title,'人工继续下架');
    }
});

test('quarantining a failed recovery revokes its repair task and prevents an in-flight late proof from swapping media',async()=>{
    const f=await fixture();await f.seed();const {runId}=await f.start(),target=(await f.claim(runId)).targets[0];await f.confirmBad(runId,target);
    const candidate=f.candidate(target),prepared=await f.worker('PrepareHealthRepair',{...f.params(runId,target),...candidate});
    const resolved=await f.worker('ResolveTaskMedia',{taskId:prepared.taskId,leaseToken:prepared.leaseToken});
    await f.worker('QuarantineMediaHealthTarget',f.params(runId,target));const before=await f.rows('plaza_videos');
    const task=(await f.rows(COLLECTIONS.TASKS))[0];assert.equal(task.status,'failed');assert.equal(task.leaseToken,'');assert.equal(task.error.code,'MEDIA_REPAIR_DEFERRED');
    await assert.rejects(f.worker('UpdateTask',{taskId:prepared.taskId,leaseToken:prepared.leaseToken,status:'completed',checkpoint:{mediaIntegrity:f.proof({...target,asset:resolved.asset},{sha256:candidate.localProof.sha256,fileBytes:15000}),verifiedAsset:resolved.asset}}),{code:'LEASE_EXPIRED'});
    assert.deepEqual(await f.rows('plaza_videos'),before);
});

test('mutating the candidate checkpoint after repair resolution cannot authorize a different source, size or SHA',async()=>{
    for(const patch of [{sha256:'f'.repeat(64)},{fileBytes:16000}]) {
        const f=await fixture();await f.seed();const {runId}=await f.start(),target=(await f.claim(runId)).targets[0];await f.confirmBad(runId,target);
        const candidate=f.candidate(target),prepared=await f.worker('PrepareHealthRepair',{...f.params(runId,target),...candidate});
        const resolved=await f.worker('ResolveTaskMedia',{taskId:prepared.taskId,leaseToken:prepared.leaseToken});
        await f.worker('RenewMediaHealthTarget',{...f.params(runId,target),checkpoint:{sourceEvidence:candidate.sourceEvidence,candidate:{newVodFileId:'new-file',localProof:{...candidate.localProof,...patch}}}});
        const before=await f.rows('plaza_videos');await assert.rejects(f.worker('UpdateTask',{taskId:prepared.taskId,leaseToken:prepared.leaseToken,status:'completed',checkpoint:{mediaIntegrity:f.proof({...target,asset:resolved.asset},{sha256:candidate.localProof.sha256,fileBytes:15000}),verifiedAsset:resolved.asset}}),{code:'MEDIA_TARGET_CHANGED'});
        assert.deepEqual(await f.rows('plaza_videos'),before);
    }
});

test('reclaimed same-media bad targets rebase editorial revision so a colleague title edit cannot block recovery forever',async()=>{
    const f=await fixture();await f.seed();const {runId}=await f.start(),old=(await f.claim(runId)).targets[0];await f.confirmBad(runId,old);
    const candidate=f.candidate(old);await f.worker('RenewMediaHealthTarget',{...f.params(runId,old),checkpoint:{sourceEvidence:candidate.sourceEvidence,candidate:{newVodFileId:'new-file',localProof:candidate.localProof}}});
    await f.db.collection('plaza_videos').doc(old.videoId).update({revision:4,title:'同事新标题必须保留'});
    await assert.rejects(f.worker('PrepareHealthRepair',{...f.params(runId,old),...candidate}),{code:'MEDIA_TARGET_CHANGED'});
    await assert.rejects(f.worker('QuarantineMediaHealthTarget',f.params(runId,old)),{code:'MEDIA_TARGET_CHANGED'});
    f.advance(901000);const target=(await f.claim(runId)).targets[0];assert.equal(target.revision,4);assert.equal(target.outcome,'confirmed_bad');assert.equal(target.fingerprint,old.fingerprint);
    assert.deepEqual(target.checkpoint.candidate.localProof,candidate.localProof);
    const prepared=await f.worker('PrepareHealthRepair',f.params(runId,target));
    const resolved=await f.worker('ResolveTaskMedia',{taskId:prepared.taskId,leaseToken:prepared.leaseToken});
    const result=await f.worker('UpdateTask',{taskId:prepared.taskId,leaseToken:prepared.leaseToken,status:'completed',checkpoint:{mediaIntegrity:f.proof({...target,asset:resolved.asset},{sha256:candidate.localProof.sha256,fileBytes:15000}),verifiedAsset:resolved.asset}});
    assert.equal(result.video.title,'同事新标题必须保留');assert.equal(result.video.revision,5);assert.equal(result.video.vodFileId,'new-file');assert.equal(isPublicVideo(result.video),true);
});

test('successful legacy weekly checks become current video proof without inventing a content-task reference',async()=>{
    const f=await fixture();const before=await f.seed(),{runId}=await f.start(),target=(await f.claim(runId)).targets[0];
    await f.worker('ReportMediaHealthTarget',{...f.params(runId,target),result:'verified',proof:f.proof(target)});
    const video=(await f.call('VideoDetail',{videoId:before.videoId})).video;
    assert.equal(video.mediaVerification.status,'verified');assert.equal(video.revision,before.revision);assert.equal(video.mediaRevision,before.mediaRevision);
    assert.equal(video.mediaVerificationTaskId,'');assert.equal(Object.hasOwn(video.mediaIntegrity,'taskId'),false);
    assert.equal(video.mediaIntegrity.healthRunId,runId);assert.equal(video.mediaIntegrity.healthTargetId,target.targetId);assert.equal(video.mediaIntegrity.verificationSource,'media_health');
    assert.deepEqual(video.stats,before.stats);assert.equal(video.isAuthorized,before.isAuthorized);assert.equal((await f.rows(COLLECTIONS.TASKS)).length,0);
});

test('verified proof writes preserve concurrent same-media editorial updates, human review and an existing real task id',async()=>{
    const f=await fixture();const old=await f.seed(0,{mediaVerificationTaskId:'real-existing-task'});
    const existingTask={taskId:'real-existing-task',kind:'verify_media',status:'queued'};await f.db.collection(COLLECTIONS.TASKS).doc(existingTask.taskId).set(existingTask);
    const {runId}=await f.start(),target=(await f.claim(runId)).targets[0];
    const review={reviewStatus:'reviewed',reviewedBy:'current-teacher',reviewedAt:'2026-12-01T08:01:00Z'};
    await f.db.collection('plaza_videos').doc(old.videoId).update({revision:4,title:'最新标题',contentMetadata:review,stats:{views:99}});
    await f.worker('ReportMediaHealthTarget',{...f.params(runId,target),result:'verified',proof:f.proof(target)});
    const video=(await f.rows('plaza_videos'))[0];assert.equal(video.revision,4);assert.equal(video.title,'最新标题');assert.deepEqual(video.contentMetadata,review);assert.deepEqual(video.stats,{views:99});
    assert.equal(video.mediaVerificationTaskId,existingTask.taskId);assert.equal(Object.hasOwn(video.mediaIntegrity,'taskId'),false);
    assert.deepEqual(await f.rows(COLLECTIONS.TASKS),[{_id:existingTask.taskId,...existingTask}]);
});

test('weekly current proof and report outcome roll back together on audit failure, and old proof cannot enter changed media',async()=>{
    const f=await fixture();await f.seed();const before=await f.rows('plaza_videos'),{runId}=await f.start(),target=(await f.claim(runId)).targets[0];
    f.db.failWriteCollection=COLLECTIONS.AUDIT;
    await assert.rejects(f.worker('ReportMediaHealthTarget',{...f.params(runId,target),result:'verified',proof:f.proof(target)}),/write failed/);
    assert.deepEqual(await f.rows('plaza_videos'),before);assert.equal((await f.rows(COLLECTIONS.TARGETS))[0].outcome,'pending');
    f.db.failWriteCollection=null;await f.db.collection('plaza_videos').doc(target.videoId).update({vodFileId:'changed-file',vodURL:'https://1000000001.vod-qcloud.com/changed.mp4',mediaRevision:3});
    const changed=await f.rows('plaza_videos'),response=await f.worker('ReportMediaHealthTarget',{...f.params(runId,target),result:'verified',proof:f.proof(target)});
    assert.equal(response.target.outcome,'unverified');assert.deepEqual(await f.rows('plaza_videos'),changed);assert.equal((await f.rows('plaza_videos'))[0].mediaIntegrity,undefined);
});

test('numeric identities on other or unspecified platforms can be checked but never guessed as Douyin recovery sources',async()=>{
    for(const platform of ['bilibili','youtube','']) {
        const f=await fixture();await f.seed(0,{sourceAwemeId:'',sourceVideoId:'123456789',sourcePlatform:platform});
        const {runId}=await f.start(),target=(await f.claim(runId)).targets[0];assert.equal(target.sourceId,'123456789');assert.equal(target.sourceTrusted,false);
        await f.confirmBad(runId,target);const candidate=f.candidate(target);
        await assert.rejects(f.worker('PrepareHealthRepair',{...f.params(runId,target),...candidate}),{code:'MEDIA_IDENTITY_MISMATCH'});
        await f.worker('QuarantineMediaHealthTarget',f.params(runId,target));assert.equal(isPublicVideo((await f.rows('plaza_videos'))[0]),false);
    }
    const healthy=await fixture();const old=await healthy.seed(0,{sourceAwemeId:'',sourceVideoId:'123456789',sourcePlatform:'bilibili'});
    const run=await healthy.start(),target=(await healthy.claim(run.runId)).targets[0];await healthy.worker('ReportMediaHealthTarget',{...healthy.params(run.runId,target),result:'verified',proof:healthy.proof(target)});
    const detail=(await healthy.call('VideoDetail',{videoId:old.videoId})).video;assert.equal(detail.mediaVerification.status,'verified');assert.equal(detail.mediaIntegrity.sourceId,'123456789');
});

test('legacy Aweme identity and an explicitly Douyin numeric source are the only trusted automatic recovery cases',async()=>{
    for(const extra of [{sourcePlatform:''},{sourceAwemeId:'',sourceVideoId:'123456789',sourcePlatform:'douyin'},{sourcePlatform:'youtube'}]) {
        const f=await fixture();await f.seed(0,extra);const run=await f.start(),target=(await f.claim(run.runId)).targets[0];
        assert.equal(target.sourceTrusted,extra.sourcePlatform!=='youtube');if(target.sourceTrusted)assert.equal(target.sourcePlatform,'douyin');
    }
});

test('source platform changes are refreshed on reclaim and rechecked from the live video before preparing or committing recovery',async()=>{
    for(const stage of ['prepare','commit']) {
        const f=await fixture();await f.seed(0,{sourcePlatform:'douyin'});const {runId}=await f.start(),target=(await f.claim(runId)).targets[0];await f.confirmBad(runId,target);
        const candidate=f.candidate(target);let prepared,resolved;
        if(stage==='commit'){prepared=await f.worker('PrepareHealthRepair',{...f.params(runId,target),...candidate});resolved=await f.worker('ResolveTaskMedia',{taskId:prepared.taskId,leaseToken:prepared.leaseToken});}
        // Even an older writer forgetting revision must not bypass the platform fence.
        await f.db.collection('plaza_videos').doc(target.videoId).update({sourcePlatform:'youtube'});const before=await f.rows('plaza_videos');
        if(stage==='prepare')await assert.rejects(f.worker('PrepareHealthRepair',{...f.params(runId,target),...candidate}),{code:'MEDIA_TARGET_CHANGED'});
        else await assert.rejects(f.worker('UpdateTask',{taskId:prepared.taskId,leaseToken:prepared.leaseToken,status:'completed',checkpoint:{mediaIntegrity:f.proof({...target,asset:resolved.asset},{sha256:candidate.localProof.sha256,fileBytes:15000}),verifiedAsset:resolved.asset}}),{code:'MEDIA_TARGET_CHANGED'});
        assert.deepEqual(await f.rows('plaza_videos'),before);
        f.advance(901000);const reclaimed=(await f.claim(runId)).targets[0];assert.equal(reclaimed.sourcePlatform,'youtube');assert.equal(reclaimed.sourceTrusted,false);
        await assert.rejects(f.worker('PrepareHealthRepair',{...f.params(runId,reclaimed),...candidate}),{code:'MEDIA_IDENTITY_MISMATCH'});
    }
});

test('only a legacy positive integer floor below one second adopts authoritative fractional duration',()=>{
    const legacy=durationExpectation({duration:4},{duration:4.966667});assert.equal(legacy.expectedDuration,4.966667);
    assert.equal(legacy.durationProvenance.kind,'legacy_integer_floor');assert.equal(legacy.durationProvenance.catalogDuration,4);
    assert.equal(durationExpectation({duration:69},{duration:69.703991}).expectedDuration,69.703991);
    for(const [video,asset,expected] of [[{duration:4,mediaExpectedDuration:4},{duration:4.966667},4],
        [{duration:4.1},{duration:4.966667},4.1],[{duration:4},{duration:5},4],[{duration:4},{duration:3.9},4],
        [{duration:195},{duration:19},195],[{duration:4,mediaExpectedDuration:60},{duration:4.966667},60]]) {
        const result=durationExpectation(video,asset);assert.equal(result.expectedDuration,expected);assert.notEqual(result.durationProvenance.kind,'legacy_integer_floor');
    }
});

test('a fully checked 4.966-second legacy file may update its precise expected time without changing display duration or review',async()=>{
    const f=await fixture();const old=await f.seed(0,{duration:4,contentMetadata:{reviewStatus:'reviewed',reviewedBy:'teacher'}});
    f.metadata.set('file-0',{vodURL:old.vodURL,size:12000,duration:4.966667});
    const {runId}=await f.start(),target=(await f.claim(runId)).targets[0];assert.equal(target.expectedDuration,4.966667);assert.equal(target.durationProvenance.kind,'legacy_integer_floor');
    await f.worker('ReportMediaHealthTarget',{...f.params(runId,target),result:'verified',proof:f.proof(target,{containerDuration:4.966667,decodedDuration:4.966666,videoFrames:149})});
    const detail=(await f.call('VideoDetail',{videoId:old.videoId})).video;
    assert.equal(detail.mediaVerification.status,'verified');assert.equal(detail.mediaExpectedDuration,4.966667);assert.equal(detail.duration,4);
    assert.equal(detail.revision,old.revision);assert.equal(detail.mediaRevision,old.mediaRevision);assert.deepEqual(detail.contentMetadata,old.contentMetadata);
    assert.deepEqual(detail.mediaIntegrity.durationProvenance,target.durationProvenance);
});

test('precise source duration and a substantially shorter preview cannot borrow the legacy floor exception',async()=>{
    for(const [catalog,precise,actual]of [[4,4,4.966667],[195,undefined,19],[4,undefined,5],[4,undefined,3.9]]) {
        const f=await fixture();const row=await f.seed(0,{duration:catalog,...(precise?{mediaExpectedDuration:precise}:{})});
        f.metadata.set('file-0',{vodURL:row.vodURL,size:12000,duration:actual});
        const {runId}=await f.start(),target=(await f.claim(runId)).targets[0];assert.equal(target.expectedDuration,precise||catalog);assert.notEqual(target.durationProvenance.kind,'legacy_integer_floor');
        await assert.rejects(f.worker('ReportMediaHealthTarget',{...f.params(runId,target),result:'verified',proof:f.proof(target,{expectedDuration:actual,containerDuration:actual,decodedDuration:actual})}),{code:'MEDIA_INTEGRITY_REQUIRED'});
        if(catalog===195)await assert.rejects(f.worker('ReportMediaHealthTarget',{...f.params(runId,target),result:'verified',proof:f.proof(target,{containerDuration:actual,decodedDuration:actual})}),{code:'MEDIA_INTEGRITY_FAILED'});
        await f.worker('ReportMediaHealthTarget',{...f.params(runId,target),result:'unverified',error:{code:'MEDIA_INTEGRITY_REVIEW_REQUIRED'}});
        assert.equal((await f.rows('plaza_videos'))[0].mediaIntegrity,undefined);
    }
});

test('duration normalization uses the fresh live row after authority lookup rather than the queued catalog snapshot',async()=>{
    let f;f=await fixture({mediaInfo:async()=>{
        await f.db.collection('plaza_videos').doc('video-0000').update({duration:69,revision:4,title:'最新元资料'});
        return {success:true,mediaInfo:{vodURL:'https://1000000001.vod-qcloud.com/file-0.mp4',size:12000,duration:69.703991}};
    }});await f.seed(0,{duration:4});const {runId}=await f.start(),target=(await f.claim(runId)).targets[0];
    assert.equal(target.expectedDuration,69.703991);assert.equal(target.durationProvenance.catalogDuration,69);assert.equal(target.revision,4);
});

async function oldPrecisionFailureFixture(extra={}) {
    const f=await fixture();const old=await f.seed(0,{duration:4,...extra});f.metadata.set('file-0',{vodURL:old.vodURL,size:12000,duration:4.966667});
    const {runId}=await f.start(),target=(await f.claim(runId)).targets[0];
    await f.db.collection(COLLECTIONS.TARGETS).doc(target.targetId).update({expectedDuration:4,durationProvenance:null,asset:{...target.asset,duration:5}});
    await f.worker('ReportMediaHealthTarget',{...f.params(runId,target),result:'unverified',error:{code:'MEDIA_INTEGRITY_REVIEW_REQUIRED'}});
    return {...f,runId,target,old};
}

test('controlled current-week retry reopens only the integer precision failure once and retains the previous attempt',async()=>{
    const f=await oldPrecisionFailureFixture();assert.equal((await f.call('GetMediaHealthRun',{runId:f.runId})).run.status,'completed');
    const retried=await f.worker('RetryUnverifiedMediaHealthTargets',{runId:f.runId});assert.equal(retried.requeued,1);assert.equal(retried.targets[0].toExpectedDuration,4.966667);
    const stored=(await f.rows(COLLECTIONS.TARGETS))[0];assert.equal(stored.status,'queued');assert.equal(stored.outcome,'pending');assert.equal(stored.leaseHash,'');assert.equal(stored.leaseExpiresAt,0);
    assert.equal(stored.retryHistory[0].previous.expectedDuration,4);assert.equal(stored.retryHistory[0].previous.errorCode,'MEDIA_INTEGRITY_REVIEW_REQUIRED');assert.equal(stored.attempts,1);
    assert.equal(stored.retryHistory[0].authoritativeDuration,4.966667);
    assert.equal((await f.worker('RetryUnverifiedMediaHealthTargets',{runId:f.runId})).requeued,0);
    const target=(await f.claim(f.runId)).targets[0];assert.notEqual(target.leaseToken,f.target.leaseToken);assert.equal(target.expectedDuration,4.966667);
    await assert.rejects(f.worker('RenewMediaHealthTarget',f.params(f.runId,f.target)),{code:'LEASE_EXPIRED'});
    await f.worker('ReportMediaHealthTarget',{...f.params(f.runId,target),result:'verified',proof:f.proof(target,{containerDuration:4.966667,decodedDuration:4.966666,videoFrames:149})});
    const report=await f.call('GetMediaHealthRun',{runId:f.runId});assert.equal(report.run.status,'completed');assert.equal(report.run.totals.verified,1);assert.equal(report.run.totals.unverified,0);
    assert.equal((await f.rows('plaza_videos'))[0].duration,4);
});

test('retry precision maintenance is bounded and excludes every good, bad, repaired, quarantined, stale, precise and unrelated failure',async()=>{
    const f=await fixture();for(let index=0;index<9;index++) {
        const row=await f.seed(index,{duration:4,...(index===1?{mediaExpectedDuration:4}:{})});f.metadata.set(row.vodFileId,{vodURL:row.vodURL,size:12000,duration:4.966667});
    }
    const {runId}=await f.start();let targets=[];for(let n=0;n<2;n++)targets.push(...(await f.claim(runId,{limit:n?4:5})).targets);
    for(const target of targets) {
        const index=Number(target.videoId.split('-')[1]);
        await f.worker('ReportMediaHealthTarget',{...f.params(runId,target),result:'unverified',error:{code:index===5?'MEDIA_DOWNLOAD_FAILED':'MEDIA_INTEGRITY_REVIEW_REQUIRED'}});
        if(index===2)await f.db.collection('plaza_videos').doc(target.videoId).update({vodFileId:'changed',mediaRevision:3});
        if(index===3)await f.db.collection(COLLECTIONS.TARGETS).doc(target.targetId).update({outcome:'confirmed_bad',badEvidence:{confirmed:true}});
        if(index===4)await f.db.collection(COLLECTIONS.TARGETS).doc(target.targetId).update({outcome:'verified'});
        if(index===6)await f.db.collection(COLLECTIONS.TARGETS).doc(target.targetId).update({outcome:'repaired'});
        if(index===7)await f.db.collection(COLLECTIONS.TARGETS).doc(target.targetId).update({outcome:'quarantined'});
    }
    const before=await f.rows('plaza_videos'),requeued=[];let cursor='',finished=false;
    for(let step=0;step<10;step++) {
        const response=await f.worker('RetryUnverifiedMediaHealthTargets',{runId,limit:1,cursor});assert.ok(response.inspected<=1);assert.ok(response.requeued<=1);
        requeued.push(...response.targets);if(!response.hasMore){finished=true;break;}assert.ok(response.nextCursor>cursor);cursor=response.nextCursor;
    }
    assert.equal(finished,true);assert.deepEqual(new Set(requeued.map(x=>x.videoId)),new Set(['video-0000','video-0008']));
    assert.equal((await f.worker('RetryUnverifiedMediaHealthTargets',{runId})).requeued,0);assert.deepEqual(await f.rows('plaza_videos'),before);
});

test('precision retry rejects old weeks and rolls back requeue and run reopening if the maintenance audit fails',async()=>{
    const f=await oldPrecisionFailureFixture(),targets=await f.rows(COLLECTIONS.TARGETS),runs=await f.rows(COLLECTIONS.RUNS);
    f.db.failWriteCollection=COLLECTIONS.AUDIT;
    await assert.rejects(f.worker('RetryUnverifiedMediaHealthTargets',{runId:f.runId}),/write failed/);assert.deepEqual(await f.rows(COLLECTIONS.TARGETS),targets);assert.deepEqual(await f.rows(COLLECTIONS.RUNS),runs);
    f.db.failWriteCollection=null;f.advance(7*86400000);await assert.rejects(f.worker('RetryUnverifiedMediaHealthTargets',{runId:f.runId}),{code:'MEDIA_HEALTH_RETRY_NOT_ALLOWED'});
    assert.deepEqual(await f.rows(COLLECTIONS.TARGETS),targets);
});

test('real DescribeMediaInfos response preserves fractional duration through the index workbench hook while legacy API keeps rounding',async()=>{
    const fs=require('fs'),vm=require('vm'),{createRequire}=require('module'),{EventEmitter}=require('events');
    const db=createPlazaTestDatabase(),filename=`${__dirname}/index.js`,realRequire=createRequire(filename),module={exports:{}},requests=[];
    const sdkResponse={Response:{MediaInfoSet:[{BasicInfo:{MediaUrl:'https://1000000001.vod-qcloud.com/wire-file-id.mp4',Size:12000},MetaData:{Duration:4.966667,Width:720,Height:1280}}]}};
    const https={request(options,listener){
        assert.equal(options.hostname,'vod.tencentcloudapi.com');const request=new EventEmitter();
        request.write=body=>{requests.push(JSON.parse(body));};request.end=()=>{
            const response=new EventEmitter();listener(response);queueMicrotask(()=>{response.emit('data',JSON.stringify(sdkResponse));response.emit('end');});
        };return request;
    }};
    const code=fs.readFileSync(filename,'utf8')+'\nmodule.exports.__getVodMediaInfoForOfflineTest=getVodMediaInfo;';
    vm.runInNewContext(code,{require:name=>name==='@cloudbase/node-sdk'?{init:()=>({database:()=>db})}:name==='nodemailer'?{createTransport:()=>({})}:name==='https'?https:realRequire(name),
        module,exports:module.exports,process:{env:{PLAZA_ADMIN_KEY:'offline-owner',CONTENT_WORKBENCH_WORKER_KEY:'offline-worker',VOD_SECRET_ID:'offline-id',VOD_SECRET_KEY:'offline-key'}},
        console:{log(){},error(){}},Buffer,Date,URL,URLSearchParams},{filename});
    const legacy=await module.exports.__getVodMediaInfoForOfflineTest({fileId:'wire-file-id'});
    const original=await module.exports.__getVodMediaInfoForOfflineTest({fileId:'wire-file-id',preferOriginal:true});
    assert.equal(legacy.mediaInfo.duration,5);assert.equal(original.mediaInfo.duration,4.966667);
    await db.collection('plaza_videos').doc('wire-video').set({videoId:'wire-video',vodFileId:'wire-file-id',vodURL:sdkResponse.Response.MediaInfoSet[0].BasicInfo.MediaUrl,duration:4,isAuthorized:true});
    const call=(name,params={})=>module.exports.main({action:'contentWorkbench'+name,workerKey:'offline-worker',...params});
    const run=await call('StartMediaHealthRun'),claim=await call('ClaimMediaHealthBatch',{runId:run.runId});
    assert.equal(claim.success,true);assert.equal(claim.targets[0].asset.duration,4.966667);assert.equal(claim.targets[0].expectedDuration,4.966667);
    assert.equal(claim.targets[0].durationProvenance.kind,'legacy_integer_floor');assert.equal(requests.length,3);
    for(const request of requests)assert.deepEqual(request.FileIds,['wire-file-id']);
});

test('precision retry does not trust rounded cached metadata and never requeues on uncertain or mismatched fresh authority',async()=>{
    for(const url of ['https://1000000001.vod-qcloud.com/different-pointer.mp4','https://127.0.0.1/private.mp4']) {
        const f=await oldPrecisionFailureFixture(),before=await f.rows(COLLECTIONS.TARGETS);
        f.metadata.set('file-0',{vodURL:url,size:12000,duration:4.966667});
        const result=await f.worker('RetryUnverifiedMediaHealthTargets',{runId:f.runId});assert.equal(result.requeued,0);assert.equal(result.inspected,1);
        assert.deepEqual(await f.rows(COLLECTIONS.TARGETS),before);assert.equal((await f.rows(COLLECTIONS.RUNS))[0].status,'completed');
    }
});
