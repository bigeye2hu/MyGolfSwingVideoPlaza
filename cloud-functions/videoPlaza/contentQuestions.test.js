'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {createPlazaTestDatabase}=require('../testSupport/plazaDatabase');
const {createContentStaffService}=require('./contentStaff');
const {createContentWorkbench,COLLECTIONS}=require('./contentWorkbench');
const {createContentQuestions,COLLECTIONS:Q}=require('./contentQuestions');
const {isPublicVideo}=require('./publicSource');

async function fixture(){
    const db=createPlazaTestDatabase();let time=Date.UTC(2026,11,1);
    const staff=createContentStaffService(db,{now:()=>time,ownerSecret:'local-question-owner'});
    const owner=await staff.issueOwnerSession({ownerSecret:'local-question-owner'});
    for(const role of ['editor','manager'])await staff.createAccount({token:owner.token,username:role,displayName:role,password:'local-only-password',role});
    const editor=await staff.login({username:'editor',password:'local-only-password'}),manager=await staff.login({username:'manager',password:'local-only-password'});
    const service=createContentWorkbench(db,staff,{now:()=>time,workerKey:'local-only-worker'});
    await service.ensureCollections();
    await db.collection('plaza_coaches').doc('c1').set({id:'c1',name:'示范教练',tier:'curated'});
    await db.collection('plaza_coaches').doc('c2').set({id:'c2',name:'另一教练',tier:'curated'});
    await db.collection('plaza_categories').doc('root').set({id:'root',name:'挥杆'});
    await db.collection('plaza_categories').doc('child').set({id:'child',name:'站位',parentId:'root'});
    const call=(name,params={},token=editor.token)=>service.handle(name,params,token);
    const rows=async table=>(await db.collection(table).where({}).limit(2000).get()).data;
    const raw=async(id)=>(await rows('plaza_videos')).find(v=>v.videoId===id);
    const question=async(id,extra={})=>db.collection(Q.QUESTIONS).doc(id).set({questionId:id,title:`问题${id}`,summary:'说明',enabled:true,revision:1,updatedAt:time,...extra});
    const seed=async(id,extra={})=>{
        const value={videoId:id,title:'挥杆教学',description:'动作要点',categoryId:'child',parentCategoryId:'root',coachId:'c1',
            vodFileId:'same-verified-file',vodURL:'https://1000000001.vod-qcloud.com/original.mp4',coverURL:'https://example.test/cover.jpg',duration:60,
            workflowStatus:'published',status:'published',isAuthorized:true,publishTime:'2026-01-01T00:00:00Z',firstAvailableAt:'2026-01-01T00:00:00Z',
            revision:0,mediaRevision:4,tags:['动作'],stats:{views:8,likes:2,favorites:3,comments:4},
            rightsStatus:'authorized',qualityStatus:'standard',qualityReview:{qualityScore:80,source:'manual',reviewedBy:'previous'},
            contentMetadata:{topicIds:['swing'],problemIds:['slice'],formats:['drill'],skillLevels:['beginner'],reviewStatus:'reviewed',reviewedBy:'previous'},...extra};
        await db.collection('plaza_videos').doc(id).set(value);return value;
    };
    return {db,staff,owner,editor,manager,service,call,rows,raw,seed,question,advance:()=>{time+=1000;}};
}

test('question library writes require a live manager or owner; editors may read and associate without forged capabilities',async()=>{
    const f=await fixture();await f.question('q1');await f.seed('v');
    await assert.rejects(f.call('ListQuestions',{},''),{code:'STAFF_SESSION_REQUIRED'});
    assert.equal((await f.call('ListQuestions')).questions.length,1);
    assert(!(await f.call('Me')).capabilities.includes('question.manage'));
    assert((await f.call('Me',{},f.manager.token)).capabilities.includes('question.manage'));
    for(const [name,params]of [['SaveQuestion',{question:{title:'未授权'}}],['SetQuestionStatus',{questionId:'q1',expectedRevision:1,enabled:false}]])
        await assert.rejects(f.call(name,{...params,role:'owner',capabilities:['question.manage']}),{code:'STAFF_FORBIDDEN'});
    const result=await f.call('SetVideoQuestions',{videoId:'v',questionIds:['q1'],expectedRevision:0});
    assert.deepEqual(result.video.questionIds,['q1']);assert.equal(isPublicVideo(result.video),true);
});

test('question create retries are idempotent and updates require exact versions without leaking request credentials to audit',async()=>{
    const f=await fixture(),params={clientMutationId:'question-create-once',question:{title:'  如何 改善站位 ',summary:'具体说明',enabled:false},adminKey:'never-store',token:'never-store'};
    const first=await f.call('SaveQuestion',params,f.manager.token),retry=await f.call('SaveQuestion',params,f.manager.token);
    assert.equal(first.question.questionId,retry.question.questionId);assert.equal((await f.rows(Q.QUESTIONS)).length,1);
    assert.equal(first.question.title,'如何 改善站位');assert.equal(first.question.enabled,false);
    const audit=(await f.rows(COLLECTIONS.AUDIT)).filter(r=>r.action==='question.save');
    assert.equal(audit.length,1);assert.equal(audit[0].actor.id,f.manager.actor.accountId);assert(!JSON.stringify(audit).includes('never-store'));
    await assert.rejects(f.call('SaveQuestion',{...params,question:{title:'不同内容'}},f.manager.token),{code:'MUTATION_CONFLICT'});
    const id=first.question.questionId;
    await assert.rejects(f.call('SaveQuestion',{questionId:id,question:{title:'没有版本'}},f.manager.token),{code:'EDIT_CONFLICT'});
    const results=await Promise.allSettled(['修改甲','修改乙'].map(title=>f.call('SaveQuestion',{questionId:id,expectedRevision:1,question:{title}},f.manager.token)));
    assert.equal(results.filter(r=>r.status==='fulfilled').length,1);assert.equal(results.find(r=>r.status==='rejected').reason.code,'EDIT_CONFLICT');
    assert.equal((await f.rows(Q.QUESTIONS))[0].enabled,false);
});

test('invalid question text and removed edit targets cannot create or silently resurrect question records',async()=>{
    const f=await fixture();
    for(const [question,code]of [[{title:' '},'QUESTION_TITLE_REQUIRED'],[{title:'长'.repeat(41)},'QUESTION_TITLE_REQUIRED'],[{title:'有效',summary:'长'.repeat(201)},'QUESTION_SUMMARY_TOO_LONG'],[{title:'有效',enabled:'false'},'INVALID_QUESTION_STATUS']])
        await assert.rejects(f.call('SaveQuestion',{question},f.manager.token),{code});
    await f.question('removed');await f.db.collection(Q.QUESTIONS).doc('removed').remove();
    await assert.rejects(f.call('SaveQuestion',{questionId:'removed',expectedRevision:1,question:{title:'不能复活'}},f.manager.token),{code:'EDIT_CONFLICT'});
    assert.equal((await f.rows(Q.QUESTIONS)).length,0);
});

test('SaveVideo saves title and ordered question choices atomically while preserving media, review, taxonomy and publication',async()=>{
    const f=await fixture();await f.question('q1');await f.question('q2');const before=await f.seed('v');
    const result=await f.call('SaveVideo',{videoId:'v',expectedRevision:0,video:{title:'新标题',questionIds:['q2','q1']}});
    assert.equal(result.video.title,'新标题');assert.deepEqual(result.video.questionIds,['q2','q1']);
    for(const key of ['vodFileId','vodURL','coverURL','duration','mediaRevision','categoryId','parentCategoryId','coachId','stats','publishTime','firstAvailableAt','isAuthorized','status','workflowStatus'])assert.deepEqual(result.video[key],before[key],key);
    assert.deepEqual(result.video.contentMetadata.problemIds,['slice']);assert.equal(result.video.contentMetadata.reviewedBy,'previous');
    const links=await f.rows(Q.VIDEO_QUESTIONS);assert.equal(links.length,2);assert(links.every(r=>r.coachId==='c1'&&r.publiclyVisible===true&&r.videoRevision===1));
    assert.equal((await f.rows(COLLECTIONS.AUDIT)).filter(r=>r.action==='video.save').length,1);
});

test('invalid, disabled, excessive and stale relation choices roll back the accompanying content edit',async()=>{
    const f=await fixture();await f.question('q1');await f.question('off',{enabled:false});await f.seed('v');
    const cases=[[['missing'],'QUESTION_NOT_FOUND'],[['off'],'QUESTION_DISABLED'],[Array.from({length:13},(_,i)=>'q'+i),'QUESTION_LIMIT']];
    for(const [questionIds,code]of cases){await assert.rejects(f.call('SaveVideo',{videoId:'v',expectedRevision:0,video:{title:'不能保存',questionIds}}),{code});assert.equal((await f.raw('v')).title,'挥杆教学');}
    await f.call('SetVideoQuestions',{videoId:'v',expectedRevision:0,questionIds:['q1']});
    await assert.rejects(f.call('SetVideoQuestions',{videoId:'v',expectedRevision:0,questionIds:[]}),{code:'EDIT_CONFLICT'});
    assert.deepEqual((await f.raw('v')).questions.map(q=>q.questionId),['q1']);assert.equal((await f.rows(Q.VIDEO_QUESTIONS)).length,1);
});

test('relation, audit and question writes roll back together when any durable write fails',async()=>{
    const f=await fixture();await f.question('q1');await f.seed('v');
    for(const table of [Q.VIDEO_QUESTIONS,COLLECTIONS.AUDIT]){
        f.db.failWriteCollection=table;
        await assert.rejects(f.call('SaveVideo',{videoId:'v',expectedRevision:0,video:{title:'不能保存',questionIds:['q1']}}),/write failed/);
        assert.equal((await f.raw('v')).title,'挥杆教学');assert.equal((await f.raw('v')).revision,0);assert.equal((await f.rows(Q.VIDEO_QUESTIONS)).length,0);
        await assert.rejects(f.call('SetVideoQuestions',{videoId:'v',expectedRevision:0,questionIds:['q1']}),/write failed/);
        assert.equal((await f.raw('v')).questions,undefined);
        delete f.db.failWriteCollection;
    }
    f.db.failWriteCollection=COLLECTIONS.AUDIT;
    await assert.rejects(f.call('SaveQuestion',{question:{title:'不能创建'}},f.manager.token),/write failed/);
    assert.equal((await f.rows(Q.QUESTIONS)).length,1);
});

test('catalog disable and rename do not fan out writes or publish drafts, and re-enable uses current canonical names',async()=>{
    const f=await fixture();await f.question('q1');await f.seed('live',{questions:[{questionId:'q1',title:'旧题名'}]});await f.seed('draft',{questions:[{questionId:'q1',title:'旧题名'}],status:'unpublished',workflowStatus:'draft',isAuthorized:false});
    const before=await f.rows('plaza_videos');
    let result=await f.call('SetQuestionStatus',{questionId:'q1',expectedRevision:1,enabled:false},f.manager.token);
    assert.equal(result.question.linkedVideoCount,2);assert.equal(result.question.publicVideoCount,0);assert.deepEqual(await f.rows('plaza_videos'),before);
    assert.deepEqual((await f.service.questions.projectPublicVideos([await f.raw('live')]))[0].questions,[]);
    const privateDetail=await f.call('VideoDetail',{videoId:'draft'});assert.equal(privateDetail.video.questions[0].enabled,false);assert.equal(privateDetail.video.isAuthorized,false);
    result=await f.call('SaveQuestion',{questionId:'q1',expectedRevision:2,question:{title:'当前题名',enabled:true}},f.manager.token);
    assert.equal(result.question.linkedVideoCount,2);assert.equal(result.question.publicVideoCount,1);
    const publicDetail=await f.service.questions.publicGetQuestion({questionId:'q1',coachId:'c1'});
    assert.deepEqual(publicDetail.videos.map(v=>v.videoId),['live']);assert.equal(publicDetail.videos[0].questions[0].title,'当前题名');
    assert.deepEqual(await f.rows('plaza_videos'),before);
});

test('previous disabled choices may remain or be removed but cannot be newly linked; missing questions remain visibly unavailable',async()=>{
    const f=await fixture();await f.question('off',{enabled:false});await f.question('on');await f.seed('existing',{questions:[{questionId:'off',title:'旧题名'}]});await f.seed('other');
    let result=await f.call('SetVideoQuestions',{videoId:'existing',expectedRevision:0,questionIds:['off','on']});
    assert.deepEqual(result.video.questionIds,['off','on']);assert.equal(result.video.questions[0].enabled,false);
    await assert.rejects(f.call('SetVideoQuestions',{videoId:'other',expectedRevision:0,questionIds:['off']}),{code:'QUESTION_DISABLED'});
    result=await f.call('SetVideoQuestions',{videoId:'existing',expectedRevision:1,questionIds:['on']});assert.deepEqual(result.video.questionIds,['on']);
    await f.db.collection(Q.QUESTIONS).doc('on').remove();
    const detail=await f.call('VideoDetail',{videoId:'existing'});assert.equal(detail.video.questions[0].unavailable,true);
    await assert.rejects(f.call('SetVideoQuestions',{videoId:'existing',expectedRevision:2,questionIds:['on']}),{code:'QUESTION_NOT_FOUND'});
    assert.deepEqual((await f.call('SetVideoQuestions',{videoId:'existing',expectedRevision:2,questionIds:[]})).video.questionIds,[]);
});

test('legacy edge-only associations materialize on editing while an explicit empty canonical list never revives stale edges',async()=>{
    const f=await fixture();await f.question('q1');await f.seed('legacy');await f.seed('cleared',{questions:[]});
    for(const videoId of ['legacy','cleared'])await f.db.collection(Q.VIDEO_QUESTIONS).doc('old-'+videoId).set({videoId,questionId:'q1',title:'缓存题名',coachId:'c2'});
    assert.deepEqual((await f.call('VideoDetail',{videoId:'legacy'})).video.questionIds,['q1']);
    assert.deepEqual((await f.call('VideoDetail',{videoId:'cleared'})).video.questionIds,[]);
    const saved=await f.call('SaveVideo',{videoId:'legacy',expectedRevision:0,video:{description:'普通整理'}});
    assert.deepEqual(saved.video.questions.map(q=>q.questionId),['q1']);assert.equal((await f.raw('legacy')).questions[0].title,'问题q1');
    assert.deepEqual((await f.service.questions.publicGetQuestion({questionId:'q1'})).videos.map(v=>v.videoId),['legacy']);
    const links=await f.rows(Q.VIDEO_QUESTIONS);assert.equal(links.filter(r=>r.videoId==='legacy').length,1);assert.equal(links.find(r=>r.videoId==='legacy').coachId,'c1');
});

test('coach moves and offline transitions synchronize edge snapshots while live public counts never trust stale cached visibility',async()=>{
    const f=await fixture();await f.question('q1');await f.seed('v',{questions:[{questionId:'q1',title:'问题q1'}]});
    let changed=await f.call('SaveVideo',{videoId:'v',expectedRevision:0,video:{coachId:'c2'}});
    assert.equal((await f.rows(Q.VIDEO_QUESTIONS))[0].coachId,'c2');assert.equal((await f.service.questions.publicCoachQuestions({coachId:'c1'})).questions.length,0);
    assert.equal((await f.service.questions.publicCoachQuestions({coachId:'c2'})).questions[0].videoCount,1);
    changed=await f.call('OfflineVideo',{videoId:'v',expectedRevision:changed.video.revision});
    assert.equal((await f.rows(Q.VIDEO_QUESTIONS))[0].publiclyVisible,false);assert.equal((await f.service.questions.publicCoachQuestions({coachId:'c2'})).questions.length,0);
    assert.equal((await f.call('ListQuestions')).questions[0].linkedVideoCount,1);assert.equal((await f.call('ListQuestions')).questions[0].publicVideoCount,0);
});

test('catalog and relation lists page across more than two hundred records without false exhaustion or duplicate targets',async()=>{
    const f=await fixture();
    for(let i=0;i<235;i++)await f.question(`q${String(i).padStart(3,'0')}`);
    for(let i=0;i<225;i++)await f.seed(`v${String(i).padStart(3,'0')}`,{questions:[{questionId:'q000',title:'旧题名'}],...(i%2?{status:'unpublished',workflowStatus:'draft',isAuthorized:false}:{})});
    const qids=[],vids=[];
    for(let page=1;page<=3;page++){
        const q=await f.call('ListQuestions',{page,pageSize:100}),v=await f.call('GetQuestionVideos',{questionId:'q000',page,pageSize:100});
        assert.equal(q.total,235);assert.equal(v.total,225);qids.push(...q.questions.map(r=>r.questionId));vids.push(...v.videos.map(r=>r.videoId));
    }
    assert.equal(new Set(qids).size,235);assert.equal(new Set(vids).size,225);
    const publicDetail=await f.service.questions.publicGetQuestion({questionId:'q000'});assert.equal(publicDetail.videos.length,113);
    assert.equal((await f.call('ListQuestions',{query:'问题q000'})).questions[0].publicVideoCount,113);
});

test('read failures are not converted into an empty library or a saved result when validation is uncertain',async()=>{
    const f=await fixture();await f.question('q1');await f.seed('v');f.db.failReadCollection=Q.QUESTIONS;
    await assert.rejects(f.call('ListQuestions'),/read unavailable/);
    await assert.rejects(f.call('GetQuestionVideos',{questionId:'q1'}),/read unavailable/);
    await assert.rejects(f.call('SaveVideo',{videoId:'v',expectedRevision:0,video:{title:'不能在未知状态下保存',questionIds:['q1']}}),/read unavailable/);
    assert.equal((await f.raw('v')).revision,0);assert.equal((await f.raw('v')).title,'挥杆教学');
});

test('question mutations recheck live account authority inside their transactions',async()=>{
    const f=await fixture(),original=f.staff.requireCapability;let revoked=false;
    f.staff.requireCapability=async p=>{const actor=await original(p);if(!revoked&&p.capability==='question.manage'){revoked=true;await f.staff.setAccountStatus({token:f.owner.token,accountId:f.manager.actor.accountId,status:'disabled'});}return actor;};
    await assert.rejects(f.call('SaveQuestion',{question:{title:'撤权后不能创建'}},f.manager.token),{code:'STAFF_SESSION_EXPIRED'});
    assert.equal((await f.rows(Q.QUESTIONS)).length,0);
});

test('idempotent Set and Patch question responses are redacted again after manager-to-editor downgrade',async()=>{
    const f=await fixture();await f.question('q1');await f.question('q2');await f.seed('v',{sourceAuthorId:'internal-source',classificationHit:{internal:true},rankingBreakdown:{internal:true}});
    const set={videoId:'v',expectedRevision:0,questionIds:['q1'],clientMutationId:'role-safe-set'};
    const patch={videoId:'v',expectedRevision:1,addQuestionIds:['q2'],removeQuestionIds:[],clientMutationId:'role-safe-patch'};
    for(const [name,p]of [['SetVideoQuestions',set],['PatchVideoQuestions',patch]])assert.equal((await f.call(name,p,f.manager.token)).video.sourceAuthorId,'internal-source');
    await f.staff.updateAccount({token:f.owner.token,accountId:f.manager.actor.accountId,role:'editor'});
    const reduced=await f.staff.login({username:'manager',password:'local-only-password'});
    for(const [name,p]of [['SetVideoQuestions',set],['PatchVideoQuestions',patch]]){
        const retry=await f.call(name,p,reduced.token);for(const key of ['_id','sourceAuthorId','rankingBreakdown','classificationHit','searchText','baseWeight','addedBy'])assert.equal(retry.video[key],undefined,key);
    }
    assert.equal((await f.raw('v')).revision,2);assert.deepEqual((await f.raw('v')).questions.map(q=>q.questionId),['q1','q2']);
    assert.equal((await f.rows(COLLECTIONS.AUDIT)).filter(r=>r.action==='video.questions').length,2);
});

test('legacy first writes initialize missing collections and preserve omitted fields without copying caller credentials',async()=>{
    const db=createPlazaTestDatabase(),original=db.collection.bind(db),created=new Set(['plaza_videos','plaza_coaches']);
    await original('plaza_videos').doc('v').set({videoId:'v',coachId:'c1',title:'教学',isAuthorized:false,status:'unpublished',revision:0});
    db.createCollection=async name=>{if(created.has(name))throw Object.assign(new Error('already exists'),{code:'COLLECTION_EXIST'});created.add(name);};
    db.collection=name=>{const c=original(name),w=c.where.bind(c),doc=c.doc.bind(c);c.where=p=>{const query=w(p),get=query.get.bind(query);query.get=async()=>{if(!created.has(name))throw Object.assign(new Error('collection not exist'),{code:'DATABASE_COLLECTION_NOT_EXIST'});return get();};return query;};c.doc=id=>{const ref=doc(id),set=ref.set.bind(ref);ref.set=async data=>{assert(created.has(name),'collection must be initialized before writing');return set(data);};return ref;};return c;};
    const q=createContentQuestions(db),actor={id:'legacy-owner',role:'owner',displayName:'负责人'};
    const saved=await q.legacySaveQuestion({title:'先创建',summary:'保留说明',enabled:false,adminKey:'never-store'},{actor});
    assert(created.has(Q.QUESTIONS)&&created.has(Q.VIDEO_QUESTIONS)&&created.has('plaza_content_changes'));
    const id=saved.question.questionId;
    const edit=await q.legacySaveQuestion({questionId:id,title:'只改标题'},{actor});assert.equal(edit.question.enabled,false);assert.equal(edit.question.summary,'保留说明');
    await q.legacySaveQuestion({questionId:id,enabled:true},{actor});await q.legacySetVideoQuestions({videoId:'v',questionIds:[id]},{actor});
    assert.equal((await original('plaza_videos').doc('v').get()).data[0].questions[0].questionId,id);
    assert(!(JSON.stringify((await original('plaza_content_changes').where({}).get()).data).includes('never-store')));
});
