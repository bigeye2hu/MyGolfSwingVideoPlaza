'use strict';

const crypto=require('crypto');
const COLLECTIONS={PREDICTIONS:'plaza_classification_predictions',FEEDBACK:'plaza_classification_feedback',
    EVALUATIONS:'plaza_classification_evaluations',MUTATIONS:'plaza_content_mutations'};
const text=(value,max=200)=>typeof value==='string'?value.trim().slice(0,max):'';
const hash=value=>crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
const fail=(code,message)=>Object.assign(new Error(message),{code});
const first=result=>Array.isArray(result?.data)?result.data[0]:result?.data;
const plain=value=>{const {_id,...rest}=value;return rest;};
const inputFor=v=>({title:text(v.title,500),description:text(v.description,4000),contentSummary:text(v.contentSummary,2000)});
const sourceFor=v=>String(v.contentId||(v.sourceAwemeId?`douyin:${v.sourceAwemeId}`:v.sourceVideoId?`${v.sourcePlatform||'douyin'}:${v.sourceVideoId}`:v.videoId||''));
const assetFor=v=>text(v.vodFileId,200)||text(v.vodURL,3000);
const fingerprint=v=>hash([sourceFor(v),assetFor(v),v.categoryId||'',v.parentCategoryId||'',inputFor(v)]);
function taxonomyVersion(categories){return hash(categories.map(c=>({id:c.id,name:c.name,parentId:c.parentId||'',description:c.description||''})).sort((a,b)=>a.id.localeCompare(b.id)));}
function bigrams(value){const s=[...String(value).toLowerCase().replace(/[^\p{L}\p{N}]/gu,'')];return new Set(s.slice(0,-1).map((c,i)=>c+s[i+1]));}
function similarity(a,b){const aa=bigrams(a),bb=bigrams(b);if(!aa.size||!bb.size)return 0;return [...aa].filter(x=>bb.has(x)).length/Math.sqrt(aa.size*bb.size);}

function createClassificationLearning(db,{now=Date.now,audit=async()=>{}}={}){
    async function read(ref){try{return first(await ref.get());}catch(e){if(['DATABASE_DOCUMENT_NOT_EXIST','DOCUMENT_NOT_FOUND'].includes(e.code))return null;throw e;}}
    async function scan(table,storage=db,filter={}){const rows=[];let after='';for(;;){const r=await storage.collection(table).where({...filter,...(after?{_id:db.command.gt(after)}:{})}).orderBy('_id','asc').limit(100).get();rows.push(...r.data);if(r.data.length<100)return rows;after=r.data.at(-1)._id;}}
    const categories=(storage=db)=>scan('plaza_categories',storage);
    const video=(id,storage=db)=>storage.collection('plaza_videos').where({videoId:id}).limit(1).get().then(first);
    async function mutation(tx,actor,kind,id,payload){
        if(!id)return null;
        if(!/^[A-Za-z0-9_.:-]{1,160}$/.test(id))throw fail('INVALID_MUTATION','保存标识无效，请重新打开内容');
        const key=hash([actor.accountId||actor.id,kind,id]),ref=tx.collection(COLLECTIONS.MUTATIONS).doc(key),old=await read(ref),requestHash=hash(payload);
        if(old&&old.requestHash!==requestHash)throw fail('MUTATION_CONFLICT','同一保存操作包含不同内容，请重新提交');
        return {ref,requestHash,response:old?.response};
    }
    async function saveMutation(m,response){if(m)await m.ref.set({requestHash:m.requestHash,response,createdAt:now()});}
    async function currentFeedback(row,cats,storage=db,cache=null){
        if(!['pending','approved'].includes(row.status))return row;
        let v;
        if(cache){if(!cache.has(row.videoId))cache.set(row.videoId,video(row.videoId,storage));v=await cache.get(row.videoId);}
        else v=await video(row.videoId,storage);
        const reason=!v||v.deleted?'视频已不可用':row.taxonomyVersion!==taxonomyVersion(cats)?'分类体系已变化':row.videoFingerprint!==fingerprint(v)?'素材、分类或内容摘要已变化':'';
        return reason?{...row,status:'invalidated',invalidatedReason:reason}:row;
    }
    async function feedbackView(row,actor,cats,storage=db){return {...plain(await currentFeedback(row,cats,storage)),canApprove:!!actor?.capabilities?.includes('classification.examples.approve')};}
    async function invalidate(tx,videoId,reason){for(const row of await scan(COLLECTIONS.FEEDBACK,tx,{videoId}))if(['pending','approved'].includes(row.status))await tx.collection(COLLECTIONS.FEEDBACK).doc(row._id).set({...plain(row),status:'invalidated',invalidatedReason:reason,revision:(row.revision||0)+1,updatedAt:now()});}
    async function feedback(tx,actor,before,after,{explicit=false}={}){
        if(!explicit&&before.categoryId===after.categoryId&&(before.contentSummary||'')===(after.contentSummary||''))return null;
        const cats=await categories(tx),category=cats.find(c=>c.id===after.categoryId);
        if(explicit&&(!category?.parentId||/^pending_/.test(category.id)))throw fail('CATEGORY_REQUIRED','请先确认具体的二级分类');
        const predictionRows=(await scan(COLLECTIONS.PREDICTIONS,tx)).filter(p=>p.videoId===after.videoId||p.sourceIdentity===sourceFor(after)).sort((a,b)=>b.createdAt-a.createdAt);
        const id=`feedback_${crypto.randomUUID()}`,row={feedbackId:id,videoId:after.videoId,title:after.title||'',description:after.description||'',contentSummary:after.contentSummary||'',
            previousCategoryId:before.categoryId||'',categoryId:after.categoryId||'',parentCategoryId:category?.parentId||'',predictionId:predictionRows[0]?.predictionId||'',
            input:inputFor(after),sourceIdentity:sourceFor(after),assetIdentity:assetFor(after),videoFingerprint:fingerprint(after),taxonomyVersion:taxonomyVersion(cats),
            status:'pending',usage:'learning',revision:1,kind:explicit?'confirmation':'correction',createdAt:now(),updatedAt:now(),actor:{id:actor.accountId||actor.id,displayName:actor.displayName||'',role:actor.role}};
        await tx.collection(COLLECTIONS.FEEDBACK).doc(id).set(row);await audit(tx,actor,'classification.feedback',after.videoId,null,row);return row;
    }
    async function approve(tx,actor,params,revoke=false){
        if(!actor.capabilities.includes('classification.examples.approve'))throw fail('STAFF_FORBIDDEN','当前账号没有分类样例审批权限');
        const ref=tx.collection(COLLECTIONS.FEEDBACK).doc(text(params.feedbackId)),row=await read(ref);
        if(!row)throw fail('FEEDBACK_NOT_FOUND','分类样例不存在');
        if(Number(params.expectedRevision)!==Number(row.revision))throw fail('EDIT_CONFLICT','样例已更新，请重新读取后操作');
        const cats=await categories(tx),v=await video(row.videoId,tx);
        if(!revoke){
            if(!v||row.videoFingerprint!==fingerprint(v)||row.taxonomyVersion!==taxonomyVersion(cats))throw fail('EXAMPLE_INVALIDATED','内容或分类体系已变化，请重新确认分类后留样');
            if(!cats.some(c=>c.id===row.categoryId&&c.parentId&&!/^pending_/.test(c.id)))throw fail('CATEGORY_REQUIRED','请先确认具体的二级分类');
            if(!['learning','evaluation'].includes(params.usage||'learning'))throw fail('INVALID_USAGE','请选择学习参考或评测用途');
            for(const previous of await scan(COLLECTIONS.FEEDBACK,tx,{status:'approved'}))if(previous.feedbackId!==row.feedbackId&&
                (previous.sourceIdentity===row.sourceIdentity||row.assetIdentity&&previous.assetIdentity===row.assetIdentity)){
                await tx.collection(COLLECTIONS.FEEDBACK).doc(previous._id).set({...plain(previous),status:'invalidated',invalidatedReason:'已由较新的审核样例取代',revision:previous.revision+1,updatedAt:now()});
            }
        }
        const saved={...plain(row),status:revoke?'revoked':'approved',usage:revoke?row.usage:params.usage||'learning',revision:row.revision+1,updatedAt:now(),
            approval:{actorId:actor.accountId||actor.id,displayName:actor.displayName||'',at:now()},invalidatedReason:''};
        await ref.set(saved);await audit(tx,actor,revoke?'classification.revoke':'classification.approve',row.videoId,row,saved);return saved;
    }
    async function context(params,{storage=db,rows=null,cats=null,cache=new Map()}={}){
        cats=cats||await categories(storage);rows=rows||await scan(COLLECTIONS.FEEDBACK,storage,{status:'approved',usage:'learning'});
        const input=inputFor(params),identity=params.sourceIdentity||sourceFor(params),asset=params.assetIdentity||assetFor(params),eligible=[],version=taxonomyVersion(cats);
        for(const row of rows){if(row.usage!=='learning'||row.status!=='approved'||row.taxonomyVersion!==version||row.sourceIdentity===identity||asset&&row.assetIdentity===asset||row.videoId===params.videoId)continue;
            const score=similarity(Object.values(input).join(' '),Object.values(row.input||{}).join(' '));if(score>0)eligible.push({...row,similarity:score});}
        eligible.sort((a,b)=>b.similarity-a.similarity||b.updatedAt-a.updatedAt||a.feedbackId.localeCompare(b.feedbackId));
        const seen=new Set(),examples=[];
        for(const row of eligible){const key=row.sourceIdentity||row.videoId;if(seen.has(key))continue;
            if((await currentFeedback(row,cats,storage,cache)).status!=='approved')continue;
            seen.add(key);examples.push({exampleId:row.feedbackId,...row.input,categoryId:row.categoryId,parentCategoryId:row.parentCategoryId});if(examples.length===5)break;}
        return {success:true,taxonomyVersion:version,examples,exampleIds:examples.map(e=>e.exampleId)};
    }
    async function prediction(params){return db.runTransaction(async tx=>{
        const snapshot=params.prediction||params,input=inputFor(snapshot),cats=await categories(tx),sourceIdentity=text(snapshot.sourceIdentity,300)||sourceFor(snapshot);
        const id=text(snapshot.predictionId)||`prediction_${hash([snapshot.taskId||'',sourceIdentity,input,snapshot.promptVersion,snapshot.model])}`;
        if(!/^[A-Za-z0-9_-]{1,180}$/.test(id))throw fail('INVALID_PREDICTION','分类预测标识无效');
        const ref=tx.collection(COLLECTIONS.PREDICTIONS).doc(id),existing=await read(ref);if(existing)return {success:true,prediction:plain(existing),duplicate:true};
        const category=cats.find(c=>c.id===snapshot.categoryId),row={predictionId:id,videoId:text(snapshot.videoId),taskId:text(snapshot.taskId),sourceIdentity,assetIdentity:text(snapshot.assetIdentity,3000)||assetFor(snapshot),
            input,model:text(snapshot.model,100),promptVersion:text(snapshot.promptVersion,100),taxonomyVersion:text(snapshot.taxonomyVersion,100)||taxonomyVersion(cats),
            categoryId:category?.parentId?category.id:'',parentCategoryId:category?.parentId||'',exampleIds:(Array.isArray(snapshot.exampleIds)?snapshot.exampleIds:[]).slice(0,5).map(x=>text(x)),
            rawResult:text(snapshot.rawResult,3000),createdAt:now()};await ref.set(row);return {success:true,prediction:row};
    });}
    async function listFeedback(params,actor){const cats=await categories(),rows=[];for(const row of await scan(COLLECTIONS.FEEDBACK))rows.push(await feedbackView(row,actor,cats));
        const filtered=rows.filter(row=>!params.status||params.status==='all'||(params.status==='evaluation'?row.status==='approved'&&row.usage==='evaluation':row.status===params.status)).sort((a,b)=>b.createdAt-a.createdAt);
        const page=Math.max(1,Number(params.page)||1),pageSize=Math.min(100,Math.max(1,Number(params.pageSize)||20));return {success:true,feedback:filtered.slice((page-1)*pageSize,page*pageSize),total:filtered.length,page,pageSize};}
    async function detail(videoId,actor){const cats=await categories(),rows=await scan(COLLECTIONS.FEEDBACK,db,{videoId}),result=[];
        for(const row of rows.sort((a,b)=>b.createdAt-a.createdAt))result.push(await feedbackView(row,actor,cats));
        const v=await video(videoId);
        return {classificationFeedback:result,latestClassificationFeedback:result[0]||null,predictions:(await scan(COLLECTIONS.PREDICTIONS)).filter(p=>p.videoId===videoId||v&&p.sourceIdentity===sourceFor(v)).sort((a,b)=>b.createdAt-a.createdAt).slice(0,5).map(plain)};}
    async function metrics(actor){const listed=await listFeedback({pageSize:100},actor),cats=await categories(),allRows=[];for(const row of await scan(COLLECTIONS.FEEDBACK))allRows.push(await currentFeedback(row,cats));
        const metrics={feedbackTotal:listed.total,pending:0,approved:0,revoked:0,invalidated:0,evaluation:0,classificationCount:(await scan(COLLECTIONS.PREDICTIONS)).length};
        for(const row of allRows){if(row.status in metrics)metrics[row.status]++;if(row.status==='approved'&&row.usage==='evaluation')metrics.evaluation++;}
        return {success:true,metrics,evaluations:(await scan(COLLECTIONS.EVALUATIONS)).sort((a,b)=>b.createdAt-a.createdAt).slice(0,20).map(e=>({evaluationId:e.evaluationId,status:e.status,createdAt:e.createdAt,report:e.report,error:e.error,progress:e.progress}))};}
    async function createEvaluation(tx,actor,params){
        const cats=await categories(tx),allRows=await scan(COLLECTIONS.FEEDBACK,tx),samples=[],cache=new Map();
        for(const row of allRows.filter(x=>x.status==='approved'&&x.usage==='evaluation').sort((a,b)=>a.feedbackId.localeCompare(b.feedbackId))){if((await currentFeedback(row,cats,tx,cache)).status!=='approved')continue;
            const ctx=await context({...row.input,videoId:row.videoId,sourceIdentity:row.sourceIdentity,assetIdentity:row.assetIdentity},{storage:tx,rows:allRows,cats,cache});
            samples.push({sampleId:row.feedbackId,videoId:row.videoId,input:row.input,sourceIdentity:row.sourceIdentity,assetIdentity:row.assetIdentity,expected:{categoryId:row.categoryId,parentCategoryId:row.parentCategoryId},examples:ctx.examples});if(samples.length===100)break;}
        if(!samples.length)throw fail('EVALUATION_EMPTY','请先批准专用于评测的分类样例');
        const id=`evaluation_${crypto.randomUUID()}`,row={evaluationId:id,status:'queued',samples,categories:cats.map(c=>({id:c.id,name:c.name,parentId:c.parentId||'',description:c.description||''})),taxonomyVersion:taxonomyVersion(cats),results:{},progress:0,createdAt:now(),createdBy:actor.accountId||actor.id};
        await tx.collection(COLLECTIONS.EVALUATIONS).doc(id).set(row);await audit(tx,actor,'classification.evaluate',id,null,{evaluationId:id,sampleCount:samples.length});return row;
    }
    async function evaluationValid(e,tx){const cats=await categories(tx);if(e.taxonomyVersion!==taxonomyVersion(cats))return false;
        for(const sample of e.samples){const row=await read(tx.collection(COLLECTIONS.FEEDBACK).doc(sample.sampleId));if(!row||row.status!=='approved'||row.usage!=='evaluation'||(await currentFeedback(row,cats,tx)).status!=='approved')return false;
            for(const example of sample.examples||[]){const reference=await read(tx.collection(COLLECTIONS.FEEDBACK).doc(example.exampleId));if(!reference||reference.status!=='approved'||reference.usage!=='learning'||(await currentFeedback(reference,cats,tx)).status!=='approved')return false;}}
        return true;}
    async function claimEvaluation(params){for(const candidate of (await scan(COLLECTIONS.EVALUATIONS)).filter(e=>e.status==='queued'||e.status==='processing'&&e.leaseExpiresAt<=now()).sort((a,b)=>a.createdAt-b.createdAt)){
        const claimed=await db.runTransaction(async tx=>{const ref=tx.collection(COLLECTIONS.EVALUATIONS).doc(candidate.evaluationId),e=await read(ref);
            if(!e||!(e.status==='queued'||e.status==='processing'&&e.leaseExpiresAt<=now()))return null;
            if(!await evaluationValid(e,tx)){await ref.set({...plain(e),status:'failed',error:{code:'EVALUATION_STALE',message:'样例或分类已变化，请重新创建评测'},leaseToken:'',leaseExpiresAt:0});return null;}
            const leaseToken=crypto.randomBytes(24).toString('hex'),saved={...plain(e),status:'processing',leaseToken,leaseExpiresAt:now()+300000,workerId:text(params.workerId)};await ref.set(saved);return {success:true,evaluation:saved,leaseToken};});if(claimed)return claimed;}return {success:true,evaluation:null};}
    function report(e){const rate=(samples,kind)=>{const available=samples.map(s=>({s,r:e.results[s.sampleId]?.[kind]||{}}));return {parentAccuracy:available.filter(({s,r})=>r.parentCategoryId===s.expected.parentCategoryId).length/available.length,categoryAccuracy:available.filter(({s,r})=>r.categoryId===s.expected.categoryId).length/available.length,pendingRate:available.filter(({r})=>!r.categoryId||/^pending_/.test(r.categoryId)).length/available.length};};
        return {sampleCount:e.samples.length,baseline:rate(e.samples,'baseline'),enhanced:rate(e.samples,'enhanced'),byParent:[...new Set(e.samples.map(s=>s.expected.parentCategoryId))].map(parentCategoryId=>{const samples=e.samples.filter(s=>s.expected.parentCategoryId===parentCategoryId);return {parentCategoryId,sampleCount:samples.length,baseline:rate(samples,'baseline'),enhanced:rate(samples,'enhanced')};})};}
    async function updateEvaluation(params){return db.runTransaction(async tx=>{const ref=tx.collection(COLLECTIONS.EVALUATIONS).doc(text(params.evaluationId)),e=await read(ref);
        if(!e||e.status!=='processing'||!params.leaseToken||params.leaseToken!==e.leaseToken||e.leaseExpiresAt<=now())throw fail('LEASE_EXPIRED','评测任务已由其他进程接管');
        if(!await evaluationValid(e,tx)){await ref.set({...plain(e),status:'failed',error:{code:'EVALUATION_STALE',message:'样例或分类已变化，请重新创建评测'},leaseToken:'',leaseExpiresAt:0});return {success:false,code:'EVALUATION_STALE',error:'样例或分类已变化，请重新创建评测'};}
        const saved={...plain(e),leaseExpiresAt:now()+300000,results:{...e.results}};
        for(const [id,value]of Object.entries(params.results||{})){if(!e.samples.some(s=>s.sampleId===id))throw fail('INVALID_SAMPLE','评测样例无效');const output={...saved.results[id]};for(const kind of ['baseline','enhanced'])if(value[kind]){const cat=e.categories.find(c=>c.id===value[kind].categoryId);output[kind]={categoryId:cat?.parentId?cat.id:'',parentCategoryId:cat?.parentId||'',model:text(value[kind].model),promptVersion:text(value[kind].promptVersion),exampleIds:kind==='enhanced'?(e.samples.find(s=>s.sampleId===id).examples||[]).map(x=>x.exampleId):[]};}saved.results[id]=output;}
        saved.progress=Math.round(e.samples.filter(s=>saved.results[s.sampleId]?.baseline&&saved.results[s.sampleId]?.enhanced).length*100/e.samples.length);
        if(params.status==='completed'){if(saved.progress!==100)throw fail('EVALUATION_INCOMPLETE','评测尚未全部完成');saved.status='completed';saved.report=report(saved);saved.completedAt=now();}
        if(params.status==='failed'){saved.status='failed';saved.error={code:text(params.error?.code),message:text(params.error?.message,500)};}
        if(saved.status!=='processing'){saved.leaseToken='';saved.leaseExpiresAt=0;}await ref.set(saved);
        await tx.collection('plaza_content_state').doc('worker').set({workerId:e.workerId||'',lastSeenAt:now(),taskId:e.evaluationId,status:saved.status,stage:'classification_evaluation'});
        return {success:true,evaluation:saved};});}
    return {COLLECTIONS,mutation,saveMutation,feedback,invalidate,approve,context,prediction,listFeedback,detail,metrics,createEvaluation,claimEvaluation,updateEvaluation,
        getEvaluation:async params=>{const row=await read(db.collection(COLLECTIONS.EVALUATIONS).doc(text(params.evaluationId)));if(!row)throw fail('EVALUATION_NOT_FOUND','评测任务不存在');const {leaseToken,workerId,...safe}=plain(row);return {success:true,evaluation:safe};}};
}
module.exports={createClassificationLearning,COLLECTIONS,taxonomyVersion,inputFor,sourceFor,fingerprint,similarity};
