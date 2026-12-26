'use strict';

const {createHash,randomBytes} = require('crypto');
const {readAvatar} = require('./youtubeAvatar');
const YOUTUBE_COLLECTIONS = {CONFIG:'plaza_youtube_channels', TASKS:'plaza_youtube_tasks'};
const YOUTUBE_ACTIONS = {
    GetYouTubeChannelConfig:'ingestion.manage', SaveYouTubeChannelConfig:'ingestion.manage',
    SelectYouTubeVideo:'ingestion.manage', GetYouTubeCollectorManifest:'youtube.import',
    ConfirmYouTubeDiscovery:'youtube.import', ListYouTubeAvatarJobs:'youtube.import', FillYouTubeAvatar:'youtube.import', RequestYouTubeAvatar:'coach.edit',
    GetYouTubeAvatarImport:'coach.read', CompleteYouTubeAvatar:'coach.edit',
    ListYouTubeHandleJobs:'youtube.import', ResolveYouTubeHandle:'youtube.import',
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
function handleValue(input) {
    if(typeof input!=='string')return null;
    const handle=input.normalize('NFC');
    return /^@[\p{L}\p{M}\p{N}_.·-]{1,100}$/u.test(handle)?handle:null;
}
function handleFromUrl(value) {
    if(typeof value!=='string'||value.length>1500||value!==value.trim()||/[\\\u0000-\u001f\u007f]/u.test(value))return null;
    if(value.startsWith('@'))return handleValue(value);
    let url,path;
    try {url=new URL(value);path=decodeURIComponent(url.pathname.replace(/\/$/,'').replace(/\/(?:videos|shorts|featured|streams|playlists)$/,''));}
    catch {return null;}
    if(url.protocol!=='https:'||url.username||url.password||url.port||!['www.youtube.com','youtube.com','m.youtube.com'].includes(url.hostname))return null;
    return path.startsWith('/@')?handleValue(path.slice(1)):null;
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
function enrollmentSource(links) {
    const youtube=(Array.isArray(links)?links:[]).filter(l=>l?.platform==='youtube'&&l.url);
    if(youtube.length!==1)return null;
    const handle=handleFromUrl(youtube[0].url);
    if(handle)return new URL('/'+handle,'https://www.youtube.com').href;
    const channelId=linkedChannel({externalLinks:youtube});
    return channelId?'https://www.youtube.com/channel/'+channelId:null;
}
function prepareYouTubeEnrollment(input,links,{role,accountId,now=Date.now}={}) {
    if(input===undefined)return undefined;
    const sourceUrl=enrollmentSource(links);
    if(!sourceUrl)throw fail('YOUTUBE_CHANNEL_UNSUPPORTED','请先登记有效的 YouTube 频道');
    const captureScopes=scopeFlags(input?.captureScopes);
    const enrollment={sourceUrl,captureScopes};
    if(input.publicRecord!==undefined){
        if(role!=='owner')throw fail('STAFF_FORBIDDEN','只有负责人可登记 App 公开使用范围');
        const {evidence,includeFuture}=input.publicRecord||{};
        if(typeof evidence!=='string'||!evidence.trim()||evidence.length>1000||typeof includeFuture!=='boolean'||!kinds.some(k=>captureScopes[k]))
            throw fail('YOUTUBE_RIGHTS_EVIDENCE_REQUIRED','请记录所选栏目适用的公开使用依据及是否包含未来作品');
        enrollment.publicRecord={...captureScopes,evidence:evidence.trim(),includeFuture,recordedAt:now(),recordedBy:accountId||'owner'};
    }
    return enrollment;
}
const enrollmentRef=(tx,orgId,coachId)=>tx.collection(YOUTUBE_COLLECTIONS.CONFIG).doc(key('enrollment',[orgId,coachId]));
async function writeYouTubeEnrollment(tx,orgId,coachId,coachDocId,entry) {
    if(!orgId)throw fail('YOUTUBE_DISABLED','部署未启用 YouTube 频道登记');
    if(typeof coachId!=='string'||!coachId.trim()||coachId.length>160||typeof coachDocId!=='string'||!coachDocId)throw fail('YOUTUBE_COACH_INVALID','请选择有效的教练');
    // Pending enrollment is private configuration, not a channel binding or a public coach field.
    await enrollmentRef(tx,orgId,coachId).set({recordType:'enrollment',enrollmentOrgId:orgId,coachId,coachDocId,...entry});
}
async function channelEnrollment(tx,orgId,coach,channelId) {
    if(!coach?._id)return null;
    const entry=await get(enrollmentRef(tx,orgId,coach.id));
    if(!entry||entry.recordType!=='enrollment'||entry.enrollmentOrgId!==orgId||entry.coachId!==coach.id||entry.coachDocId!==coach._id)return null;
    if(entry.sourceUrl===enrollmentSource(coach.externalLinks))return entry;
    const resolved=coach.youtubeHandleResolution;
    if(resolved?.channelId===channelId&&entry.sourceUrl===resolved.sourceUrl&&linkedChannel(coach)===channelId)return entry;
    return null;
}
function requireIdentity(id,kind) {
    if (typeof id!=='string' || !/^[\w-]{11}$/.test(id) || !kinds.includes(kind))
        throw fail('YOUTUBE_SOURCE_INVALID','来源作品编号或栏目无效');
}
function createYouTubeChannels(db,{orgId,now=Date.now,authorizedTransaction,uploadAvatar,catalogDemand,existingSource,discoverLinkedChannels=false,linuxDiscovery=false,automaticCatalogDiscovery=false}) {
    const configRef=(tx,id)=>tx.collection(YOUTUBE_COLLECTIONS.CONFIG).doc(key(orgId,id));
    const taskRef=(tx,id)=>tx.collection(YOUTUBE_COLLECTIONS.TASKS).doc(key(orgId,id));
    async function consumeEnrollment(tx,coachId) {
        if(!automaticCatalogDiscovery)return;
        const ref=enrollmentRef(tx,orgId,coachId);
        const pending=await get(ref);
        if(pending?.recordType==='enrollment'&&pending.enrollmentOrgId===orgId&&pending.coachId===coachId)await ref.remove();
    }
    const discoveryScopes=c=>automaticCatalogDiscovery?(c.captureScopes||{videos:true,shorts:true}):c.scopes;
    function requireOrg(params) {
        if (!orgId) throw fail('YOUTUBE_DISABLED','部署未启用隔离的 YouTube 导入');
        if (params.orgId!==undefined && params.orgId!==orgId) throw fail('YOUTUBE_SCOPE_MISMATCH','组织不匹配');
    }
    async function initialConfig(tx,coachId,channelId,coach) {
        const config={orgId,coachId,channelId,channelUrl:'https://www.youtube.com/'+(channels.get(channelId)||'channel/'+channelId),
            revision:0,scopes:{videos:discoverLinkedChannels,shorts:false},authorizedNew:off(),categoryId:'',
            grantEpoch:{videos:0,shorts:0},scopeEpoch:{videos:0,shorts:0}};
        const enrollment=automaticCatalogDiscovery?await channelEnrollment(tx,orgId,coach,channelId):null;
        if(!automaticCatalogDiscovery||!enrollment)return config;
        config.captureScopes=scopeFlags(enrollment.captureScopes);
        const record=enrollment.publicRecord;
        if(record?.evidence?.trim()&&validTimestamp(record.recordedAt)&&record.recordedBy){
            config.scopes=scopeFlags(record);
            config.appHistoryGrant={...config.scopes,evidence:record.evidence,includeFuture:record.includeFuture===true};
            config.historyEpoch={appHistoryGrant:Object.fromEntries(kinds.map(k=>[k,config.scopes[k]?1:0]))};
            config.historyGrantedAt={appHistoryGrant:Object.fromEntries(kinds.filter(k=>config.scopes[k]).map(k=>[k,record.recordedAt]))};
            config.historyUpdatedBy={appHistoryGrant:{accountId:record.recordedBy,at:record.recordedAt}};
        }
        return config;
    }
    async function coachBinding(tx,coachId,directory) {
        if (typeof coachId!=='string' || !coachId.trim() || coachId.length>160) throw fail('YOUTUBE_COACH_INVALID','请选择有效的教练');
        const {data}=await tx.collection('plaza_coaches').where({id:coachId}).limit(2).get();
        if (!Array.isArray(data)||data.length!==1||data[0].deleted||(data[0].orgId && data[0].orgId!==orgId))
            throw fail('YOUTUBE_COACH_INVALID','无法在本组织确认此教练');
        const channelId=linkedChannel(data[0]);
        if (!channelId) throw fail('YOUTUBE_CHANNEL_UNSUPPORTED','请为教练登记已核对的合作频道主页');
        if(discoverLinkedChannels) {
            const bindings=directory||await channelBindings(tx,true);
            if(!bindings.some(row=>row.coachId===coachId && row.channelId===channelId))
                throw fail('YOUTUBE_BINDING_CONFLICT','这个频道未唯一关联到本组织的一位教练');
        }
        const current=await get(configRef(tx,channelId));
        if (current && (current.orgId!==orgId||current.coachId!==coachId||current.channelId!==channelId))
            throw fail('YOUTUBE_BINDING_CONFLICT','这个频道已关联到另一位教练');
        return {exists:!!current,config:current||await initialConfig(tx,coachId,channelId,data[0])};
    }
    async function currentBinding(tx,channelId,directory) {
        if (!/^UC[\w-]{22}$/.test(channelId||'')) throw fail('YOUTUBE_CHANNEL_UNSUPPORTED','频道编号无效');
        const saved=await get(configRef(tx,channelId));
        if(saved && (saved.channelId!==channelId || saved.orgId!==orgId))throw fail('YOUTUBE_BINDING_CONFLICT','频道配置的组织或编号不匹配');
        if(discoverLinkedChannels && !directory)directory=await channelBindings(tx,true);
        const coachId=saved?.coachId || directory?.find(row=>row.channelId===channelId)?.coachId;
        if (!coachId) throw fail('YOUTUBE_BINDING_REQUIRED','请先绑定教练');
        const binding=await coachBinding(tx,coachId,directory);
        if (binding.config.channelId!==channelId) throw fail('YOUTUBE_BINDING_CONFLICT','教练的频道主页已变更');
        return binding;
    }
    function presentConfig(config,worker=false) {
        const {grantEpoch,historyEpoch,historyGrantedAt,historyUpdatedBy,...publicFields}=config;
        if(automaticCatalogDiscovery){
            publicFields.automaticCatalogDiscovery=true;
            publicFields.discoveryScopes=discoveryScopes(config);
            if(worker){
                publicFields.scopes=discoveryScopes(config);
                publicFields.authorizedNew=Object.fromEntries(kinds.map(k=>[k,discoveryScopes(config)[k]&&config.scopes[k]&&config.authorizedNew[k]]));
            }
        }
        for(const field of historyFields){
            const grant=config[field]||emptyHistoryGrant();
            const allowed=k=>grant[k]&&(!worker||!automaticCatalogDiscovery||config.scopes[k]);
            const scope={videos:allowed('videos'),shorts:allowed('shorts'),includeFuture:grant.includeFuture===true};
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
    function pendingCatalogField(task,config) {
        if(!automaticCatalogDiscovery||task.state!=='awaiting_rights'||task.resultVideoId||task.verifiedAt==null||
            task.selection!=='catalog'||task.catalogOrder!=='channel_sequence'||!config.scopes[task.kind])return null;
        return ['appHistoryGrant','privateHistoryGrant'].find(field=>coversPublication(config,field,task.kind,task.sourcePublishedBy))||null;
    }
    function bindHistoryGrant(task,config,field) {
        const kind=task.kind;
        return {historyGrantField:field,historyGrantEpoch:config.historyEpoch[field][kind],state:'authorized',
            historyGrantProof:{evidence:config[field].evidence,recordedBy:config.historyUpdatedBy?.[field]?.accountId||'',
                recordedAt:config.historyUpdatedBy?.[field]?.at??null,includeFuture:config[field].includeFuture===true,
                cutoff:config.historyGrantedAt?.[field]?.[kind]??null}};
    }
    function taskView(task,config) {
        if (!config || task.orgId!==orgId || task.channelId!==config.channelId || task.coachId!==config.coachId)
            throw fail('YOUTUBE_BINDING_CONFLICT','作品归属与频道配置不一致');
        const {grantEpoch,historyGrantEpoch,historyGrantField,historyGrantProof,...view}=task;
        if(task.selection==='catalog' && task.state==='authorized' && !currentHistoryGrant(task,config))view.state='awaiting_rights';
        if (task.selection==='new' && task.state==='authorized' &&
            (!config.scopes[task.kind] || !config.authorizedNew[task.kind] || grantEpoch!==config.grantEpoch[task.kind])) view.state='awaiting_rights';
        if(pendingCatalogField(task,config))view.state='authorized';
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
        // Collection preferences must not implicitly grant or revoke material-use permissions.
        const captureScopes=params.captureScopes===undefined?c.captureScopes:scopeFlags(params.captureScopes);
        const captureChanged=!!captureScopes&&(!c.captureScopes||kinds.some(k=>captureScopes[k]!==c.captureScopes[k]));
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
        const changed=captureChanged || historyChanged || kinds.some(k=>scopes[k]!==c.scopes[k]||authorizedNew[k]!==c.authorizedNew[k]) || categoryId!==c.categoryId;
        if (!Number.isInteger(params.expectedRevision)||params.expectedRevision<0||params.expectedRevision>c.revision||
            (params.expectedRevision!==c.revision && changed)) throw fail('EDIT_CONFLICT','配置已变更，请刷新后再保存');
        if (exists && !changed) return {success:true,config:presentConfig(c)};
        const grantEpoch={...c.grantEpoch};
        for (const kind of kinds) if (c.authorizedNew[kind]!==authorizedNew[kind]) grantEpoch[kind]++;
        const scopeEpoch={...(c.scopeEpoch||{videos:c.revision,shorts:c.revision})};
        for (const kind of kinds) if (c.scopes[kind]!==scopes[kind] || c.authorizedNew[kind]!==authorizedNew[kind]) scopeEpoch[kind]++;
        const config={...c,scopes,authorizedNew,...(captureScopes?{captureScopes}:{}),categoryId,grantEpoch,scopeEpoch,...grants,historyEpoch,historyGrantedAt,historyUpdatedBy,
            revision:c.revision+1,updatedBy:actor.accountId,updatedAt:now()};
        await configRef(tx,c.channelId).set(config);
        if(!exists)await consumeEnrollment(tx,c.coachId);
        return {success:true,config:presentConfig(config)};
    }
    async function register(tx,params,actor,manual,linux=false) {
        const {kind,sourceVideoId:id}=params;
        requireIdentity(id,kind);
        const binding=manual?await coachBinding(tx,params.coachId):await currentBinding(tx,params.channelId);
        const c=binding.config, ref=taskRef(tx,id), old=await get(ref);
        if(linuxDiscovery && !linux && !manual && old?.selection!=='manual')
            throw fail('DISCOVERY_MOVED','频道目录由 Linux 维护，请更新采集站');
        checkTask(old,c,id,kind);
        if (!manual && (params.configRevision!==c.revision || !Number.isInteger(params.configRevision)))
            throw fail('EDIT_CONFLICT','频道配置已变更，请重新同步');
        if (!manual && (!params.title || typeof params.title!=='string'||!params.title.trim()||params.title.length>500))
            throw fail('YOUTUBE_INPUT_INVALID','请提交已核验的公开作品标题');
        if(!manual && params.selection==='catalog'){
            if(params.supportsCatalogSampling!==true || !catalogDemand || !existingSource ||
                typeof params.runId!=='string' || !/^(?:manual_[0-9a-f]{32}|\d{4}-\d\d-\d\d)$/.test(params.runId))
                throw fail('YOUTUBE_INPUT_INVALID','公开候选必须关联一个有效的执行批次');
            if(!discoveryScopes(c)[kind])throw fail('YOUTUBE_SCOPE_DISABLED','该栏目未启用');
            if(old)return {success:true,orgId,catalogResult:'duplicate',duplicate:true,task:taskView(old,c)};
            if(params.supportsChannelSequence!==true || params.catalogOrder!=='channel_sequence')
                throw fail('YOUTUBE_COLLECTOR_UPDATE_REQUIRED','请更新支持按频道顺序采集的 Windows 采集机');
            if(await existingSource(tx,id))return {success:true,orgId,catalogResult:'existing_source'};
            const timestamp=now();
            const task={orgId,coachId:c.coachId,channelId:c.channelId,sourceVideoId:id,kind,title:params.title.trim(),
                selection:'catalog',state:'awaiting_rights',catalogRunId:params.runId,verifiedAt:timestamp,verifiedBy:actor.accountId,
                createdAt:timestamp,updatedAt:timestamp,resultVideoId:''};
            task.catalogOrder='channel_sequence';
            if(linux)task.discoveryOwner='linux';
            if(params.sourcePublishedBy!=null){
                if(!validTimestamp(params.sourcePublishedBy))throw fail('YOUTUBE_INPUT_INVALID','作品发布时间上界无效');
                task.sourcePublishedBy=params.sourcePublishedBy;
            }
            if(params.observedNew===true && (params.scopeEpoch!==c.scopeEpoch?.[kind] || !Number.isInteger(params.scopeEpoch)))
                throw fail('EDIT_CONFLICT','新增作品的跟踪范围已变更');
            const field=c.scopes[kind]&&['appHistoryGrant','privateHistoryGrant'].find(f=>coversPublication(c,f,kind,task.sourcePublishedBy));
            if(field){
                // Only the private task retains the evidence applicable at selection.
                Object.assign(task,bindHistoryGrant(task,c,field));
            }else if(params.observedNew===true && c.scopes[kind]){
                task.selection='new';
                task.grantEpoch=c.grantEpoch[kind];
                if(c.authorizedNew[kind])task.state='authorized';
            }
            const demand=await catalogDemand(tx,params.runId,id,task.state==='authorized',
                params.supportsEligibleScopes===true,null,params.catalogScopeKey);
            if(!demand)return {success:true,orgId,catalogResult:'quota_full'};
            if(demand.outsideGrant)return {success:true,orgId,catalogResult:'outside_grant'};
            if(!binding.exists){await configRef(tx,c.channelId).set(c);await consumeEnrollment(tx,c.coachId);}
            await ref.set(task);
            return {success:true,orgId,catalogResult:'accepted',task:taskView(task,c)};
        }
        if (old && (old.state==='draft_created' || (manual && old.selection==='manual') || (!manual && old.verifiedAt!=null)))
            return {success:true,task:taskView(old,c),duplicate:true};
        if (!manual && !old && !discoveryScopes(c)[kind]) throw fail('YOUTUBE_SCOPE_DISABLED','未启用此栏目的新增跟踪');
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
            task.state=selection==='manual'||c.scopes[kind]&&c.authorizedNew[kind]?'authorized':'awaiting_rights';
        }
        if (!binding.exists){await configRef(tx,c.channelId).set(c);await consumeEnrollment(tx,c.coachId);}
        await ref.set(task);
        return {success:true,task:taskView(task,c),duplicate:!!old};
    }
    async function authorizedVideo(tx,{channelId,sourceVideoId}) {
        requireOrg({});
        if (typeof sourceVideoId!=='string'||!/^[\w-]{11}$/.test(sourceVideoId)) throw fail('YOUTUBE_SOURCE_INVALID','来源编号无效');
        const {config:c}=await currentBinding(tx,channelId);
        let task=await get(taskRef(tx,sourceVideoId));
        if (!task || task.sourceVideoId!==sourceVideoId) throw fail('YOUTUBE_NOT_AUTHORIZED','尚无此来源的已授权作品');
        // A later explicit channel grant can release matching directory-only
        // candidates at the existing transactional claim, without per-item editing.
        const field=pendingCatalogField(task,c);
        if(field&&task.coachId===c.coachId&&task.orgId===orgId&&task.channelId===c.channelId){
            const patch={...bindHistoryGrant(task,c,field),updatedAt:now()};
            await taskRef(tx,sourceVideoId).update(patch);
            task={...task,...patch};
        }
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
    async function reportDelivery(tx,params,reportDownload) {
        const {channelId,sourceVideoId,phase,code,attempts,retryAt}=params;
        const download=['download_queued','download_submitted','downloading','needs_reconcile'].includes(phase);
        if(!download&&!['ready','uploading','committing','vod_received','awaiting_cloud_check','cloud_check_failed','verified'].includes(phase)||
            (code!==undefined && (typeof code!=='string'||!/^([A-Z][A-Z0-9_]{1,63})?$/.test(code)))||
            !Number.isSafeInteger(attempts)||attempts<0||attempts>100000||
            !Number.isSafeInteger(retryAt)||retryAt<0||retryAt>now()+86400000)
            throw fail('YOUTUBE_DELIVERY_REPORT_INVALID','无效的采集机交付回执');
        const task=await authorizedVideo(tx,{channelId,sourceVideoId});
        if(download){
            if(task.state!=='authorized'||code||attempts||retryAt)throw fail('YOUTUBE_DELIVERY_REPORT_INVALID','无效的下载进度');
            if(!await reportDownload(tx,sourceVideoId,phase))return;
        }
        await taskRef(tx,sourceVideoId).update({deliveryReceipt:{phase,code:code||'',attempts,retryAt,seenAt:now()}});
    }
    async function workerChannels(tx) {
        const configs=[],issues=[];
        let after='';
        const directory=discoverLinkedChannels?await channelBindings(tx,true):undefined;
        const ids=new Set(directory?.map(row=>row.channelId));
        for(;;){
            const filter=after?{orgId,_id:db.command.gt(after)}:{orgId};
            const {data}=await tx.collection(YOUTUBE_COLLECTIONS.CONFIG).where(filter).orderBy('_id','asc').limit(100).get();
            for (const row of data) ids.add(row.channelId);
            if(data.length<100)break;
            after=data.at(-1)._id;
        }
        for (const id of ids) {
            try {configs.push((await currentBinding(tx,id,directory)).config);}
            catch (e) {
                if (!['YOUTUBE_BINDING_REQUIRED','YOUTUBE_BINDING_CONFLICT','YOUTUBE_CHANNEL_UNSUPPORTED','YOUTUBE_COACH_INVALID'].includes(e.code)) throw e;
                issues.push({channelId:id,error:e.message});
            }
        }
        return {configs,issues};
    }
    async function searchScopes(tx,configs) {
        if(!configs)({configs}=await workerChannels(tx));
        const eligibleScopes={},snapshot=[],bindings=[];
        for(const c of [...configs].sort((a,b)=>a.channelId.localeCompare(b.channelId))){
            bindings.push([c.channelId,c.coachId,c.revision]);
            const discovered=discoveryScopes(c);
            if(!kinds.some(k=>discovered[k]))continue;
            const scope=off();
            for(const k of kinds)scope[k]=discovered[k]&&c.scopes[k]&&(c.authorizedNew[k]||historyFields.some(f=>c[f]?.[k] && c[f].evidence?.trim()));
            if(kinds.some(k=>scope[k]))eligibleScopes[c.channelId]=scope;
            snapshot.push([c.channelId,c.coachId,c.revision,discovered.videos,discovered.shorts]);
        }
        return {configs,eligibleScopes,grantKey:key('bound',bindings),allKey:key('all',snapshot),eligibleKey:key('eligible',snapshot)};
    }
    async function revokedSources(tx,ids,configs) {
        const bindings=new Map(configs.map(c=>[c.channelId,c])),revoked=new Set();
        for(let offset=0;offset<ids.length;offset+=20) {
            const list=ids.slice(offset,offset+20);
            const {data}=await tx.collection(YOUTUBE_COLLECTIONS.TASKS)
                .where({orgId,sourceVideoId:db.command.in(list)}).limit(list.length).get();
            for(const task of data) {
                const config=bindings.get(task.channelId);
                if(!config || task.coachId!==config.coachId || !['authorized','draft_created'].includes(taskView(task,config).state))
                    revoked.add(task.sourceVideoId);
            }
        }
        return revoked;
    }
    async function runTasks(ids) {
        if(!orgId||!ids.length)return [];
        const {configs}=await workerChannels(db),byChannel=new Map(configs.map(c=>[c.channelId,c]));
        const result=[];
        for(let offset=0;offset<ids.length;offset+=20){
            const {data}=await db.collection(YOUTUBE_COLLECTIONS.TASKS)
                .where({orgId,sourceVideoId:db.command.in(ids.slice(offset,offset+20))}).limit(20).get();
            for(const row of data){
                const config=byChannel.get(row.channelId);
                const state=config&&row.coachId===config.coachId?taskView(row,config).state:'binding_unavailable';
                result.push({source:row.sourceVideoId,title:row.title,state,selection:row.selection,
                    videoId:row.resultVideoId||'',updatedAt:row.updatedAt||row.createdAt,
                    ...(row.deliveryReceipt?{deliveryReceipt:row.deliveryReceipt}:{})});
            }
        }
        return result;
    }
    async function list(tx,params,worker,linux=false) {
        if(worker && linuxDiscovery && !linux && params.supportsLinuxDiscovery!==true)
            throw fail('YOUTUBE_COLLECTOR_UPDATE_REQUIRED','请更新采集站后使用 Linux 目录模式');
        const {configs,issues}=worker?await workerChannels(tx):{configs:[(await coachBinding(tx,params.coachId)).config],issues:[]};
        const page=params.page??1,pageSize=params.pageSize??50;
        if (!Number.isSafeInteger(page)||page<1||!Number.isInteger(pageSize)||pageSize<1||pageSize>100)
            throw fail('YOUTUBE_INPUT_INVALID','分页参数无效');
        const catalog=worker && params.supportsCatalogSampling===true && catalogDemand;
        // Even an empty directory needs the run ID to acknowledge that its scan is exhausted.
        const ordered=!!catalog && params.supportsChannelSequence===true;
        const scope=ordered && params.supportsEligibleScopes===true?await searchScopes(tx,configs):null;
        const catalogFields={...(worker?{supportsHandleResolution:true}:{}),...(ordered?
            {supportsChannelSequence:true,catalogDemand:linuxDiscovery&&!linux ? null : await catalogDemand(tx,undefined,undefined,false,!!scope,scope)}:
            catalog?{catalogDemand:null}:{})};
        if(worker)catalogFields.discoveryOwner=linuxDiscovery?'linux':'windows';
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
    async function coachPage(tx,after,limit,linkedOnly) {
        const filter=linkedOnly?{externalLinks:db.command.elemMatch({platform:'youtube'})}:{};
        if(after)filter._id=db.command.gt(after);
        let query=tx.collection('plaza_coaches').where(filter).orderBy('_id','asc').limit(limit);
        if(query.field)query=query.field({_id:true,id:true,orgId:true,externalLinks:true,avatarURL:true,avatarImport:true,deleted:true,revision:true});
        return (await query.get()).data;
    }
    async function channelBindings(tx,linkedOnly=false) {
        const candidates=[], byId=new Map(),byChannel=new Map();
        let after='';
        for(;;) {
            const data=await coachPage(tx,after,100,linkedOnly);
            for(const coach of data) {
                if(coach.deleted||typeof coach.id!=='string'||!coach.id.trim()||coach.id.length>160)continue;
                byId.set(coach.id,(byId.get(coach.id)||0)+1);
                if(coach.orgId&&coach.orgId!==orgId)continue;
                const channelId=linkedChannel(coach);
                if(!channelId)continue;
                byChannel.set(channelId,(byChannel.get(channelId)||0)+1);
                candidates.push({docId:coach._id,coachId:coach.id,channelId,hasAvatar:coach.avatarURL!=null&&coach.avatarURL!=='',avatarImport:coach.avatarImport});
            }
            if(data.length<100)break;
            after=data.at(-1)._id;
        }
        return candidates.filter(c=>byId.get(c.coachId)===1&&byChannel.get(c.channelId)===1);
    }
    function handleJob(coach) {
        if(!coach || coach.deleted || (coach.orgId && coach.orgId!==orgId) ||
            typeof coach.id!=='string' || !coach.id.trim() || coach.id.length>160 || !Array.isArray(coach.externalLinks))return null;
        const links=coach.externalLinks.filter(l=>l?.platform==='youtube');
        if(links.length!==1 || linkedChannel(coach))return null;
        const handle=handleFromUrl(links[0].url);
        if(!handle)return null;
        return {coachId:coach.id,handle,sourceUrl:new URL('/'+handle,'https://www.youtube.com').href,
            jobKey:key(orgId,[coach._id,coach.id,links[0].url,coach.revision??null])};
    }
    async function handleJobs(tx,params) {
        const after=params.after??'',limit=params.limit??20;
        if(typeof after!=='string'||after.length>256||/[\u0000-\u001f\u007f]/u.test(after)||!Number.isInteger(limit)||limit<1||limit>100)
            throw fail('YOUTUBE_INPUT_INVALID','频道解析任务分页参数无效');
        const rows=await coachPage(tx,after,limit,true);
        return {success:true,orgId,jobs:rows.map(handleJob).filter(Boolean),nextAfter:rows.length===limit?rows.at(-1)._id:''};
    }
    async function confirmUniqueHandle(tx,coach,handle,channelId) {
        let after='';
        for(;;){
            const rows=await coachPage(tx,after,100,true);
            for(const other of rows){
                if(other._id===coach._id || other.deleted || (other.orgId && other.orgId!==orgId))continue;
                for(const link of other.externalLinks||[]){
                    if(link?.platform!=='youtube')continue;
                    if(handleFromUrl(link.url)?.toLowerCase()===handle.toLowerCase() || linkedChannel({externalLinks:[link]})===channelId)
                        throw fail('YOUTUBE_BINDING_CONFLICT','其他教练已登记相同账号或频道');
                }
            }
            if(rows.length<100)break;
            after=rows.at(-1)._id;
        }
        const saved=await get(configRef(tx,channelId));
        if(!saved){
            // Two different handles resolved concurrently can refer to the same UC ID.
            // Claim the same channel document transactionally with the coach link.
            await configRef(tx,channelId).set(await initialConfig(tx,coach.id,channelId,coach));
            await consumeEnrollment(tx,coach.id);
            return;
        }
        if(saved.coachId!==coach.id || saved.channelId!==channelId || saved.orgId!==orgId)
            throw fail('YOUTUBE_BINDING_CONFLICT','这个频道已绑定其他教练');
        const prior=coach.youtubeHandleResolution;
        if(prior?.channelId===channelId && handleFromUrl(prior.sourceUrl)?.toLowerCase()===handle.toLowerCase())return;
        const hasGrant=kinds.some(k=>saved.authorizedNew?.[k]||historyFields.some(f=>saved[f]?.[k]));
        const previous=await tx.collection(YOUTUBE_COLLECTIONS.TASKS).where({orgId,channelId}).limit(1).get();
        if(hasGrant || previous.data.length)throw fail('YOUTUBE_BINDING_CONFLICT','此频道已有采集许可或任务，请核对原绑定后使用固定频道链接');
    }
    async function resolveHandle(tx,params) {
        const {coachId,sourceUrl,jobKey,channelId,channelUrl}=params,handle=handleValue(params.handle);
        if(typeof coachId!=='string'||!coachId.trim()||coachId.length>160 || !handle ||
            sourceUrl!==new URL('/'+handle,'https://www.youtube.com').href ||
            handleValue(params.verifiedHandle)?.toLowerCase()!==handle.toLowerCase() ||
            typeof jobKey!=='string'||!/^[0-9a-f]{32}$/.test(jobKey) ||
            typeof channelId!=='string'||!/^UC[\w-]{22}$/.test(channelId) || channelUrl!=='https://www.youtube.com/channel/'+channelId)
            throw fail('YOUTUBE_INPUT_INVALID','频道解析凭据与原账号不匹配');
        const {data}=await tx.collection('plaza_coaches').where({id:coachId}).limit(2).get();
        if(data.length!==1 || data[0].deleted || (data[0].orgId && data[0].orgId!==orgId))
            throw fail('YOUTUBE_BINDING_CONFLICT','教练已变更或归属不唯一');
        const coach=data[0],result={success:true,orgId,coachId,channelId,resolved:false};
        const prior=coach.youtubeHandleResolution;
        if(prior?.jobKey===jobKey && prior.channelId===channelId && prior.sourceUrl===sourceUrl && linkedChannel(coach)===channelId)
            return result;
        const current=handleJob(coach);
        if(!current || current.jobKey!==jobKey || current.sourceUrl!==sourceUrl || current.handle!==handle)
            throw fail('YOUTUBE_BINDING_CONFLICT','待解析频道已变更，请重新读取');
        await confirmUniqueHandle(tx,coach,handle,channelId);
        const externalLinks=coach.externalLinks.map(l=>l?.platform==='youtube'?{...l,url:channelUrl}:l);
        const patch={externalLinks,revision:(Number(coach.revision)||0)+1,youtubeHandleResolution:{jobKey,sourceUrl,channelId,verifiedAt:now()}};
        await tx.collection('plaza_coaches').doc(coach._id).update(patch);
        return {...result,resolved:true};
    }
    async function avatarJob(tx,coachId,channelId) {
        const target=(await channelBindings(tx)).find(c=>c.coachId===coachId&&c.channelId===channelId);
        if(!target)throw fail('YOUTUBE_BINDING_CONFLICT','头像对应的教练或频道已变更');
        return target;
    }
    async function avatarCoach(tx,coachId) {
        if(typeof coachId!=='string'||!coachId.trim()||coachId.length>160)throw fail('YOUTUBE_COACH_INVALID','请选择教练');
        const {data}=await tx.collection('plaza_coaches').where({id:coachId}).limit(2).get();
        const coach=data?.[0];
        if(data?.length!==1||coach.deleted||(coach.orgId&&coach.orgId!==orgId))throw fail('YOUTUBE_COACH_INVALID','教练不存在或归属不匹配');
        return coach;
    }
    function currentThumbnail(coach,channelId) {
        const thumbnail=coach.avatarImport?.thumbnail;
        return thumbnail?.channelId===channelId&&thumbnail.verifiedAt>now()-86400000?thumbnail:null;
    }
    function avatarView(coach) {
        if(coach.avatarURL)return {success:true,state:'completed',avatarURL:coach.avatarURL};
        const channelId=linkedChannel(coach)||'',thumbnail=currentThumbnail(coach,channelId);
        return {success:true,state:channelId?(coach.avatarImport?.state||'queued'):'resolving',channelId,...(thumbnail?{thumbnail}:{})};
    }
    async function requestAvatar(tx,{coachId}) {
        if(!linuxDiscovery)throw fail('DISCOVERY_DISABLED','Linux 头像服务尚未启用');
        const coach=await avatarCoach(tx,coachId);
        if(coach.avatarURL)return avatarView(coach);
        const channelId=linkedChannel(coach)||'';
        if(!channelId&&!handleJob(coach))throw fail('YOUTUBE_CHANNEL_UNSUPPORTED','请先登记 YouTube 频道');
        if(channelId)await avatarJob(tx,coachId,channelId);
        const prior=coach.avatarImport;
        if(currentThumbnail(coach,channelId)||prior?.channelId===channelId&&(prior.state==='queued'||prior.state==='fetching'&&prior.retryAt>now()))return avatarView(coach);
        const avatarImport={state:'queued',channelId,requestedAt:now(),updatedAt:now(),attempts:0,retryAt:0};
        await tx.collection('plaza_coaches').doc(coach._id).update({avatarImport});
        return {success:true,state:channelId?'queued':'resolving'};
    }
    async function claimLinuxAvatar(tx) {
        const jobs=(await channelBindings(tx,true)).filter(c=>!c.hasAvatar).map(c=>{
            const previous=c.avatarImport;
            const state=previous&&(!previous.channelId||previous.channelId===c.channelId)?previous:{};
            return {...c,state};
        }).filter(c=>!(c.state.retryAt>now()));
        // Explicit requests first, then the oldest automatically discovered missing avatar.
        jobs.sort((a,b)=>Number(!!b.state.requestedAt)-Number(!!a.state.requestedAt)||(a.state.updatedAt||0)-(b.state.updatedAt||0)||a.coachId.localeCompare(b.coachId));
        const job=jobs[0];if(!job)return {success:true,orgId,job:null};
        const attempts=(Number.isSafeInteger(job.state.attempts)?job.state.attempts:0)+1;
        const attemptId=randomBytes(16).toString('hex');
        const avatarImport={state:'fetching',channelId:job.channelId,requestedAt:job.state.requestedAt||0,updatedAt:now(),attempts,attemptId,retryAt:now()+120000,...(job.state.thumbnail?{thumbnail:job.state.thumbnail}:{})};
        await tx.collection('plaza_coaches').doc(job.docId).update({avatarImport});
        const thumbnail=currentThumbnail({avatarImport},job.channelId);
        return {success:true,orgId,job:{coachId:job.coachId,channelId:job.channelId,attemptId,...(thumbnail?{thumbnail}:{})}};
    }
    async function linuxAvatarTarget(tx,params) {
        const target=await avatarJob(tx,params.coachId,params.channelId);
        if(target.hasAvatar)return target;
        if(typeof params.attemptId!=='string'||target.avatarImport?.attemptId!==params.attemptId||target.avatarImport?.state!=='fetching')
            throw fail('YOUTUBE_AVATAR_STALE','头像任务已更新，请重新领取');
        return target;
    }
    async function failLinuxAvatar(tx,params) {
        const target=await linuxAvatarTarget(tx,params);
        if(target.hasAvatar)return {success:true,orgId};
        const prior=target.avatarImport,delay=[60000,300000,900000,3600000][Math.min(Math.max(prior.attempts-1,0),3)];
        const avatarImport={...prior,state:'retrying',updatedAt:now(),retryAt:now()+delay,code:'AVATAR_FETCH_FAILED'};
        await tx.collection('plaza_coaches').doc(target.docId).update({avatarImport});
        return {success:true,orgId,retryAt:avatarImport.retryAt};
    }
    async function recordLinuxThumbnail(tx,params) {
        const target=await linuxAvatarTarget(tx,params);
        if(target.hasAvatar)return {success:true,orgId};
        const {url,width,height}=params.thumbnail||{};
        let source;
        try{source=new URL(url);}catch{throw fail('YOUTUBE_AVATAR_INVALID','头像地址无效');}
        if(source.protocol!=='https:'||source.username||source.password||source.port||source.pathname==='/'||
            !['yt3.googleusercontent.com','yt3.ggpht.com'].includes(source.hostname)||typeof url!=='string'||url.length>3000||
            !Number.isInteger(width)||width!==height||width<1||width>2048)throw fail('YOUTUBE_AVATAR_INVALID','头像来源或规格无效');
        const thumbnail={url,width,height,channelId:target.channelId,verifiedAt:now()};
        await tx.collection('plaza_coaches').doc(target.docId).update({avatarImport:{...target.avatarImport,thumbnail}});
        return {success:true,orgId};
    }
    async function completeBrowserAvatar(params,actor) {
        const authorize=fn=>authorizedTransaction(actor,'coach.edit',fn);
        async function check(tx){
            const coach=await avatarCoach(tx,params.coachId);
            if(coach.avatarURL)return {coach,already:true};
            const channelId=linkedChannel(coach);
            if(!channelId||channelId!==params.channelId)throw fail('YOUTUBE_BINDING_CONFLICT','频道绑定已变更');
            await avatarJob(tx,params.coachId,channelId);
            const thumbnail=currentThumbnail(coach,channelId);
            if(!thumbnail||thumbnail.url!==params.sourceUrl)throw fail('YOUTUBE_AVATAR_STALE','头像来源已变更，请重新获取');
            return {coach,channelId};
        }
        const before=await authorize(check);
        if(before.already)return avatarView(before.coach);
        const image=readAvatar(params);
        const avatarURL=await uploadAvatar({orgId,coachId:params.coachId,channelId:before.channelId,...image});
        return authorize(async tx=>{
            const latest=await check(tx);
            if(latest.already)return avatarView(latest.coach);
            if(latest.coach._id!==before.coach._id)throw fail('YOUTUBE_BINDING_CONFLICT','教练资料已替换');
            await tx.collection('plaza_coaches').doc(latest.coach._id).update({avatarURL,avatarImport:{...latest.coach.avatarImport,state:'completed',retryAt:0,updatedAt:now()}});
            return {success:true,state:'completed',avatarURL};
        });
    }
    async function fillLinuxAvatar(params) {
        const original=await db.runTransaction(tx=>linuxAvatarTarget(tx,params));
        if(original.hasAvatar)return {success:true,orgId,filled:false};
        const image=readAvatar(params);
        const avatarURL=await uploadAvatar({orgId,coachId:params.coachId,channelId:params.channelId,...image});
        return db.runTransaction(async tx=>{
            const current=await linuxAvatarTarget(tx,params);
            if(current.docId!==original.docId)throw fail('YOUTUBE_BINDING_CONFLICT','教练资料已替换');
            if(current.hasAvatar)return {success:true,orgId,filled:false};
            await tx.collection('plaza_coaches').doc(current.docId).update({avatarURL,avatarImport:{...current.avatarImport,state:'completed',retryAt:0,updatedAt:now()}});
            return {success:true,orgId,filled:true,avatarURL};
        });
    }
    async function handleAvatar(name,params,actor) {
        if(params.orgId!==orgId)throw fail('YOUTUBE_SCOPE_MISMATCH','组织不匹配');
        const tx=fn=>authorizedTransaction(actor,'youtube.import',fn);
        if(name==='ListYouTubeAvatarJobs') {
            const bindings=await tx(tr=>channelBindings(tr));
            const jobs=bindings.filter(c=>!c.hasAvatar&&(!linuxDiscovery||c.avatarImport?.state==='retrying')).map(({coachId,channelId})=>({coachId,channelId}));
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
            await tr.collection('plaza_coaches').doc(current.docId).update({avatarURL,...(current.avatarImport?{avatarImport:{...current.avatarImport,state:'completed',retryAt:0,updatedAt:now()}}:{})});
            return {...result,filled:true};
        });
    }
    async function handle(name,params,actor) {
        requireOrg(params);
        if (!Object.hasOwn(YOUTUBE_ACTIONS,name)) throw fail('UNKNOWN_ACTION','未知 YouTube 操作');
        if(name==='ListYouTubeHandleJobs'||name==='ResolveYouTubeHandle'){
            if(params.orgId!==orgId)throw fail('YOUTUBE_SCOPE_MISMATCH','组织不匹配');
            return authorizedTransaction(actor,'youtube.import',tx=>{
                if(!linuxDiscovery)return name==='ListYouTubeHandleJobs'?handleJobs(tx,params):resolveHandle(tx,params);
                if(name==='ListYouTubeHandleJobs')return {success:true,orgId,jobs:[],nextAfter:''};
                throw fail('DISCOVERY_MOVED','频道解析已交给 Linux');
            });
        }
        if(name==='ListYouTubeAvatarJobs'||name==='FillYouTubeAvatar')return handleAvatar(name,params,actor);
        if(name==='CompleteYouTubeAvatar')return completeBrowserAvatar(params,actor);
        return authorizedTransaction(actor,YOUTUBE_ACTIONS[name],(tx,current)=>{
            if(name==='RequestYouTubeAvatar')return requestAvatar(tx,params);
            if(name==='GetYouTubeAvatarImport')return avatarCoach(tx,params.coachId).then(avatarView);
            if (name==='SaveYouTubeChannelConfig') return save(tx,params,current);
            if (name==='SelectYouTubeVideo' || name==='ConfirmYouTubeDiscovery') return register(tx,params,current,name==='SelectYouTubeVideo');
            return list(tx,params,name==='GetYouTubeCollectorManifest');
        });
    }
    async function linuxAction(tx,name,params){
        if(name==='LinuxClaimAvatar')return claimLinuxAvatar(tx);
        if(name==='LinuxAvatarFailure')return failLinuxAvatar(tx,params);
        if(name==='LinuxAvatarThumbnail')return recordLinuxThumbnail(tx,params);
        if(name==='LinuxDiscoveryHandles')return handleJobs(tx,params);
        if(name==='LinuxDiscoveryResolveHandle')return resolveHandle(tx,params);
        if(name==='LinuxDiscoveryPlan')return list(tx,params,true,true);
        if(params.selection!=='catalog')throw fail('YOUTUBE_INPUT_INVALID','目录服务只能登记批次候选');
        return register(tx,params,{accountId:'linux_catalog'},false,true);
    }
    return {handle,linuxAction,fillLinuxAvatar,authorizedVideo,canAutoPublishCatalog,markDraft,reportDelivery,usableCategory,searchScopes,revokedSources,runTasks};
}
module.exports={createYouTubeChannels,YOUTUBE_ACTIONS,YOUTUBE_COLLECTIONS,prepareYouTubeEnrollment,writeYouTubeEnrollment};
