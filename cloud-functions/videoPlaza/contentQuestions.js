'use strict';

const crypto=require('crypto');
const {isPublicVideo}=require('./publicSource');
const COLLECTIONS={QUESTIONS:'plaza_questions',VIDEO_QUESTIONS:'plaza_video_questions'};
const VIDEOS='plaza_videos',COACHES='plaza_coaches',AUDIT='plaza_content_changes';
const fail=(code,message)=>Object.assign(new Error(message),{code});
const first=result=>Array.isArray(result?.data)?result.data[0]:result?.data;
const plain=row=>{if(!row)return {};const {_id,...value}=row;return value;};
const text=(value,max=4000)=>typeof value==='string'?value.trim().replace(/\s+/g,' ').slice(0,max):'';
const hash=value=>crypto.createHash('sha256').update(String(value)).digest('hex');
const timestamp=value=>value==null?0:new Date(value).getTime()||0;
const has=(value,key)=>Object.prototype.hasOwnProperty.call(value||{},key);

/** Existing question and relation collections remain the only source of truth. */
function createContentQuestions(db,{now=Date.now,audit,authorizedTransaction,videoView,mutation,saveMutation}={}) {
    let initialization;
    async function ensureCollections() {
        if(!initialization)initialization=(async()=>{
            if(db.createCollection)for(const name of [...Object.values(COLLECTIONS),AUDIT])try{await db.createCollection(name);}catch(error){if(!/exist/i.test(`${error.code||''} ${error.message||''}`))throw error;}
        })().catch(error=>{initialization=null;throw error;});
        return initialization;
    }
    async function optional(ref){try{return first(await ref.get());}catch(error){if(['DATABASE_DOCUMENT_NOT_EXIST','DOCUMENT_NOT_FOUND'].includes(error.code))return null;throw error;}}
    const missing=error=>/DATABASE_COLLECTION_NOT_EXIST|ResourceNotFound|collection.*not exist/i.test(`${error?.code||''} ${error?.message||''}`);
    async function scan(table,filter={},storage=db) {
        const rows=[];let cursor='';
        for(;;) {
            let result;try{result=await storage.collection(table).where({...filter,...(cursor?{_id:db.command.gt(cursor)}:{})}).orderBy('_id','asc').limit(100).get();}
            catch(error){if(missing(error))return [];throw error;}
            if(!Array.isArray(result.data))throw fail('READ_FAILED','问题资料读取失败，请重试');
            rows.push(...result.data);if(result.data.length<100)return rows;
            const next=result.data.at(-1)._id;if(!next||next===cursor)throw fail('READ_FAILED','问题资料分页失败，请重试');cursor=next;
        }
    }
    async function registry(storage=db) {
        const rows=await scan(COLLECTIONS.QUESTIONS,{},storage),map=new Map(),duplicates=new Set();
        for(const row of rows)if(row.questionId){if(map.has(row.questionId))duplicates.add(row.questionId);else map.set(row.questionId,row);}
        return {rows,map,duplicates};
    }
    async function relationMap(videos,storage=db,{all=false}={}) {
        const missingIds=[...new Set(videos.filter(v=>!has(v,'questions')).map(v=>v.videoId).filter(Boolean))],links=[];
        if(missingIds.length) {
            if(all)links.push(...await scan(COLLECTIONS.VIDEO_QUESTIONS,{},storage));
            else for(let offset=0;offset<missingIds.length;offset+=20)links.push(...await scan(COLLECTIONS.VIDEO_QUESTIONS,{videoId:db.command.in(missingIds.slice(offset,offset+20))},storage));
        }
        const map=new Map();for(const link of links){const refs=map.get(link.videoId)||[];refs.push(link);map.set(link.videoId,refs);}return map;
    }
    function refs(video,links=new Map()) {
        const input=has(video,'questions')?(Array.isArray(video.questions)?video.questions:[]):links.get(video.videoId)||[];
        const result=[],seen=new Set();
        for(const item of input){const id=text(typeof item==='string'?item:item?.questionId,40);if(!id||seen.has(id))continue;seen.add(id);result.push({questionId:id,title:text(item?.title,40)});}
        return result;
    }
    function canonical(video,reg,links,{publicOnly=false}={}) {
        return refs(video,links).flatMap(ref=>{
            const row=reg.map.get(ref.questionId),ambiguous=reg.duplicates.has(ref.questionId);
            if(publicOnly&&(!row||ambiguous||row.enabled===false))return [];
            return [{questionId:ref.questionId,title:row?.title||ref.title||'已失效的问题',...(!publicOnly?{enabled:!!row&&!ambiguous&&row.enabled!==false,...(!row||ambiguous?{unavailable:true}:{})}:{})}];
        });
    }
    async function snapshot(storage=db) {
        const [reg,videos]=await Promise.all([registry(storage),scan(VIDEOS,{},storage)]);
        return {reg,videos,links:await relationMap(videos,storage,{all:true})};
    }
    function viewQuestion(row,state) {
        const linked=state?state.videos.filter(v=>refs(v,state.links).some(r=>r.questionId===row.questionId)):[];
        return {questionId:row.questionId,title:row.title||'',summary:row.summary||'',enabled:row.enabled!==false,
            revision:Number(row.revision)||0,updatedAt:row.updatedAt||null,createdAt:row.createdAt||null,
            linkedVideoCount:new Set(linked.map(v=>v.videoId)).size,
            publicVideoCount:row.enabled===false||state?.reg.duplicates.has(row.questionId)?0:new Set(linked.filter(isPublicVideo).map(v=>v.videoId)).size,
            ...(state?.reg.duplicates.has(row.questionId)?{duplicateId:true}:{} )};
    }
    function basicQuestion(row){return {questionId:row.questionId,title:row.title||'',summary:row.summary||'',enabled:row.enabled!==false};}
    function page(rows,params,key) {
        const pageSize=Math.max(1,Math.min(100,Math.floor(Number(params.pageSize)||20))),page=Math.max(1,Math.floor(Number(params.page)||1));
        return {success:true,[key]:rows.slice((page-1)*pageSize,page*pageSize),total:rows.length,page,pageSize};
    }
    async function findQuestion(id,storage=db) {
        if(!id)return null;
        const rows=await scan(COLLECTIONS.QUESTIONS,{questionId:id},storage);
        if(rows.length>1)throw fail('QUESTION_DUPLICATE_ID','该问题有重复档案，请联系负责人整理');
        return rows[0]||null;
    }
    async function findVideo(id,storage=db) {
        const rows=await scan(VIDEOS,{videoId:id},storage);
        if(rows.length>1)throw fail('VIDEO_ID_CONFLICT','视频编号重复，请联系负责人');
        return rows[0]||null;
    }
    function revision(current,params,{legacy=false}={}) {
        if(!legacy&&params.expectedRevision===undefined)throw fail('EDIT_CONFLICT','请重新读取当前版本后保存');
        if(params.expectedRevision!==undefined&&(!Number.isSafeInteger(Number(params.expectedRevision))||Number(params.expectedRevision)!==(Number(current.revision)||0)))throw fail('EDIT_CONFLICT','其他人已更新这条资料，请重新读取后保存');
        if(params.expectedUpdatedAt!==undefined&&timestamp(params.expectedUpdatedAt)!==timestamp(current.updatedAt))throw fail('EDIT_CONFLICT','资料已更新，请重新读取后保存');
    }
    function auditSafe(value) {
        if(Array.isArray(value))return value.map(auditSafe);if(value instanceof Date)return value;
        if(!value||typeof value!=='object')return value;
        return Object.fromEntries(Object.entries(value).filter(([key])=>!/password|secret|token|admin.?key|credential/i.test(key)).map(([key,v])=>[key,auditSafe(v)]));
    }
    async function record(tx,actor,action,targetId,before,after) {
        if(audit)return audit(tx,actor,action,targetId,before,after);
        const id=crypto.randomUUID();await tx.collection(AUDIT).doc(id).set({id,action,targetId,actor:{id:actor.accountId||actor.id,displayName:actor.displayName||'负责人',role:actor.role},before:before?auditSafe(plain(before)):null,after:after?auditSafe(plain(after)):null,createdAt:now()});
    }
    async function write(actor,capability,callback,legacy=false) {
        if(legacy){if(actor?.role!=='owner'||!actor.id)throw fail('STAFF_FORBIDDEN','负责人身份无效');await ensureCollections();return db.runTransaction(tx=>callback(tx,actor));}
        if(typeof authorizedTransaction!=='function')throw fail('STAFF_FORBIDDEN','请通过内容工作台登录后操作');
        return authorizedTransaction(actor,capability,callback);
    }
    async function beginMutation(tx,actor,kind,params,payload,legacy) {
        return !legacy&&mutation?mutation(tx,actor,kind,params.clientMutationId,payload):null;
    }
    async function completeMutation(value,response){if(value&&saveMutation)await saveMutation(value,response);return response;}
    async function listQuestions(params={}) {
        const state=await snapshot(),query=text(params.query,200).toLowerCase();
        const enabled=params.enabledOnly===true?true:params.enabled;
        const rows=[...state.reg.map.values()].filter(q=>(enabled!==true||q.enabled!==false)&&(enabled!==false||q.enabled===false)&&
            (!query||[q.title,q.summary].filter(Boolean).join(' ').toLowerCase().includes(query)))
            .sort((a,b)=>String(a.title||'').localeCompare(String(b.title||''),'zh')||a.questionId.localeCompare(b.questionId));
        return page(rows.map(q=>viewQuestion(q,state)),params,'questions');
    }
    async function saveQuestion(params,actor,{legacy=false}={}) {
        const input=params.question&&typeof params.question==='object'?params.question:params;
        const requestedId=text(params.questionId||input.questionId,40);
        if(requestedId&&!/^[A-Za-z0-9_-]{1,40}$/.test(requestedId))throw fail('INVALID_QUESTION_ID','问题编号无效');
        const patch={};
        if(has(input,'title')){const value=text(input.title);if(!value||value.length>40)throw fail('QUESTION_TITLE_REQUIRED','请填写不超过40字的问题标题');patch.title=value;}
        if(has(input,'summary')){const value=text(input.summary);if(value.length>200)throw fail('QUESTION_SUMMARY_TOO_LONG','问题说明最多200字');patch.summary=value;}
        if(has(input,'enabled')){if(typeof input.enabled!=='boolean'&&!(legacy&&['true','false'].includes(input.enabled)))throw fail('INVALID_QUESTION_STATUS','请选择启用或停用');patch.enabled=input.enabled===true||input.enabled==='true';}
        const result=await write(actor,'question.manage',async(tx,currentActor)=>{
            const m=await beginMutation(tx,currentActor,'question.save',params,{questionId:requestedId,question:patch},legacy);if(m?.response)return m.response;
            const current=await findQuestion(requestedId,tx);
            if(!current&&(params.expectedRevision!==undefined||params.expectedUpdatedAt!==undefined))throw fail('EDIT_CONFLICT','问题已移除，请重新读取问题库');
            if(current)revision(current,params,{legacy});else if(!patch.title)throw fail('QUESTION_TITLE_REQUIRED','请填写问题标题');
            const questionId=current?.questionId||requestedId||`q_${crypto.randomBytes(6).toString('hex')}`,ref=tx.collection(COLLECTIONS.QUESTIONS).doc(current?._id||questionId);
            if(!current&&await optional(ref))throw fail('QUESTION_ID_CONFLICT','问题编号已被占用，请重新创建');
            const saved={...plain(current),...(current?{}:{questionId,title:patch.title,summary:'',enabled:true,createdAt:now(),createdBy:currentActor.accountId||currentActor.id}),...patch,
                questionId,revision:(Number(current?.revision)||0)+1,updatedAt:now(),updatedBy:currentActor.accountId||currentActor.id};
            await ref.set(saved);await record(tx,currentActor,'question.save',questionId,current,saved);
            return completeMutation(m,{success:true,question:viewQuestion(saved)});
        },legacy);
        try{const state=await snapshot();return {...result,question:viewQuestion(state.reg.map.get(result.question.questionId)||result.question,state)};}
        catch(_){return {...result,question:{...result.question,linkedVideoCount:null,publicVideoCount:null},questionCountsUnavailable:true};}
    }
    async function prepareVideoIn(storage,video,{previousVideo=video,questionIds}={}) {
        const [reg,links]=await Promise.all([registry(storage),relationMap([previousVideo],storage)]);
        const previous=refs(previousVideo,links),previousIds=new Set(previous.map(r=>r.questionId));let selected=previous;
        if(questionIds!==undefined) {
            if(!Array.isArray(questionIds)||questionIds.length>12)throw fail('QUESTION_LIMIT','每个视频最多关联12个问题');
            const ids=[...new Set(questionIds.map(value=>{if(typeof value!=='string'||!value.trim()||value.trim().length>40)throw fail('INVALID_QUESTION_ID','请选择有效的问题');return value.trim();}))];
            selected=ids.map(id=>{
                const q=reg.map.get(id);if(!q||reg.duplicates.has(id))throw fail('QUESTION_NOT_FOUND','所选问题不存在或有重复，请重新读取问题库');
                if(q.enabled===false&&!previousIds.has(id))throw fail('QUESTION_DISABLED','已停用问题不能新增关联，可以保留原关联或取消');
                return {questionId:id,title:q.title||''};
            });
        }
        const saved={...plain(video)};
        // Materialize a legacy edge-only association on the first real video edit.
        if(has(video,'questions')||previous.length||questionIds!==undefined)saved.questions=selected.map(r=>({questionId:r.questionId,title:reg.map.get(r.questionId)?.title||r.title||''}));
        const coaches=video.coachId?await scan(COACHES,{id:video.coachId},storage):[];
        const questionTitles=selected.filter(r=>reg.map.has(r.questionId)&&!reg.duplicates.has(r.questionId)&&reg.map.get(r.questionId).enabled!==false).map(r=>reg.map.get(r.questionId).title);
        saved.searchText=[video.title,video.description,...(video.tags||[]),...questionTitles,coaches[0]?.name||video.coachName].filter(Boolean).join(' ').toLowerCase();
        return saved;
    }
    async function syncVideoIn(tx,video) {
        const old=await scan(COLLECTIONS.VIDEO_QUESTIONS,{videoId:video.videoId},tx);if(old.length>60)throw fail('QUESTION_RELATIONS_REPAIR_REQUIRED','这条视频的旧问题关联有重复，请联系负责人整理');
        const links=new Map([[video.videoId,old]]),reg=await registry(tx),selected=canonical(video,reg,links).filter(r=>!r.unavailable),byQuestion=new Map(old.map(row=>[row.questionId,row]));
        const desired=new Set(selected.map(q=>`qv_${hash(`${video.videoId}:${q.questionId}`).slice(0,48)}`));
        for(const row of old)if(!desired.has(row._id))await tx.collection(COLLECTIONS.VIDEO_QUESTIONS).doc(row._id).remove();
        for(const question of selected) {
            const id=`qv_${hash(`${video.videoId}:${question.questionId}`).slice(0,48)}`;
            await tx.collection(COLLECTIONS.VIDEO_QUESTIONS).doc(id).set({...plain(byQuestion.get(question.questionId)),videoId:video.videoId,questionId:question.questionId,title:question.title,
                coachId:video.coachId||'',publiclyVisible:isPublicVideo(video),videoRevision:Number(video.revision)||0,updatedAt:now()});
        }
    }
    async function setVideoQuestions(params,actor,{legacy=false,patch=false}={}) {
        const id=text(params.videoId,80);if(!id)throw fail('VIDEO_REQUIRED','请先选择视频');
        return write(actor,'content.edit',async(tx,currentActor)=>{
            const payload={videoId:id,...(patch?{addQuestionIds:params.addQuestionIds,removeQuestionIds:params.removeQuestionIds}:{questionIds:params.questionIds})};
            const m=await beginMutation(tx,currentActor,'video.questions',params,payload,legacy);
            // A stored manager response may be replayed after the account becomes
            // an editor. Always apply today's field visibility, as SaveVideo does.
            if(m?.response)return m.response.video&&videoView?{...m.response,video:videoView(m.response.video,currentActor)}:m.response;
            const current=await findVideo(id,tx);if(!current)throw fail('VIDEO_NOT_FOUND','请先获取视频素材后关联问题');revision(current,params,{legacy});
            let ids=params.questionIds;
            if(patch) {
                if(!Array.isArray(params.addQuestionIds||[])||!Array.isArray(params.removeQuestionIds||[]))throw fail('INVALID_QUESTION_ID','请选择有效的问题');
                const links=await relationMap([current],tx),remove=new Set(params.removeQuestionIds||[]);
                ids=[...new Set([...refs(current,links).map(r=>r.questionId),...(params.addQuestionIds||[])])].filter(q=>!remove.has(q));
            }
            if(!Array.isArray(ids))throw fail('INVALID_QUESTION_ID','请提交完整的问题选择');
            let saved=await prepareVideoIn(tx,current,{previousVideo:current,questionIds:ids});
            saved={...saved,revision:(Number(current.revision)||0)+1,updatedAt:now(),updatedBy:currentActor.accountId||currentActor.id};
            await tx.collection(VIDEOS).doc(current._id).set(saved);await syncVideoIn(tx,saved);await record(tx,currentActor,'video.questions',id,current,saved);
            return completeMutation(m,{success:true,video:videoView?videoView(saved,currentActor):saved});
        },legacy);
    }
    async function getQuestionVideos(params={},actor={}) {
        const state=await snapshot(),q=state.reg.map.get(params.questionId);if(!q)throw fail('QUESTION_NOT_FOUND','问题不存在');
        const query=text(params.query,200).toLowerCase(),mode=params.linked||'linked';
        const rows=state.videos.map(v=>({video:v,linked:refs(v,state.links).some(r=>r.questionId===q.questionId)})).filter(({video:v,linked})=>
            (mode==='all'||(mode==='unlinked'?!linked:linked))&&(!params.coachId||v.coachId===params.coachId)&&
            (!params.status||params.status==='all'||(videoView?videoView(v,actor).workflowStatus:v.workflowStatus)===params.status)&&
            (!query||[v.title,v.description,...(v.tags||[])].filter(Boolean).join(' ').toLowerCase().includes(query)));
        const response=page(rows.map(({video,linked})=>({...hydrateVideo(videoView?videoView(video,actor):video,state.reg,state.links),questionLinked:linked,questionVisibleInApp:linked&&q.enabled!==false&&!state.reg.duplicates.has(q.questionId)&&isPublicVideo(video)})),params,'videos');
        return {...response,question:viewQuestion(q,state)};
    }
    function hydrateVideo(video,reg,links) {const questions=canonical(video,reg,links);return {...video,questions,questionIds:questions.map(q=>q.questionId)};}
    async function hydrateWorkbenchResponse(response) {
        const videos=[...(response?.video?[response.video]:[]),...(Array.isArray(response?.videos)?response.videos:[])];if(!videos.length)return response;
        const [reg,links]=await Promise.all([registry(),relationMap(videos)]),result={...response};
        if(response.video)result.video=hydrateVideo(response.video,reg,links);if(Array.isArray(response.videos))result.videos=response.videos.map(v=>hydrateVideo(v,reg,links));return result;
    }
    async function projectPublicVideos(videos) {
        const [reg,links]=await Promise.all([registry(),relationMap(videos)]);
        return videos.map(video=>publicVideo(video,reg,links));
    }
    function publicVideo(video,reg,links){const result={...video,questions:canonical(video,reg,links,{publicOnly:true})};delete result.questionIds;delete result.searchText;return result;}
    function uniqueVideos(videos){const seen=new Set();return videos.filter(video=>{if(seen.has(video.videoId))return false;seen.add(video.videoId);return true;});}
    async function publicListQuestions({includeDisabled=false}={}) {
        const reg=await registry();return {success:true,questions:[...reg.map.values()].filter(q=>!reg.duplicates.has(q.questionId)&&(includeDisabled||q.enabled!==false))
            .sort((a,b)=>String(a.title||'').localeCompare(String(b.title||''),'zh')).map(basicQuestion)};
    }
    async function publicGetQuestion({questionId,coachId}={}) {
        const state=await snapshot(),q=state.reg.map.get(questionId);if(!q||q.enabled===false||state.reg.duplicates.has(questionId))throw fail('QUESTION_NOT_FOUND','问题不存在或已停用');
        const videos=state.videos.filter(v=>isPublicVideo(v)&&(!coachId||v.coachId===coachId)&&refs(v,state.links).some(r=>r.questionId===questionId));
        const coaches=coachId?await scan(COACHES,{id:coachId}):[];
        return {success:true,question:basicQuestion(q),authorScope:coachId?'author':'all',coachName:coaches[0]?.name||'',videos:uniqueVideos(videos).map(v=>publicVideo(v,state.reg,state.links))};
    }
    async function publicCoachQuestions({coachId}={}) {
        if(!coachId)return {success:true,questions:[]};
        const [reg,videos]=await Promise.all([registry(),scan(VIDEOS,{coachId})]),links=await relationMap(videos),counts=new Map();
        for(const video of videos.filter(isPublicVideo))for(const q of canonical(video,reg,links,{publicOnly:true})){const ids=counts.get(q.questionId)||new Set();ids.add(video.videoId);counts.set(q.questionId,ids);}
        return {success:true,questions:[...counts].map(([id,ids])=>({questionId:id,title:reg.map.get(id).title||'',videoCount:ids.size})).sort((a,b)=>b.videoCount-a.videoCount||a.title.localeCompare(b.title,'zh'))};
    }
    async function publicSearchVideos({keyword,categoryId,parentCategoryId,coachId}={}) {
        const state=await snapshot(),coaches=await scan(COACHES),coachNames=new Map(coaches.map(c=>[c.id,c.name])),query=text(keyword,200).toLowerCase();
        const videos=uniqueVideos(state.videos.filter(v=>isPublicVideo(v)&&(!coachId||v.coachId===coachId)&&
            (parentCategoryId?v.parentCategoryId===parentCategoryId:!categoryId||v.categoryId===categoryId))).map(v=>publicVideo(v,state.reg,state.links));
        return {success:true,videos:videos.filter(v=>!query||[v.title,v.description,...(v.tags||[]),...v.questions.map(q=>q.title),coachNames.get(v.coachId)].filter(Boolean).join(' ').toLowerCase().includes(query))};
    }
    return {ensureCollections,listQuestions,saveQuestion,getQuestionVideos,prepareVideoIn,syncVideoIn,hydrateWorkbenchResponse,projectPublicVideos,publicListQuestions,publicGetQuestion,publicCoachQuestions,publicSearchVideos,
        setVideoQuestions:(params,actor)=>setVideoQuestions(params,actor),patchVideoQuestions:(params,actor)=>setVideoQuestions(params,actor,{patch:true}),
        legacySaveQuestion:(params,{actor}={})=>saveQuestion(params,actor,{legacy:true}),legacySetVideoQuestions:(params,{actor}={})=>setVideoQuestions(params,actor,{legacy:true})};
}

module.exports={createContentQuestions,COLLECTIONS};
