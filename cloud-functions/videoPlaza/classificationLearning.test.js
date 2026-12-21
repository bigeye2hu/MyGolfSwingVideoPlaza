'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {createPlazaTestDatabase}=require('../testSupport/plazaDatabase');
const {createContentStaffService}=require('./contentStaff');
const {createContentWorkbench}=require('./contentWorkbench');
const {COLLECTIONS}=require('./classificationLearning');
async function fixture(){let clock=Date.UTC(2026,10,28);const db=createPlazaTestDatabase(),staff=createContentStaffService(db,{now:()=>clock,ownerSecret:'fixture-owner'});
    const owner=await staff.issueOwnerSession({ownerSecret:'fixture-owner'});
    for(const role of ['editor','manager'])await staff.createAccount({token:owner.token,username:role,displayName:role,password:'fixture-password',role});
    const editor=await staff.login({username:'editor',password:'fixture-password'}),manager=await staff.login({username:'manager',password:'fixture-password'});
    for(const row of [{id:'swing',name:'挥杆',parentId:''},{id:'slice',name:'右曲球',parentId:'swing'},{id:'hook',name:'左曲球',parentId:'swing'}])await db.collection('plaza_categories').doc(row.id).set(row);
    await db.collection('plaza_coaches').doc('coach').set({id:'coach',name:'示范教练',tier:'curated'});
    const service=createContentWorkbench(db,staff,{now:()=>clock,workerKey:'fixture-worker',mediaInfo:async({fileId})=>({success:true,mediaInfo:{vodURL:`https://1000000001.vod-qcloud.com/${fileId}.mp4`,coverURL:'https://1000000001.vod-qcloud.com/cover.jpg',duration:60}})}),call=(action,params={},token=editor.token)=>service.handle(action,params,token);
    const worker=(action,params={})=>call(action,{...params,workerKey:'fixture-worker'},null),rows=async table=>(await db.collection(table).where({}).get()).data;
    async function seed(id,extra={}){const v={videoId:id,title:'右曲球握杆练习',description:'右曲球纠正示范',contentId:`douyin:${id}`,sourceAwemeId:id,categoryId:'slice',parentCategoryId:'swing',coachId:'coach',vodFileId:`file-${id}`,vodURL:`https://1000000001.vod-qcloud.com/${id}.mp4`,coverURL:'https://1000000001.vod-qcloud.com/cover.jpg',workflowStatus:'pending_review',status:'unpublished',isAuthorized:false,revision:0,...extra};await db.collection('plaza_videos').doc(id).set(v);return v;}
    async function example(id,usage='learning'){await seed(id);const confirmed=await call('ConfirmClassification',{videoId:id,expectedRevision:0,clientMutationId:`confirm-${id}`});const approved=await call('ApproveClassificationExample',{feedbackId:confirmed.feedback.feedbackId,expectedRevision:1,usage},owner.token);return approved.feedback;}
    return {db,staff,owner,editor,manager,call,worker,rows,seed,example,advance:ms=>clock+=ms};}

test('classification corrections are pending, ordinary edits are not samples, and save retries are idempotent',async()=>{
    const f=await fixture();await f.seed('100001');
    const params={videoId:'100001',expectedRevision:0,clientMutationId:'ordinary-edit',video:{description:'新的普通说明'}};
    const a=await f.call('SaveVideo',params),b=await f.call('SaveVideo',params);assert.equal(a.video.revision,b.video.revision);assert.equal((await f.rows(COLLECTIONS.FEEDBACK)).length,0);
    const corrected=await f.call('SaveVideo',{videoId:'100001',expectedRevision:a.video.revision,clientMutationId:'correction',video:{categoryId:'hook',contentSummary:'右曲球教学中的杆面控制'}});
    assert.equal(corrected.feedback.status,'pending');assert.equal(corrected.feedback.previousCategoryId,'slice');assert.equal(corrected.feedback.categoryId,'hook');
    assert.equal((await f.worker('GetClassificationContext',{title:'右曲球杆面控制',sourceIdentity:'douyin:new'})).examples.length,0);
    await assert.rejects(f.call('SaveVideo',{...params,video:{description:'同一标识不同内容'}}),{code:'MUTATION_CONFLICT'});
});
test('idempotent save and confirmation snapshots are redacted again after the same account loses its manager role',async()=>{
    const f=await fixture();await f.seed('100019',{sourceAuthorId:'provider-internal-id',rankingBreakdown:{private:1}});
    const edit={videoId:'100019',expectedRevision:0,clientMutationId:'role-safe-save',video:{title:'保存后的标题'}};
    const original=await f.call('SaveVideo',edit,f.manager.token);assert.equal(original.video.sourceAuthorId,'provider-internal-id');
    const confirmation={videoId:'100019',expectedRevision:1,clientMutationId:'role-safe-confirm'};
    const confirmed=await f.call('ConfirmClassification',confirmation,f.manager.token);assert.equal(confirmed.video.sourceAuthorId,'provider-internal-id');
    await f.staff.updateAccount({token:f.owner.token,accountId:f.manager.actor.accountId,role:'editor'});
    const reduced=await f.staff.login({username:'manager',password:'fixture-password'});
    for(const [name,params]of [['SaveVideo',edit],['ConfirmClassification',confirmation]]){
        const retry=await f.call(name,params,reduced.token);assert.equal(retry.video.sourceAuthorId,undefined);assert.equal(retry.video.rankingBreakdown,undefined);
        assert.equal(retry.video.title,'保存后的标题');
    }
    assert.equal((await f.rows(COLLECTIONS.FEEDBACK)).length,1);
});
test('example approval requires explicit capability and confirmation records agreeing with the original answer',async()=>{
    const f=await fixture();await f.seed('100002');const saved=await f.call('ConfirmClassification',{videoId:'100002',expectedRevision:0,clientMutationId:'agree'});
    assert.equal(saved.feedback.kind,'confirmation');assert.equal(saved.feedback.previousCategoryId,saved.feedback.categoryId);
    await assert.rejects(f.call('ApproveClassificationExample',{feedbackId:saved.feedback.feedbackId,expectedRevision:1},f.manager.token),{code:'STAFF_FORBIDDEN'});
    await f.staff.updateAccount({token:f.owner.token,accountId:f.manager.actor.accountId,canApproveClassificationExamples:true});
    const manager=await f.staff.login({username:'manager',password:'fixture-password'});
    assert.equal((await f.call('ApproveClassificationExample',{feedbackId:saved.feedback.feedbackId,expectedRevision:1},manager.token)).feedback.status,'approved');
    await assert.rejects(f.call('RevokeClassificationExample',{feedbackId:saved.feedback.feedbackId,expectedRevision:1},manager.token),{code:'EDIT_CONFLICT'});
});
test('retrieval uses at most five approved learning examples, never evaluation or same-source/asset data',async()=>{
    const f=await fixture(),approved=[];for(let i=0;i<7;i++)approved.push(await f.example(`20000${i}`));const holdout=await f.example('200099','evaluation');
    const result=await f.worker('GetClassificationContext',{title:'右曲球握杆练习',description:'右曲球纠正示范',sourceIdentity:approved[0].sourceIdentity,assetIdentity:approved[1].assetIdentity});
    assert.equal(result.examples.length,5);assert.ok(!result.exampleIds.includes(approved[0].feedbackId));assert.ok(!result.exampleIds.includes(approved[1].feedbackId));assert.ok(!result.exampleIds.includes(holdout.feedbackId));
    const revoked=approved[2];await f.call('RevokeClassificationExample',{feedbackId:revoked.feedbackId,expectedRevision:revoked.revision},f.owner.token);
    assert.ok(!(await f.worker('GetClassificationContext',{title:'右曲球握杆练习',sourceIdentity:'new'})).exampleIds.includes(revoked.feedbackId));
});
test('retrieval ranks metadata first and only checks enough source videos to fill five valid examples',async()=>{
    const f=await fixture();for(let i=0;i<20;i++)await f.example(`2100${String(i).padStart(2,'0')}`);
    f.db.queries.length=0;
    const result=await f.worker('GetClassificationContext',{title:'右曲球握杆练习',sourceIdentity:'new-source'});
    assert.equal(result.examples.length,5);
    assert.equal(f.db.queries.filter(q=>q.name==='plaza_videos'&&q.filter.videoId).length,5);
    const expired=result.examples[0];await f.db.collection('plaza_videos').doc((await f.call('ListClassificationFeedback',{status:'approved',pageSize:100})).feedback.find(x=>x.feedbackId===expired.exampleId).videoId).update({contentSummary:'未经重新批准的新内容'});
    f.db.queries.length=0;const refreshed=await f.worker('GetClassificationContext',{title:'右曲球握杆练习',sourceIdentity:'new-source'});
    assert.equal(refreshed.examples.length,5);assert.ok(!refreshed.exampleIds.includes(expired.exampleId));assert.equal(f.db.queries.filter(q=>q.name==='plaza_videos'&&q.filter.videoId).length,6);
});
test('summary, category, material or taxonomy changes immediately invalidate old approved examples',async()=>{
    const f=await fixture(),sample=await f.example('300001');
    await f.call('SaveVideo',{videoId:sample.videoId,expectedRevision:1,video:{contentSummary:'换一个内容摘要'}});
    assert.equal((await f.call('ListClassificationFeedback',{status:'invalidated'})).feedback.length,1);
    assert.equal((await f.worker('GetClassificationContext',{title:'右曲球握杆练习',sourceIdentity:'other'})).examples.length,0);
    const next=await f.example('300002');await f.call('SaveCategory',{category:{id:'slice',name:'右曲球纠正',parentId:'swing'}},f.owner.token);
    assert.ok((await f.call('ListClassificationFeedback',{status:'invalidated'})).feedback.some(row=>row.feedbackId===next.feedbackId));
});
test('obsolete pending corrections leave the approval queue and evaluation usage has its own filter',async()=>{
    const f=await fixture();await f.seed('300010');
    const pending=await f.call('ConfirmClassification',{videoId:'300010',expectedRevision:0});
    await f.call('SaveVideo',{videoId:'300010',expectedRevision:1,video:{categoryId:'hook'}});
    const list=await f.call('ListClassificationFeedback',{status:'pending'});
    assert.ok(!list.feedback.some(row=>row.feedbackId===pending.feedback.feedbackId));
    const holdout=await f.example('300011','evaluation');assert.deepEqual((await f.call('ListClassificationFeedback',{status:'evaluation'})).feedback.map(x=>x.feedbackId),[holdout.feedbackId]);
    const changed=await f.example('300012');await f.call('SaveVideo',{videoId:'300012',expectedRevision:1,video:{vodFileId:'replacement-300012',vodURL:'https://1000000001.vod-qcloud.com/replacement-300012.mp4'}},f.owner.token);
    assert.ok((await f.call('ListClassificationFeedback',{status:'invalidated'})).feedback.some(x=>x.feedbackId===changed.feedbackId));
});
test('prediction snapshots are immutable and linked through the stable source identity',async()=>{
    const f=await fixture();const prediction={predictionId:'prediction_fixture',sourceIdentity:'douyin:400001',title:'右曲球握杆练习',description:'资料',contentSummary:'摘要',categoryId:'slice',model:'fixture-model',promptVersion:'v2',exampleIds:['reviewed-1']};
    await f.worker('RecordClassificationPrediction',{prediction});const duplicate=await f.worker('RecordClassificationPrediction',{prediction:{...prediction,categoryId:'hook'}});assert.equal(duplicate.prediction.categoryId,'slice');
    await f.seed('400001');const detail=await f.call('VideoDetail',{videoId:'400001'});assert.equal(detail.predictions[0].predictionId,'prediction_fixture');
    const confirmed=await f.call('ConfirmClassification',{videoId:'400001',expectedRevision:0});assert.equal(confirmed.feedback.predictionId,'prediction_fixture');
    await assert.rejects(f.call('RecordClassificationPrediction',{prediction}),{code:'WORKER_UNAUTHORIZED'});
});
test('evaluation freezes independent inputs, resumes paired results and reports without changing video records',async()=>{
    const f=await fixture();await f.example('500001');const holdout=await f.example('500002','evaluation'),before=await f.rows('plaza_videos');
    const created=await f.call('CreateClassificationEvaluation',{},f.owner.token);assert.equal(created.evaluation.status,'queued');assert.equal(created.evaluation.samples.length,1);
    const claimed=await f.worker('ClaimClassificationEvaluation');const id=claimed.evaluation.evaluationId,sampleId=holdout.feedbackId,token=claimed.leaseToken;
    assert.ok(claimed.evaluation.samples[0].examples.every(e=>e.exampleId!==sampleId));
    await f.worker('UpdateClassificationEvaluation',{evaluationId:id,leaseToken:token,results:{[sampleId]:{baseline:{categoryId:'hook'}}}});
    f.advance(301000);const resumed=await f.worker('ClaimClassificationEvaluation');assert.equal(resumed.evaluation.results[sampleId].baseline.categoryId,'hook');
    await assert.rejects(f.worker('UpdateClassificationEvaluation',{evaluationId:id,leaseToken:token,status:'completed'}),{code:'LEASE_EXPIRED'});
    const completed=await f.worker('UpdateClassificationEvaluation',{evaluationId:id,leaseToken:resumed.leaseToken,status:'completed',results:{[sampleId]:{enhanced:{categoryId:'slice'}}}});
    assert.equal(completed.evaluation.report.baseline.categoryAccuracy,0);assert.equal(completed.evaluation.report.enhanced.categoryAccuracy,1);assert.deepEqual(await f.rows('plaza_videos'),before);
});
test('evaluation creation retries reuse the same queued task without persisting authentication inputs',async()=>{
    const f=await fixture();await f.example('500010','evaluation');
    const a=await f.call('CreateClassificationEvaluation',{clientMutationId:'eval-retry',ignoredToken:'not-a-training-field'},f.owner.token);
    const b=await f.call('CreateClassificationEvaluation',{clientMutationId:'eval-retry'},f.owner.token);
    assert.equal(a.evaluation.evaluationId,b.evaluation.evaluationId);assert.equal((await f.rows(COLLECTIONS.EVALUATIONS)).length,1);
    assert.ok(!(JSON.stringify(await f.rows(COLLECTIONS.MUTATIONS))).includes('not-a-training-field'));
});
test('revoked evaluation or learning references stop queued evaluations before further model calls',async()=>{
    const f=await fixture();const learned=await f.example('600001');await f.example('600002','evaluation');const created=await f.call('CreateClassificationEvaluation',{},f.owner.token);
    await f.call('RevokeClassificationExample',{feedbackId:learned.feedbackId,expectedRevision:learned.revision},f.owner.token);
    assert.equal((await f.worker('ClaimClassificationEvaluation')).evaluation,null);
    assert.equal((await f.call('GetClassificationEvaluation',{evaluationId:created.evaluation.evaluationId})).evaluation.status,'failed');
});
test('review queue is a fixed ordered ID snapshot, items are bounded and do not rebuild the queue',async()=>{
    const f=await fixture();for(let i=0;i<4;i++)await f.seed(`70000${i}`,{workflowStatus:'published',status:'published',isAuthorized:true,updatedAt:i});
    const queue=await f.call('GetReviewQueue');assert.equal(queue.queueIds.length,4);
    await f.call('SaveVideo',{videoId:'700003',expectedRevision:0,video:{description:'不移动既有快照'}});
    const items=await f.call('GetReviewQueueItems',{videoIds:queue.queueIds.slice(1,3)});assert.deepEqual(items.videos.map(v=>v.videoId),queue.queueIds.slice(1,3));
    await assert.rejects(f.call('GetReviewQueueItems',{videoIds:Array(21).fill('700000')}),{code:'INVALID_QUEUE'});
});
