'use strict';

const {createHash} = require('crypto');
const {readAvatar} = require('./youtubeAvatar');
const YOUTUBE_COLLECTIONS = {CONFIG:'plaza_youtube_channels', TASKS:'plaza_youtube_tasks'};
const YOUTUBE_ACTIONS = {
    GetYouTubeChannelConfig:'ingestion.manage', SaveYouTubeChannelConfig:'ingestion.manage',
    SelectYouTubeVideo:'ingestion.manage', GetYouTubeCollectorManifest:'youtube.import',
    ConfirmYouTubeDiscovery:'youtube.import', ListYouTubeAvatarJobs:'youtube.import', FillYouTubeAvatar:'youtube.import',
};
// Deployment mappings for verified handles. Canonical channel IDs do not need an alias.
const channels = new Map();
if (process.env.PLAZA_YOUTUBE_CHANNEL_ALIASES_JSON) {
    try {
        for (const [id,handle] of Object.entries(JSON.parse(process.env.PLAZA_YOUTUBE_CHANNEL_ALIASES_JSON))) {
            if (/^UC[\w-]{22}$/.test(id) && typeof handle==='string' && /^@[\p{L}\p{M}\p{N}_.·-]+$/u.test(handle))
                channels.set(id, handle);
        }
    } catch { console.error('未载入 YouTube 账号映射，请使用固定频道链接'); }
}
const kinds = ['videos','shorts'];
const off = () => ({videos:false,shorts:false});
const historyFields = ['privateHistoryGrant','appHistoryGrant'];
const emptyHistoryGrant = () => ({...off(),includeFuture:false,evidence:''});
const validTimestamp = t => Number.isSafeInteger(t) && t>0 && t<=8640000000000000;
const fail = (code,message) => Object.assign(new Error(message),{code});
const first = result => Array.isArray(result?.data) ? result.data[0] : result?.data;
const clean = row => { if (!row) return null; const {_id,...value}=row; return value; };
const key = (org,id) => createHash('sha256').update(JSON.stringify([org,id])).digest('hex').slice(0,32);
async function get(ref) {
    try {return clean(first(await ref.get()));}
    catch (e) {if (['DATABASE_DOCUMENT_NOT_EXIST','DOCUMENT_NOT_FOUND'].includes(e.code)) return null; throw e;}
}
function linkedChannel(coach) {
    const found = new Set();
    for (const link of coach?.externalLinks || []) {
        if (link?.platform !== 'youtube' || !link.url) continue;
        let url;
        try {url=new URL(link.url);} catch {return null;}
        if (url.protocol!=='https:' || url.port || url.username || url.password ||
            !['youtube.com','www.youtube.com','m.youtube.com'].includes(url.hostname)) return null;
        const path=url.pathname.replace(/\/$/,'').replace(/\/(?:videos|shorts|featured|streams|playlists)$/,'');
        const canonical=path.match(/^\/channel\/(UC[\w-]{22})$/)?.[1];
        const id=canonical||[...channels].find(([,handle])=>path.toLowerCase()==='/'+handle.toLowerCase())?.[0];
        if (!id) return null;
        found.add(id);
    }
    return found.size===1?[...found][0]:null;
}
function scopeFlags(value) {
    if (!value || kinds.some(k=>typeof value[k]!=='boolean')) throw fail('YOUTUBE_INPUT_INVALID','请分别指定普通视频和 Shorts');
    return {videos:value.videos,shorts:value.shorts};
}
function requireIdentity(id,kind) {
    if (typeof id!=='string' || !/^[\w-]{11}$/.test(id) || !kinds.includes(kind))
        throw fail('YOUTUBE_SOURCE_INVALID','来源作品编号或栏目无效');
}
function createYouTubeChannels(db,{orgId,now=Date.now,authorizedTransaction,uploadAvatar,catalogDemand,existingSource}) {
    const configRef=(tx,id)=>tx.collection(YOUTUBE_COLLECTIONS.CONFIG).doc(key(orgId,id));
    const taskRef=(tx,id)=>tx.collection(YOUTUBE_COLLECTIONS.TASKS).doc(key(orgId,id));
    function requireOrg(params) {
        if (!orgId) throw fail('YOUTUBE_DISABLED','部署未启用隔离的 YouTube 导入');
        if (params.orgId!==undefined && params.orgId!==orgId) throw fail('YOUTUBE_SCOPE_MISMATCH','组织不匹配');
    }
    async function coachBinding(tx,coachId) {
        if (typeof coachId!=='string' || !coachId.trim() || coachId.length>160) throw fail('YOUTUBE_COACH_INVALID','请选择有效的教练');
        const {data}=await tx.collection('plaza_coaches').where({id:coachId}).limit(2).get();
        if (!Array.isArray(data)||data.length!==1||data[0].deleted||(data[0].orgId && data[0].orgId!==orgId))
            throw fail('YOUTUBE_COACH_INVALID','无法在本组织确认此教练');
        const channelId=linkedChannel(data[0]);
        if (!channelId) throw fail('YOUTUBE_CHANNEL_UNSUPPORTED','请为教练登记已核对的合作频道主页');
        const current=await get(configRef(tx,channelId));
        if (current && (current.orgId!==orgId||current.coachId!==coachId||current.channelId!==channelId))
            throw fail('YOUTUBE_BINDING_CONFLICT','这个频道已关联到另一位教练');
        return {exists:!!current,config:current||{orgId,coachId,channelId,channelUrl:'https://www.youtube.com/'+(channels.get(channelId)||'channel/'+channelId),
            revision:0,scopes:off(),authorizedNew:off(),categoryId:'',grantEpoch:{videos:0,shorts:0},scopeEpoch:{videos:0,shorts:0}}};
    }
    async function currentConfig(tx,channelId) {
        if (!/^UC[\w-]{22}$/.test(channelId||'')) throw fail('YOUTUBE_CHANNEL_UNSUPPORTED','频道编号无效');
        const saved=await get(configRef(tx,channelId));
        if (!saved || saved.channelId!==channelId || saved.orgId!==orgId) throw fail('YOUTUBE_BINDING_REQUIRED','请先绑定教练');
        const binding=await coachBinding(tx,saved.coachId);
        if (!binding.exists || binding.config.channelId!==channelId) throw fail('YOUTUBE_BINDING_CONFLICT','教练的频道主页已变更');
        return binding.config;
    }
    function presentConfig(config,worker=false) {
        const {grantEpoch,historyEpoch,historyGrantedAt,historyUpdatedBy,...publicFields}=config;
        for(const field of historyFields){
            const grant=config[field]||emptyHistoryGrant();
            const scope={videos:grant.videos,shorts:grant.shorts,includeFuture:grant.includeFuture===true};
            publicFields[field]=worker?scope:{...scope,evidence:grant.evidence};
        }
        return publicFields;
    }
    function coversPublication(config,field,kind,sourcePublishedBy) {
        const grant=config[field];
        if(!grant?.[kind]||!grant.evidence?.trim()||!Number.isSafeInteger(config.historyEpoch?.[field]?.[kind]))return false;
        if(grant.includeFuture===true)return true;
        const cutoff=config.historyGrantedAt?.[field]?.[kind];
        return validTimestamp(sourcePublishedBy) && validTimestamp(cutoff) && sourcePublishedBy<=cutoff;
    }
    function currentHistoryGrant(task,config) {
        const field=task.historyGrantField;
        if(task.selection!=='catalog'||task.catalogOrder!=='channel_sequence'||
            !historyFields.includes(field)||!config.scopes[task.kind]||!coversPublication(config,field,task.kind,task.sourcePublishedBy)||
            !Number.isSafeInteger(task.historyGrantEpoch)||
            task.historyGrantEpoch!==config.historyEpoch?.[field]?.[task.kind])return null;
        return {field,evidence:config[field].evidence};
    }
    function taskView(task,config) {
        if (!config || task.orgId!==orgId || task.channelId!==config.channelId || task.coachId!==config.coachId)
            throw fail('YOUTUBE_BINDING_CONFLICT','作品归属与频道配置不一致');
        const {grantEpoch,historyGrantEpoch,historyGrantField,historyGrantProof,...view}=task;
        if(task.selection==='catalog' && task.state==='authorized' && !currentHistoryGrant(task,config))view.state='awaiting_rights';
        if (task.selection==='new' && task.state==='authorized' &&
            (!config.authorizedNew[task.kind] || grantEpoch!==config.grantEpoch[task.kind])) view.state='awaiting_rights';
        return {...view,categoryId:task.state==='draft_created'?task.categoryId:config.categoryId};
    }
    function checkTask(task,c,id,kind) {
        if (task && (task.orgId!==orgId || task.channelId!==c.channelId || task.coachId!==c.coachId ||
            task.sourceVideoId!==id || task.kind!==kind)) throw fail('YOUTUBE_SOURCE_CONFLICT','该作品编号已关联其他频道或栏目');
    }
    async function usableCategory(tx,id) {
        if (typeof id!=='string'||!id||id.length>160||id.startsWith('pending_')) return null;
        const entry=first(await tx.collection('plaza_categories').where({id}).limit(1).get());
        if (typeof entry?.parentId!=='string' || !entry.parentId || entry.deleted ||
            entry.parentId.startsWith('pending_') || (entry.orgId && entry.orgId!==orgId)) return null;
        const parent=first(await tx.collection('plaza_categories').where({id:entry.parentId}).limit(1).get());
        return parent && !parent.parentId && !parent.deleted && (!parent.orgId || parent.orgId===orgId) ? entry : null;
    }
    async function save(tx,params,actor) {
        const {config:c,exists}=await coachBinding(tx,params.coachId);
        const scopes=scopeFlags(params.scopes), authorizedNew=scopeFlags(params.authorizedNew);
        if (kinds.some(k=>authorizedNew[k]&&!scopes[k])) throw fail('YOUTUBE_INPUT_INVALID','仅能授权已跟踪栏目的新增作品');
        const categoryId=params.categoryId===undefined?c.categoryId:params.categoryId;
        if(categoryId!=='' && !await usableCategory(tx,categoryId))throw fail('CATEGORY_REQUIRED','请选择有效的二级分类');
        const grants={},historyEpoch={...c.historyEpoch},historyGrantedAt={...c.historyGrantedAt},historyUpdatedBy={...c.historyUpdatedBy};
        let historyChanged=false;
        for (const field of historyFields) {
            const prior=c[field]||emptyHistoryGrant();
            const input=params[field];
            if(input?.includeFuture!==undefined && typeof input.includeFuture!=='boolean')throw fail('YOUTUBE_INPUT_INVALID','是否包含未来作品须为明确选择');
            const next=input===undefined?{...prior}:{...scopeFlags(input),evidence:input.evidence};
            next.includeFuture=(input===undefined?prior.includeFuture:input.includeFuture)===true;
            if(!kinds.some(k=>next[k])){next.evidence='';next.includeFuture=false;}
            if(typeof next.evidence!=='string'||next.evidence.length>1000||
                (kinds.some(k=>next[k])&&!next.evidence.trim()))throw fail('YOUTUBE_RIGHTS_EVIDENCE_REQUIRED','请记录已获许可的栏目、用途和依据');
            grants[field]={...next,evidence:next.evidence.trim()};
            const termsChanged=grants[field].evidence!==prior.evidence || next.includeFuture!==(prior.includeFuture===true);
            const change=kinds.some(k=>prior[k]!==next[k])||termsChanged;
            if(change && field==='appHistoryGrant' && actor.role!=='owner')throw fail('STAFF_FORBIDDEN','只有负责人可设置 App 公开播放与自动发布许可');
            if(kinds.some(k=>next[k]&&!prior[k]&&!scopes[k]))throw fail('YOUTUBE_SCOPE_DISABLED','请先启用获许可的栏目');
            const epoch={videos:0,shorts:0,...historyEpoch[field]};
            const cutoffs={...historyGrantedAt[field]};
            for(const kind of kinds){
                if(prior[kind]!==next[kind] || ((prior[kind]||next[kind])&&(scopes[kind]!==c.scopes[kind] || termsChanged)))epoch[kind]++;
                if(!next[kind])delete cutoffs[kind];
                else if(!prior[kind] || grants[field].evidence!==prior.evidence)cutoffs[kind]=now();
            }
            historyGrantedAt[field]=cutoffs;
            historyEpoch[field]=epoch;
            if(change){historyChanged=true;historyUpdatedBy[field]={accountId:actor.accountId||actor.id,at:now()};}
        }
        const changed=historyChanged || kinds.some(k=>scopes[k]!==c.scopes[k]||authorizedNew[k]!==c.authorizedNew[k]) || categoryId!==c.categoryId;
        if (!Number.isInteger(params.expectedRevision)||params.expectedRevision<0||params.expectedRevision>c.revision||
            (params.expectedRevision!==c.revision && changed)) throw fail('EDIT_CONFLICT','配置已变更，请刷新后再保存');
        if (exists && !changed) return {success:true,config:presentConfig(c)};
        const grantEpoch={...c.grantEpoch};
        for (const kind of kinds) if (c.authorizedNew[kind]!==authorizedNew[kind]) grantEpoch[kind]++;
        const scopeEpoch={...(c.scopeEpoch||{videos:c.revision,shorts:c.revision})};
        for (const kind of kinds) if (c.scopes[kind]!==scopes[kind] || c.authorizedNew[kind]!==authorizedNew[kind]) scopeEpoch[kind]++;
        const config={...c,scopes,authorizedNew,categoryId,grantEpoch,scopeEpoch,...grants,historyEpoch,historyGrantedAt,historyUpdatedBy,
            revision:c.revision+1,updatedBy:actor.accountId,updatedAt:now()};
        await configRef(tx,c.channelId).set(config);
        return {success:true,config:presentConfig(config)};
    }
    async function register(tx,params,actor,manual) {
        const {kind,sourceVideoId:id}=params;
        requireIdentity(id,kind);
        const binding=manual?await coachBinding(tx,params.coachId):{config:await currentConfig(tx,params.channelId),exists:true};
        const c=binding.config, ref=taskRef(tx,id), old=await get(ref);
        checkTask(old,c,id,kind);
        if (!manual && (params.configRevision!==c.revision || !Number.isInteger(params.configRevision)))
            throw fail('EDIT_CONFLICT','频道配置已变更，请重新同步');
        if (!manual && (!params.title || typeof params.title!=='string'||!params.title.trim()||params.title.length>500))
            throw fail('YOUTUBE_INPUT_INVALID','请提交已核验的公开作品标题');
        if(!manual && params.selection==='catalog'){
            if(params.supportsCatalogSampling!==true || !catalogDemand || !existingSource ||
                typeof params.runId!=='string' || !/^(?:manual_[0-9a-f]{32}|\d{4}-\d\d-\d\d)$/.test(params.runId))
                throw fail('YOUTUBE_INPUT_INVALID','公开候选必须关联一个有效的执行批次');
            if(!c.scopes[kind])throw fail('YOUTUBE_SCOPE_DISABLED','该栏目未启用');
            if(old)return {success:true,orgId,catalogResult:'duplicate',duplicate:true,task:taskView(old,c)};
            if(params.supportsChannelSequence!==true || params.catalogOrder!=='channel_sequence')
                throw fail('YOUTUBE_COLLECTOR_UPDATE_REQUIRED','请更新支持按频道顺序采集的 Windows 采集机');
            if(await existingSource(tx,id))return {success:true,orgId,catalogResult:'existing_source'};
            const timestamp=now();
            const task={orgId,coachId:c.coachId,channelId:c.channelId,sourceVideoId:id,kind,title:params.title.trim(),
                selection:'catalog',state:'awaiting_rights',catalogRunId:params.runId,verifiedAt:timestamp,verifiedBy:actor.accountId,
                createdAt:timestamp,updatedAt:timestamp,resultVideoId:''};
            task.catalogOrder='channel_sequence';
            if(params.sourcePublishedBy!=null){
                if(!validTimestamp(params.sourcePublishedBy))throw fail('YOUTUBE_INPUT_INVALID','作品发布时间上界无效');
                task.sourcePublishedBy=params.sourcePublishedBy;
            }
            if(params.observedNew===true && (params.scopeEpoch!==c.scopeEpoch?.[kind] || !Number.isInteger(params.scopeEpoch)))
                throw fail('EDIT_CONFLICT','新增作品的跟踪范围已变更');
            const field=['appHistoryGrant','privateHistoryGrant'].find(f=>coversPublication(c,f,kind,task.sourcePublishedBy));
            if(field){
                task.historyGrantField=field;task.historyGrantEpoch=c.historyEpoch[field][kind];task.state='authorized';
                // Only the private task retains the evidence applicable at selection.
                task.historyGrantProof={evidence:c[field].evidence,recordedBy:c.historyUpdatedBy?.[field]?.accountId||'',
                    recordedAt:c.historyUpdatedBy?.[field]?.at??null,includeFuture:c[field].includeFuture===true,
                    cutoff:c.historyGrantedAt?.[field]?.[kind]??null};
            }else if(params.observedNew===true){
                task.selection='new';
                task.grantEpoch=c.grantEpoch[kind];
                if(c.authorizedNew[kind])task.state='authorized';
            }
            if(!await catalogDemand(tx,params.runId,id,task.state==='authorized'))return {success:true,orgId,catalogResult:'quota_full'};
            await ref.set(task);
            return {success:true,orgId,catalogResult:'accepted',task:taskView(task,c)};
        }
        if (old && (old.state==='draft_created' || (manual && old.selection==='manual') || (!manual && old.verifiedAt!=null)))
            return {success:true,task:taskView(old,c),duplicate:true};
        if (!manual && !old && !c.scopes[kind]) throw fail('YOUTUBE_SCOPE_DISABLED','未启用此栏目的新增跟踪');
        const selection=manual?'manual':old?.selection||'new', timestamp=now();
        const task={...(old||{}),orgId,channelId:c.channelId,coachId:c.coachId,sourceVideoId:id,kind,selection,
            title:manual?(old?.title||''):params.title.trim(),createdAt:old?.createdAt??timestamp,resultVideoId:'',updatedAt:timestamp};
        if (manual) {
            if(old?.selection==='catalog'){
                const evidence=params.rightsEvidence;
                if(typeof evidence!=='string' || !evidence.trim() || evidence.length>1000)
                    throw fail('YOUTUBE_RIGHTS_EVIDENCE_REQUIRED','请记录此作品获准下载和组织内预览的依据');
                task.rightsEvidence=evidence.trim();
            }
            task.selectedBy=actor.accountId;task.state=old?.verifiedAt!=null?'authorized':'awaiting_verification';
        }
        else {
            task.verifiedAt=timestamp; task.verifiedBy=actor.accountId; task.grantEpoch=c.grantEpoch[kind];
            task.state=selection==='manual'||c.authorizedNew[kind]?'authorized':'awaiting_rights';
        }
        if (!binding.exists) await configRef(tx,c.channelId).set(c);
        await ref.set(task);
        return {success:true,task:taskView(task,c),duplicate:!!old};
    }
    async function authorizedVideo(tx,{channelId,sourceVideoId}) {
        requireOrg({});
        if (typeof sourceVideoId!=='string'||!/^[\w-]{11}$/.test(sourceVideoId)) throw fail('YOUTUBE_SOURCE_INVALID','来源编号无效');
        const c=await currentConfig(tx,channelId), task=await get(taskRef(tx,sourceVideoId));
        if (!task || task.sourceVideoId!==sourceVideoId) throw fail('YOUTUBE_NOT_AUTHORIZED','尚无此来源的已授权作品');
        const view=taskView(task,c);
        if (task.verifiedAt==null || !['authorized','draft_created'].includes(view.state))
            throw fail('YOUTUBE_NOT_AUTHORIZED','尚未核实作品的频道、栏目和授权');
        const grant=currentHistoryGrant(task,c);
        return grant?{...view,rightsEvidence:grant.evidence,autoPublishCatalog:grant.field==='appHistoryGrant'}:view;
    }
    async function canAutoPublishCatalog(tx,identity) {
        try {return (await authorizedVideo(tx,identity)).autoPublishCatalog===true;}
        catch(e){if(['YOUTUBE_NOT_AUTHORIZED','YOUTUBE_BINDING_CONFLICT','YOUTUBE_CHANNEL_UNSUPPORTED','YOUTUBE_BINDING_REQUIRED','YOUTUBE_COACH_INVALID'].includes(e.code))return false; throw e;}
    }
    async function markDraft(tx,grant,resultVideoId) {
        const {channelId,sourceVideoId}=grant;
        const view=await authorizedVideo(tx,{channelId,sourceVideoId});
        if (!resultVideoId || (view.resultVideoId && view.resultVideoId!==resultVideoId)) throw fail('MEDIA_IDENTITY_CONFLICT','作品已绑定其他草稿');
        if (view.state!=='draft_created') await taskRef(tx,sourceVideoId).update({state:'draft_created',resultVideoId,categoryId:view.categoryId,updatedAt:now()});
    }
    async function list(tx,params,worker) {
        const configs=[],issues=[];
        if (worker) {
            let after='';
            const ids=[];
            for(;;){
                const filter=after?{orgId,_id:db.command.gt(after)}:{orgId};
                const {data}=await tx.collection(YOUTUBE_COLLECTIONS.CONFIG).where(filter).orderBy('_id','asc').limit(100).get();
                ids.push(...data.map(row=>row.channelId));
                if(data.length<100)break;
                after=data.at(-1)._id;
            }
            for (const id of ids) {
                try {configs.push(await currentConfig(tx,id));}
                catch (e) {
                    if (!['YOUTUBE_BINDING_REQUIRED','YOUTUBE_BINDING_CONFLICT','YOUTUBE_CHANNEL_UNSUPPORTED','YOUTUBE_COACH_INVALID'].includes(e.code)) throw e;
                    issues.push({channelId:id,error:e.message});
                }
            }
        } else configs.push((await coachBinding(tx,params.coachId)).config);
        const page=params.page??1,pageSize=params.pageSize??50;
        if (!Number.isSafeInteger(page)||page<1||!Number.isInteger(pageSize)||pageSize<1||pageSize>100)
            throw fail('YOUTUBE_INPUT_INVALID','分页参数无效');
        const catalog=worker && params.supportsCatalogSampling===true && catalogDemand;
        // Even an empty directory needs the run ID to acknowledge that its scan is exhausted.
        const ordered=!!catalog && params.supportsChannelSequence===true;
        const catalogFields=ordered?{supportsChannelSequence:true,catalogDemand:await catalogDemand(tx)}:catalog?{catalogDemand:null}:{};
        if (worker && !configs.length) return {success:true,orgId,configs:[],tasks:[],issues,total:0,page,pageSize,aiClassificationEnabled:true,...catalogFields};
        // Page in stable channel/source order, excluding revoked/invalid
        // bindings from both totals and rows, without an unbounded IN filter.
        const tasks=[];
        let total=0,skip=(page-1)*pageSize;
        for(const config of configs.sort((a,b)=>a.channelId.localeCompare(b.channelId))){
            let filter={orgId,channelId:config.channelId};
            if(worker && !catalog)filter.selection=db.command.in(['new','manual']);
            else if(worker && !ordered)filter=db.command.or([
                {...filter,selection:db.command.in(['new','manual'])},
                {...filter,selection:'catalog',catalogOrder:db.command.neq('channel_sequence')},
            ]);
            const query=()=>tx.collection(YOUTUBE_COLLECTIONS.TASKS).where(filter);
            const count=(await query().count()).total;
            total+=count;
            if(skip>=count){skip-=count;continue;}
            if(tasks.length<pageSize){
                const {data}=await query().orderBy('_id','asc').skip(skip).limit(pageSize-tasks.length).get();
                tasks.push(...data.map(row=>taskView(clean(row),config)));
            }
            skip=0;
        }
        const result={success:true,orgId,tasks,total,page,pageSize};
        return worker?{...result,configs:configs.map(c=>presentConfig(c,true)),issues,aiClassificationEnabled:true,...catalogFields}:{...result,config:presentConfig(configs[0])};
    }
    async function avatarBindings(tx) {
        const candidates=[], byId=new Map(),byChannel=new Map();
        let after='';
        for(;;) {
            const filter=after?{_id:db.command.gt(after)}:{};
            let query=tx.collection('plaza_coaches').where(filter).orderBy('_id','asc').limit(100);
            if(query.field)query=query.field({_id:true,id:true,orgId:true,externalLinks:true,avatarURL:true,deleted:true});
            const {data}=await query.get();
            for(const coach of data) {
                if(coach.deleted||typeof coach.id!=='string'||!coach.id.trim()||coach.id.length>160)continue;
                byId.set(coach.id,(byId.get(coach.id)||0)+1);
                if(coach.orgId&&coach.orgId!==orgId)continue;
                const channelId=linkedChannel(coach);
                if(!channelId)continue;
                byChannel.set(channelId,(byChannel.get(channelId)||0)+1);
                candidates.push({docId:coach._id,coachId:coach.id,channelId,hasAvatar:coach.avatarURL!=null&&coach.avatarURL!==''});
            }
            if(data.length<100)break;
            after=data.at(-1)._id;
        }
        return candidates.filter(c=>byId.get(c.coachId)===1&&byChannel.get(c.channelId)===1);
    }
    async function avatarJob(tx,coachId,channelId) {
        const target=(await avatarBindings(tx)).find(c=>c.coachId===coachId&&c.channelId===channelId);
        if(!target)throw fail('YOUTUBE_BINDING_CONFLICT','头像对应的教练或频道已变更');
        return target;
    }
    async function handleAvatar(name,params,actor) {
        if(params.orgId!==orgId)throw fail('YOUTUBE_SCOPE_MISMATCH','组织不匹配');
        const tx=fn=>authorizedTransaction(actor,'youtube.import',fn);
        if(name==='ListYouTubeAvatarJobs') {
            const bindings=await tx(avatarBindings);
            const jobs=bindings.filter(c=>!c.hasAvatar).map(({coachId,channelId})=>({coachId,channelId}));
            return {success:true,orgId,jobs};
        }
        const {coachId,channelId}=params;
        const result={success:true,orgId,coachId,channelId,filled:false};
        const original=await tx(tr=>avatarJob(tr,coachId,channelId));
        if(original.hasAvatar)return result;
        const image=readAvatar(params);
        const avatarURL=await uploadAvatar({orgId,coachId,channelId,...image});
        return tx(async tr=>{
            const current=await avatarJob(tr,coachId,channelId);
            if(current.docId!==original.docId)throw fail('YOUTUBE_BINDING_CONFLICT','教练资料已替换');
            if(current.hasAvatar)return result;
            await tr.collection('plaza_coaches').doc(current.docId).update({avatarURL});
            return {...result,filled:true};
        });
    }
    async function handle(name,params,actor) {
        requireOrg(params);
        if (!Object.hasOwn(YOUTUBE_ACTIONS,name)) throw fail('UNKNOWN_ACTION','未知 YouTube 操作');
        if(name==='ListYouTubeAvatarJobs'||name==='FillYouTubeAvatar')return handleAvatar(name,params,actor);
        return authorizedTransaction(actor,YOUTUBE_ACTIONS[name],(tx,current)=>{
            if (name==='SaveYouTubeChannelConfig') return save(tx,params,current);
            if (name==='SelectYouTubeVideo' || name==='ConfirmYouTubeDiscovery') return register(tx,params,current,name==='SelectYouTubeVideo');
            return list(tx,params,name==='GetYouTubeCollectorManifest');
        });
    }
    return {handle,authorizedVideo,canAutoPublishCatalog,markDraft,usableCategory};
}
module.exports={createYouTubeChannels,YOUTUBE_ACTIONS,YOUTUBE_COLLECTIONS};
