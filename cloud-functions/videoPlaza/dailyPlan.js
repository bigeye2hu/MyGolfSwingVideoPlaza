'use strict';

// The day document is the serialization point shared by Linux, Windows and the
// operator. All slot changes, including verified receipts, run in transactions.
const {createHash,randomBytes} = require('crypto');
const STATE = 'plaza_content_state';
const defaults = {enabled:false,total:10,youtubePercent:40,startTime:'09:00',revision:0};
const onlineWindow = 12 * 60 * 1000;
const channelRescanInterval = 5 * 60 * 1000;
const uploadTimeout = 60 * 60 * 1000;
const checkTimeout = 3 * 60 * 60 * 1000;
const hash = value => createHash('sha256').update(value).digest('hex').slice(0,40);
const slotKey = (platform,source) => hash(platform+':'+source);
const failure = (code,message) => Object.assign(new Error(message),{code});
const platforms = ['douyin','youtube'];
const zero = () => ({douyin:0,youtube:0});
const localClock = time => new Date(time+8*3600000).toISOString();
const dateAt = time => localClock(time).slice(0,10);
const clockAt = time => localClock(time).slice(11,16);
const closeAt = date => Date.parse(date+'T22:00:00+08:00');
const isManualRun = id => typeof id==='string' && /^manual_[0-9a-f]{32}$/.test(id);
const goalOf = s => ({douyin:s.douyinCount,youtube:s.youtubeCount});
const totalFirst = day => day.completionPolicy==='published_total';
const sum = counts => counts.douyin+counts.youtube;
const hasCounts = s => s.douyinCount!==undefined || s.youtubeCount!==undefined;
function countsOf(input,douyinEnabled) {
    if(hasCounts(input))return {douyinCount:input.douyinCount,youtubeCount:input.youtubeCount};
    const youtubeCount=Math.round(input.total*input.youtubePercent/100);
    return {douyinCount:douyinEnabled?input.total-youtubeCount:0,youtubeCount};
}
function validate(input,douyinEnabled) {
    const {douyinCount,youtubeCount}=countsOf(input,douyinEnabled),total=douyinCount+youtubeCount;
    if(typeof input.enabled!=='boolean'||!Number.isInteger(douyinCount)||douyinCount<0||
        !Number.isInteger(youtubeCount)||youtubeCount<0||total<1||total>200||
        (!hasCounts(input) && (!Number.isInteger(input.total)||input.total<1||input.total>200||
            !Number.isInteger(input.youtubePercent)||input.youtubePercent<0||input.youtubePercent>100))||
        typeof input.startTime!=='string'||!/^([01]\d|2[01]):[0-5]\d$/.test(input.startTime)||input.startTime>='22:00')
        throw failure('INVALID_DAILY_PLAN','两个平台请分别填写非负整数，合计 1 到 200 条，开始时间须早于北京时间 22:00');
    return {enabled:input.enabled,douyinCount,youtubeCount,total,startTime:input.startTime};
}
function adoptCounts(day) {
    if(day.countMode==='platform'||!['waiting','running'].includes(day.state))return day;
    // The legacy scheduler could spend the other platform's quota. Mark only
    // slots already issued above their platform's original target, so a full
    // batch stays full while future strict-mode edits remain independent.
    for(const platform of platforms){
        const slots=Object.values(day.slots||{}).filter(s=>s.platform===platform)
            .sort((a,b)=>(a.reservedAt||0)-(b.reservedAt||0));
        for(const slot of slots.slice(day.goal[platform]))slot.legacySubstitution=true;
    }
    day.countMode='platform';
    return day;
}
function remainingByPlatform(day,used,includePending) {
    const remainder={douyin:Math.max(0,day.goal.douyin-used.douyin),youtube:Math.max(0,day.goal.youtube-used.youtube)};
    const historical=zero();
    for(const slot of Object.values(day.slots||{}))
        if(slot.legacySubstitution && (includePending||slot.phase==='verified') &&
            !(day.youtubePublicationTarget && slot.platform==='youtube' && slot.phase==='verified' && slot.published!==true))historical[slot.platform]++;
    for(const platform of platforms){
        const other=platform==='douyin'?'youtube':'douyin';
        const credit=Math.min(historical[other],Math.max(0,used[other]-day.goal[other]));
        remainder[platform]=Math.max(0,remainder[platform]-credit);
    }
    return remainder;
}
function uploadStalled(day,item,at) {
    const since=item.uploadRequestedAt||item.reservedAt;
    return (totalFirst(day)||!!day.youtubePublicationTarget) && item.platform==='youtube' && item.phase==='uploading' &&
        Number.isFinite(since) && at-since>=uploadTimeout;
}
function reservedDownloadExpired(day,slot,at) {
    return totalFirst(day) && slot?.platform==='youtube' && slot.phase==='reserved' &&
        at-(slot.downloadProgressAt||slot.reservedAt)>=uploadTimeout;
}
function pendingCandidate(day,slot,at) {
    return slot.platform==='youtube' && (slot.phase==='reserved' && !reservedDownloadExpired(day,slot,at) ||
        slot.phase==='uploading' && !uploadStalled(day,slot,at));
}
function view(day,at=Date.now()) {
    const completed=zero(),inFlight=zero(),published=zero(),stalled=zero();
    const confirmedPublic=zero();
    for(const item of Object.values(day.slots||{})) {
        if(item.phase==='verified'){
            completed[item.platform]++;
            if(item.published===true)confirmedPublic[item.platform]++;
            if(typeof item.published!=='boolean')published[item.platform]=null;
            else if(item.published && published[item.platform]!==null)published[item.platform]++;
        }
        else if(item.phase!=='released') {
            inFlight[item.platform]++;
            if(uploadStalled(day,item,at)||item.phase==='checking'&&item.checkStalledAt)stalled.youtube++;
        }
    }
    const {slots,scannedCoaches,catalogSelections,catalogReadySelections,catalogReadyAt,catalogGrantCheckKey,deliveryHash,...rest}=day;
    const targetCompleted=totalFirst(day)?confirmedPublic:{...completed,...(day.youtubePublicationTarget?{youtube:confirmedPublic.youtube}:{})};
    const missing=remainingByPlatform(day,targetCompleted,false);
    const shortfall=!totalFirst(day) && day.countMode==='platform'?missing.douyin+missing.youtube:
        Math.max(0,day.goal.douyin+day.goal.youtube-targetCompleted.douyin-targetCompleted.youtube);
    const historical=Object.values(day.slots||{}).filter(slot=>slot.legacySubstitution).length;
    return {...rest,completed,inFlight,published,targetCompleted,stalled,shortfall,catalogSelected:catalogSelections?.length||0,...(historical?{legacySubstitutionCount:historical}:{})};
}
function activeUsed(snapshot) {
    return Object.fromEntries(platforms.map(p=>[p,snapshot.targetCompleted[p]+snapshot.inFlight[p]-snapshot.stalled[p]]));
}
function remainingCapacity(day,snapshot) {
    if(totalFirst(day)){
        const used=activeUsed(snapshot);
        const free=Math.max(0,sum(day.goal)-sum(used));
        // A stalled signed upload retains its immutable receipt for late commit.
        // Its seat can be replaced; live uploads and checks still hold theirs.
        const preferred=Math.max(0,day.goal.youtube-(day.expiredDownloadSlots||0)-snapshot.stalled.youtube-used.youtube);
        const desired=day.goal.youtube===0?0:day.douyinExhausted||day.goal.douyin===0?free:preferred;
        const youtube=Math.min(free,desired,
            Math.max(0,3*sum(day.goal)-snapshot.completed.youtube-snapshot.inFlight.youtube-(day.releasedYoutubeAttempts||0)));
        return {youtube,douyin:day.goal.douyin>0?free-youtube:0};
    }
    const remaining=remainingByPlatform(day,activeUsed(snapshot),true);
    if(day.youtubePublicationTarget)remaining.youtube=Math.min(remaining.youtube,Math.max(0,
        3*day.goal.youtube-snapshot.completed.youtube-snapshot.inFlight.youtube-(day.releasedYoutubeAttempts||0)));
    return remaining;
}
function itemRefs(day,at) {
    const rows=new Map((day.catalogSelections||[]).map(source=>['youtube:'+source,{platform:'youtube',source,phase:'selected'}]));
    for(const slot of Object.values(day.slots||{})){
        const {platform,source,phase,videoId,published,reservedAt,updatedAt,uploadRequestedAt}=slot;
        if(!platforms.includes(platform)||!source)continue;
        rows.set(platform+':'+source,{platform,source,phase,videoId,published,reservedAt,updatedAt,
            ...(slot.downloadIssue?{downloadIssue:slot.downloadIssue}:{}),
            ...(phase==='checking'&&slot.checkStalledAt?{checkStalled:true}:{}),
            ...(phase==='uploading'?{uploadRequestedAt:uploadRequestedAt||reservedAt,uploadStalled:uploadStalled(day,slot,at)}:{})});
    }
    return [...rows.values()];
}
function balance(day,online,heartbeat,at=Date.now()) {
    const snapshot=view(day,at),used=activeUsed(snapshot);
    const remaining=remainingCapacity(day,snapshot);
    if(totalFirst(day)){
        // A fresh channel often has zero locally cached candidates until its
        // first Linux scan. An exhaustion receipt or a full discovery interval
        // without enough candidates is evidence that spare capacity is needed.
        const pending=Object.values(day.slots).filter(s=>pendingCandidate(day,s,at)).length;
        const seenCapacity=heartbeat.scanned && (!heartbeat.supportsCatalogSampling || day.catalogExhaustedAt ||
            at-day.startedAt>=2*channelRescanInterval);
        const capacity=online?(seenCapacity?Math.max(0,heartbeat.available-pending):remaining.youtube):0;
        const transfer=Math.max(0,remaining.youtube-capacity);
        remaining.youtube-=transfer;
        if(day.goal.douyin>0)remaining.douyin+=transfer;
    }
    for(const p of platforms){
        day.allocated[p]=used[p]+remaining[p];
    }
    const notes=[];
    if(snapshot.stalled.youtube)notes.push('YouTube 有 '+snapshot.stalled.youtube+' 条上传或素材检查长时间无进度，已保留原任务并允许其他作品补位');
    if(totalFirst(day) && day.allocated.douyin>day.goal.douyin)notes.push('抖音补足 YouTube 缺额，按两平台公开总数结算');
    if(totalFirst(day) && day.allocated.youtube>day.goal.youtube)notes.push('YouTube 补足抖音缺额，按两平台公开总数结算');
    if(!totalFirst(day) && day.youtubePublicationTarget && snapshot.targetCompleted.youtube<day.goal.youtube && !remaining.youtube &&
        used.youtube<day.goal.youtube)notes.push('YouTube 已达到本批次尝试上限');
    if(day.allocated.youtube>used.youtube){
        if(!online)notes.push('YouTube 等待 Windows 采集机上线');
        else if(day.catalogReadySelections?.some(id=>!day.slots[slotKey('youtube',id)]))notes.push('YouTube 已有入队作品，等待采集机领取');
        else if(day.catalogSelections?.some(id=>!day.slots[slotKey('youtube',id)]))notes.push('YouTube 已选入频道作品，等待核对素材使用范围');
        else if(heartbeat.scanned && !heartbeat.available)notes.push('YouTube 暂无可采作品，等待匹配频道候选');
        else if(!heartbeat.scanned)notes.push('YouTube 等待采集机完成扫描');
    }
    if(day.allocated.douyin>used.douyin && day.douyinExhausted)notes.push('抖音暂无可采作品');
    day.reason=notes.join('。');
    return used;
}
function createDailyPlan({db,now,optional,sendShortfall,requireManagedYouTube=false,linuxDiscovery=false,searchScopes,revokedSources,youtubePublicationTarget=false}) {
    const ref=(tx,id)=>tx.collection(STATE).doc(id);
    const read=async(tx,id)=>{
        const record=await optional(ref(tx,id));
        if(!record)return null;
        const {_id,...fields}=record;
        if(['daily_plan','manual_run'].includes(fields.recordType)){
            if(youtubePublicationTarget && ['waiting','running'].includes(fields.state) &&
                (fields.recordType==='manual_run'||fields.date===dateAt(now())))fields.youtubePublicationTarget=true;
            return adoptCounts(fields);
        }
        return fields;
    };
    const put=(tx,id,row)=>ref(tx,id).set(row);
    const dailyId=date=>'daily_'+date;
    const newDay=(date,settings)=>({recordType:'daily_plan',date,state:'waiting',countMode:'platform',trigger:'',goal:goalOf(settings),allocated:goalOf(settings),
        reason:'',slots:{},notice:'',scannedCoaches:{},douyinExhausted:false,...(youtubePublicationTarget?{youtubePublicationTarget:true}:{})});
    async function context(tx,date=dateAt(now())) {
        const raw=await read(tx,'daily_settings')||defaults;
        const legacyEnabled=hasCounts(raw)||(await optional(tx.collection('plaza_auto_fill').doc('config')))?.enabled!==false;
        const counts=countsOf(raw,legacyEnabled);
        const settings={enabled:raw.enabled,startTime:raw.startTime,revision:raw.revision,...counts,total:counts.douyinCount+counts.youtubeCount};
        const stored=await read(tx,dailyId(date));
        const day=stored||newDay(date,settings);
        const heartbeat=await read(tx,'daily_windows')||{};
        const online=heartbeat.ready===true&&now()-heartbeat.seenAt<=onlineWindow;
        return {settings,day,stored,heartbeat,online};
    }
    async function latestManual(tx) {
        const pointer=await read(tx,'latest_manual_run');
        return pointer ? read(tx,pointer.runId) : null;
    }
    async function allowsDouyin(tx,run) {
        if((await optional(tx.collection('plaza_auto_fill').doc('config')))?.enabled!==false)return true;
        // Selecting zero for the daily Douyin plan also disables the legacy
        // schedule. An explicitly requested extra batch is a separate quota.
        return run?.runMode==='extra'&&run.goal?.douyin>0&&(await read(tx,'daily_settings'))?.douyinCount===0;
    }
    async function reconcileGrants(tx,run,scope) {
        if(!revokedSources || run?.state!=='running')return false;
        const reserves=Object.values(run.slots).filter(s=>s.platform==='youtube' && s.phase==='reserved');
        const unclaimed=(run.catalogReadySelections||[]).filter(id=>!run.slots[slotKey('youtube',id)]);
        if(!reserves.length && !unclaimed.length)return false;
        scope=scope||await searchScopes(tx);
        if(run.catalogGrantCheckKey===scope.grantKey)return false;
        const ids=[...new Set([...unclaimed,...reserves.map(s=>s.source)])];
        const revoked=await revokedSources(tx,ids,scope.configs);
        if(revoked.size) {
            run.catalogReadySelections=(run.catalogReadySelections||[]).filter(id=>!revoked.has(id));
            for(const slot of reserves)if(revoked.has(slot.source))delete run.slots[slotKey('youtube',slot.source)];
        }
        run.catalogGrantCheckKey=scope.grantKey;
        return true;
    }
    async function reconcileChecks(tx,day) {
        if(!totalFirst(day))return;
        const at=now();
        for(const slot of Object.values(day.slots)){
            if(slot.platform!=='youtube'||slot.phase!=='checking'||slot.checkStalledAt||
                at<(slot.checkNextAt||slot.updatedAt+checkTimeout))continue;
            const task=slot.checkTaskId&&await optional(tx.collection('plaza_content_tasks').doc(slot.checkTaskId));
            if(task?.kind==='verify_media'&&task.videoId===slot.videoId&&['queued','processing'].includes(task.status)){
                const next=Math.max(Math.min(at,Number(task.updatedAt)||0)+checkTimeout,
                    task.status==='processing'?Number(task.leaseExpiresAt)||0:0);
                if(next>at){slot.checkNextAt=next;continue;}
            }
            // Keep the cloud task and its source-bound late result. Only its
            // scheduling credit is released after an idle check loses its lease.
            slot.checkStalledAt=at;
        }
    }
    // Catalog selections are operator-visible source references, separate from download slots.
    // Claim against the same run document so two collectors cannot oversample it.
    async function catalogDemand(tx,expectedRunId,sourceId,authorized=false,scoped=false,scope=null,expectedScopeKey) {
        const {day,settings,heartbeat,online}=await context(tx);
        const manual=await latestManual(tx);
        const scheduled=settings.enabled && now()<closeAt(day.date)?day:null;
        const runs=[scheduled,manual].filter(run=>run?.state==='running');
        for(const run of runs)if(await reconcileGrants(tx,run,scope))await put(tx,run.runId||dailyId(run.date),run);
        const activeIds=new Set(runs.flatMap(run=>Object.values(run.slots||{}).filter(s=>pendingCandidate(run,s,now())).map(s=>s.source)));
        const owned=new Set(runs.flatMap(run=>(run.catalogReadySelections||[]).filter(id=>!run.slots[slotKey('youtube',id)])));
        let ready=online && heartbeat.scanned?Math.max(0,heartbeat.available-activeIds.size-owned.size):0;
        const offers=[];
        for(const run of runs){
            const runId=run.runId||run.date;
            const waitingForRescan=!!run.catalogExhaustedAt && (isManualRun(runId)||now()-run.catalogExhaustedAt<channelRescanInterval);
            if(waitingForRescan&&!scoped)continue;
            const need=remainingCapacity(run,view(run,now())).youtube;
            const selected=run.catalogSelections||[];
            const unreserved=selected.filter(id=>!run.slots[slotKey('youtube',id)]).length;
            // Previously selected licensed titles also appear in available capacity.
            // Attribute them once, then reserve carry-over capacity for unmatched slots.
            const selectedReady=(run.catalogReadySelections||[]).filter(id=>!run.slots[slotKey('youtube',id)]).length;
            const licensed=Math.min(Math.max(0,need-(scoped?selectedReady:unreserved)),ready);
            ready-=licensed;
            if(expectedRunId && expectedRunId!==runId)continue;
            let remaining=Math.max(0,need-unreserved-licensed),scopeKey,eligibleScopes;
            if(scoped && need>0) {
                scope=scope||await searchScopes(tx);
                scopeKey=scope.allKey;
                if(!remaining && Object.keys(scope.eligibleScopes).length) {
                    remaining=Math.max(0,need-selectedReady-licensed);
                    scopeKey=scope.eligibleKey;
                    eligibleScopes=scope.eligibleScopes;
                }
                if(run.catalogExhaustedAt && (run.catalogExhaustedBaseKey||run.catalogExhaustedScopeKey)===scopeKey) {
                    if(waitingForRescan)continue;
                    // A channel can publish again before today's settlement. Give Windows a fresh exhaustion cursor.
                    scopeKey=hash(scopeKey+':'+run.catalogExhaustedAt).slice(0,32);
                }
                if(expectedScopeKey!==undefined && expectedScopeKey!==scopeKey)return null;
            }
            if(!remaining)continue;
            if(sourceId) {
                if(selected.includes(sourceId))return null;
                if(eligibleScopes&&!authorized)return {outsideGrant:true};
                run.catalogSelections=[...selected,sourceId];
                if(authorized){
                    run.catalogReadySelections=[...(run.catalogReadySelections||[]),sourceId];
                    run.catalogReadyAt=now();
                }
                await put(tx,run.runId||dailyId(run.date),run);
            }
            const offer={runId,remaining,...(scopeKey?{scopeKey}:{}),...(eligibleScopes?{eligibleScopes}:{})};
            if(expectedRunId || !scoped)return offer;
            offers.push(offer);
        }
        if(offers.length<2)return offers[0]||null;
        const previous=await read(tx,'catalog_scan_turn');
        // Manifest pagination and the follow-up submit read must see the same choice within one station poll.
        const current=offers.find(o=>o.runId===previous?.runId);
        if(current && previous.until>now())return current;
        const next=offers.find(o=>o.runId!==previous?.runId)||offers[0];
        await put(tx,'catalog_scan_turn',{runId:next.runId,until:now()+Math.floor(channelRescanInterval/2)});
        return next;
    }
    // A discovery queued by the old scheduler also needs an active Douyin
    // allocation before a worker starts fetching an author's pages.
    async function discoveryRun(tx,preferred) {
        const {settings,day,heartbeat,online}=await context(tx);
        if(!settings.revision)return {managed:false};
        const manual=await latestManual(tx);
        const activeDay=settings.enabled && now()<closeAt(day.date)?day:null;
        const ordered=manual?.runId===preferred?[manual,activeDay]:[activeDay,manual];
        for(const run of ordered){
            if(run?.state!=='running')continue;
            if(!await allowsDouyin(tx,run))continue;
            const used=balance(run,online,heartbeat,now());
            if(run.allocated.douyin>used.douyin)return {managed:true,id:run.runId||run.date};
        }
        return {managed:true};
    }
    // All operators share one active independent run. Keep a request receipt
    // even after it finishes, so a retry after a lost HTTP response is safe.
    async function start(tx,requestId,{mode,douyinCount,youtubeCount}={}) {
        if(requestId!==undefined && (typeof requestId!=='string'||!/^[a-z0-9_-]{8,80}$/i.test(requestId)))
            throw failure('INVALID_RUN_REQUEST','执行请求编号无效');
        if(mode!==undefined&&!['daily','independent'].includes(mode))throw failure('INVALID_RUN_REQUEST','不支持的执行方式');
        const independent=mode==='independent';
        if(!independent&&(douyinCount!==undefined||youtubeCount!==undefined))throw failure('INVALID_DAILY_PLAN','仅额外批次可单独指定数量');
        const receipt=requestId && 'run_request_'+hash(requestId);
        const prior=receipt && await read(tx,receipt);
        if(prior){
            if(independent && (douyinCount!==undefined||youtubeCount!==undefined)){
                const existing=isManualRun(prior.runId)?await read(tx,prior.runId):null;
                if(!existing||existing.goal?.douyin!==douyinCount||existing.goal?.youtube!==youtubeCount)
                    throw failure('RUN_REQUEST_CONFLICT','此执行请求编号已用于其他批次配置');
            }
            return {...prior,reused:true};
        }
        const {settings,day,online,heartbeat}=await context(tx);
        if(!settings.revision||!settings.total)throw failure('DAILY_PLAN_REQUIRED','请先保存各平台的采集条数');
        const batchSettings=independent&&(douyinCount!==undefined||youtubeCount!==undefined)
            ?validate({enabled:true,startTime:settings.startTime,douyinCount,youtubeCount},true):settings;
        let execution;
        if(!independent && settings.enabled && now()<closeAt(day.date) && !(requestId && day.startedAt && !view(day).shortfall)) {
            execution={kind:'daily',runId:day.date,reused:day.state==='running'};
            await change(tx,{trigger:'manual'});
        } else {
            let run=await latestManual(tx);
            const reused=run?.state==='running';
            if(independent&&reused&&(douyinCount!==undefined||youtubeCount!==undefined)&&
                (run.goal.douyin!==batchSettings.douyinCount||run.goal.youtube!==batchSettings.youtubeCount))
                throw failure('MANUAL_BATCH_ACTIVE','正在运行的手动批次与本次平台条数不同，请等待该批次结束');
            if(!reused) {
                const runId='manual_'+randomBytes(16).toString('hex');
                run={...newDay(day.date,batchSettings),recordType:'manual_run',runId,state:'running',trigger:'manual',
                    startedAt:now(),windowsUnavailableAtStart:!online,total:batchSettings.total,...(independent?{runMode:'extra'}:{})};
                balance(run,online,heartbeat,now());
                await put(tx,runId,run);
                await put(tx,'latest_manual_run',{runId});
            }
            execution={kind:'manual',runId:run.runId,reused};
        }
        if(receipt)await put(tx,receipt,execution);
        return execution;
    }
    async function changeManual(tx,runId,mutate,checkExhaustion=false) {
        const day=await read(tx,runId);
        if(day?.state!=='running')return {day,result:null};
        const heartbeat=await read(tx,'daily_windows')||{};
        const online=heartbeat.ready===true&&now()-heartbeat.seenAt<=onlineWindow;
        const before=JSON.stringify(day);
        await reconcileGrants(tx,day);
        if(!online)for(const [k,item] of Object.entries(day.slots))
            if(item.platform==='youtube' && item.phase==='reserved')delete day.slots[k];
        balance(day,online,heartbeat,now());
        const ctx={day,settings:{enabled:true,total:day.total},heartbeat,online};
        if(mutate)ctx.result=await mutate(ctx);
        balance(day,online,heartbeat,now());
        const {shortfall,inFlight,stalled,targetCompleted:done}=view(day,now());
        if(!shortfall)day.state='completed';
        else if(checkExhaustion && !inFlight.douyin && inFlight.youtube===stalled.youtube){
            const noDouyin=done.douyin>=day.allocated.douyin||day.douyinExhausted;
            let catalogChecked=!heartbeat.supportsCatalogSampling || day.catalogExhaustedAt ||
                (day.catalogSelections||[]).length>=day.goal.youtube;
            if(catalogChecked && heartbeat.supportsEligibleScopes && !heartbeat.available && done.youtube<day.goal.youtube)
                catalogChecked=!await catalogDemand(tx,runId,undefined,false,true);
            if(linuxDiscovery && done.youtube<day.goal.youtube)
                catalogChecked=!!day.catalogExhaustedAt && !await catalogDemand(tx,runId,undefined,false,true);
            const responding=online || (heartbeat.supportsCatalogSampling && now()-heartbeat.seenAt<=onlineWindow);
            const freshScan=!day.catalogReadyAt || (online && heartbeat.seenAt>day.catalogReadyAt);
            const noYouTube=done.youtube>=day.allocated.youtube||
                (responding && freshScan && heartbeat.seenAt>=day.startedAt && heartbeat.scanned && !heartbeat.available && catalogChecked);
            if(noDouyin && noYouTube)day.state='exhausted';
        }
        if(day.state!=='running')day.endedAt=now();
        if(JSON.stringify(day)!==before)await put(tx,runId,day);
        return ctx;
    }
    async function change(tx,{trigger='',mutate,date}={}) {
        const ctx=await context(tx,date),{settings,day,stored,online,heartbeat}=ctx;
        const before=JSON.stringify(day);
        if(stored?.state==='settled')return {...ctx,result:null};
        await reconcileGrants(tx,day);
        // A plan first enabled after today's cutoff starts tomorrow. Creating a
        // retrospective waiting ledger here would mail a fictitious shortfall.
        if(!stored&&now()>=closeAt(day.date))return {...ctx,result:null};
        if(day.date===dateAt(now()) && now()<closeAt(day.date)) {
            day.goal=goalOf(settings);
            if(settings.enabled && day.state==='waiting' && trigger &&
                (trigger==='manual'||clockAt(now())>=settings.startTime)){
                day.state='running';day.trigger=trigger;day.startedAt=now();
                if(trigger==='schedule')day.completionPolicy='published_total';
                day.windowsUnavailableAtStart=!online;
            }
            if(day.state==='running'){
                await reconcileChecks(tx,day);
                for(const [key,s] of Object.entries(day.slots)){
                    if(s.platform!=='youtube'||s.phase!=='reserved')continue;
                    if(reservedDownloadExpired(day,s,now())){
                        Object.assign(s,{phase:'released',downloadIssue:'reservation_timed_out',updatedAt:now()});
                        day.expiredDownloadSlots=(day.expiredDownloadSlots||0)+1;
                        day.releasedYoutubeAttempts=(day.releasedYoutubeAttempts||0)+1;
                    }else if(!online&&(!totalFirst(day)||!s.downloadProgressAt))delete day.slots[key];
                }
                balance(day,online,heartbeat,now());
                if(mutate)ctx.result=await mutate(ctx);
                balance(day,online,heartbeat,now());
            }
        } else if(stored) {
            const active=day.state==='running'||settings.enabled;
            if((day.youtubePublicationTarget||totalFirst(day)) && !day.settlement)rememberSettlement(day);
            day.state='settled';day.settledAt=closeAt(day.date);
            day.notice=active&&view(day).shortfall?'pending':'';
        }
        if((JSON.stringify(day)!==before || !stored&&settings.enabled&&trigger) && (stored||settings.enabled))await put(tx,dailyId(day.date),day);
        return ctx;
    }
    async function status(execution,includeItems=false) {
        const {day,stored,settings,online,heartbeat}=await context(db);
        const runWindowClosed=now()>=closeAt(day.date);
        if(day.state==='running'&&!runWindowClosed)balance(day,online,heartbeat,now());
        const today=view(day,now());
        today.didRun=!!day.startedAt;
        today.runWindowClosed=runWindowClosed;
        if(!today.didRun&&day.state!=='settled'){
            today.allocated=zero();
            today.reason='';
            if(!stored&&runWindowClosed){
                today.state='not_run';
                today.shortfall=0;
            }
        }
        const recent=await Promise.all(Array.from({length:8},(_,i)=>read(db,dailyId(dateAt(now()-i*86400000)))));
        const legacy=await optional(db.collection('plaza_auto_fill').doc('config'));
        const manual=execution?.kind==='manual'?await read(db,execution.runId):await latestManual(db);
        let receipt;
        if(execution){
            const target=execution.kind==='manual'?manual:await read(db,dailyId(execution.runId));
            if(!target)throw failure('RUN_NOT_FOUND','没有找到此次执行记录，请刷新状态');
            receipt={execution:{...execution,run:{...view(target,now()),didRun:!!target.startedAt}}};
        }
        const freshHeartbeat=Number.isFinite(heartbeat.seenAt)&&now()>=heartbeat.seenAt&&now()-heartbeat.seenAt<=onlineWindow;
        return {success:true,...receipt,dailyCompletionPolicy:'published_total',settings:{...settings,douyinEnabled:legacy?.enabled!==false},runWindowClosed,windowsOnline:online,latestHeartbeatAt:heartbeat.seenAt||null,
            windowsSupportsLinuxDiscovery:freshHeartbeat?heartbeat.supportsLinuxDiscovery===true:null,day:includeItems?{...today,itemRefs:itemRefs(day,now())}:today,
            manualRun:manual?{...view(manual,now()),...(includeItems?{itemRefs:itemRefs(manual,now())}:{})}:null,
            discoveryOwner:linuxDiscovery?'linux':'windows',discoveryReport:linuxDiscovery?await read(db,'linux_catalog_status'):null,
            recentDays:recent.filter(r=>r?.state==='settled').slice(0,7).map(view)};
    }
    async function save(tx,input) {
        const current=await read(tx,'daily_settings')||defaults;
        if(input.expectedRevision!==current.revision)throw failure('EDIT_CONFLICT','每日计划已更新，请刷新');
        const config=tx.collection('plaza_auto_fill').doc('config'),old=await optional(config)||{};
        if(input.douyinEnabled!==undefined && typeof input.douyinEnabled!=='boolean')
            throw failure('INVALID_DAILY_PLAN','抖音采集开关无效');
        const settings={...validate(input,input.douyinEnabled??(old.enabled!==false)),revision:current.revision+1};
        const enableDouyin=hasCounts(input)?settings.douyinCount>0:(input.douyinEnabled??(old.enabled!==false));
        if(old.enabled!==enableDouyin){
            const {_id,...rest}=old;
            await config.set({...rest,enabled:enableDouyin});
        }
        await put(tx,'daily_settings',settings);
        // Pass explicit settings as some transaction adapters read the snapshot
        // from before writes in the current transaction.
        const date=dateAt(now()),day=await read(tx,dailyId(date));
        if(!day&&settings.enabled&&now()<closeAt(date)){
            await put(tx,dailyId(date),newDay(date,settings));
        } else if(day&&day.state!=='settled'&&now()<closeAt(date)){
            day.goal=goalOf(settings);
            const h=await read(tx,'daily_windows')||{};
            if(day.state==='running')balance(day,h.ready===true&&now()-h.seenAt<=onlineWindow,h,now());
            await put(tx,dailyId(date),day);
        }
    }
    async function heartbeat(tx,params) {
        if(typeof params.ready!=='boolean'||typeof params.scanned!=='boolean'||!Number.isSafeInteger(params.available)||params.available<0)
            throw failure('INVALID_HEARTBEAT','采集机可用状态无效');
        const exhausted=linuxDiscovery?null:params.catalogExhaustedRunId;
        const support=params.supportsCatalogSampling===true;
        const scoped=support && params.supportsChannelSequence===true && params.supportsEligibleScopes===true;
        if(scoped && params.scanned && (isManualRun(exhausted)||exhausted===dateAt(now()))) {
            const scope=await searchScopes(tx);
            const demand=await catalogDemand(tx,exhausted,undefined,false,true,scope);
            if(demand && demand.scopeKey===params.catalogExhaustedScopeKey){
                const id=isManualRun(exhausted)?exhausted:dailyId(exhausted), run=await read(tx,id);
                if(run?.state==='running')await put(tx,id,{...run,catalogExhaustedAt:now(),catalogExhaustedScopeKey:demand.scopeKey,
                    catalogExhaustedBaseKey:demand.eligibleScopes?scope.eligibleKey:scope.allKey});
            }
        } else if(!scoped && support && params.supportsChannelSequence===true && params.scanned && isManualRun(exhausted)){
            const run=await latestManual(tx);
            if(run?.runId===exhausted && run.state==='running' && !run.catalogExhaustedAt)
                await put(tx,exhausted,{...run,catalogExhaustedAt:now()});
        }
        await put(tx,'daily_windows',{seenAt:now(),ready:params.ready,scanned:params.scanned,available:params.available,
            ...(support?{supportsCatalogSampling:true}:{}),...(scoped?{supportsEligibleScopes:true}:{}),
            supportsLinuxDiscovery:params.supportsLinuxDiscovery===true});
        const result={dailyManaged:requireManagedYouTube||!!(await read(tx,'daily_settings')),day:dateAt(now())};
        if(params.supportsDownloadQueue===true){
            // Existing grants may outnumber one guest's capacity after an upgrade.
            // These IDs are hints only; the station must still revalidate each claim.
            const runs=[await read(tx,dailyId(result.day)),await latestManual(tx)];
            result.reservedDownloads=runs.filter(r=>r?.state==='running').flatMap(r=>Object.values(r.slots||{})
                .filter(s=>s.platform==='youtube'&&s.phase==='reserved'&&!reservedDownloadExpired(r,s,now())).map(s=>s.source));
        }
        return result;
    }
    async function reportDownload(tx,source,phase) {
        const key=slotKey('youtube',source);
        const runs=[await read(tx,dailyId(dateAt(now()))),await latestManual(tx)];
        const run=runs.find(r=>r?.state==='running'&&r.slots?.[key]?.phase==='reserved');
        if(!run)return false;
        if(phase==='needs_reconcile'){
            // An ambiguous click cannot be retried. Free only this unstarted
            // upload, retain its audit row and charge the normal attempt budget.
            const slot=run.slots[key];
            slot.phase='released';slot.downloadIssue=phase;slot.updatedAt=now();
            run.releasedYoutubeAttempts=(run.releasedYoutubeAttempts||0)+1;
            const h=await read(tx,'daily_windows')||{};
            balance(run,h.ready===true&&now()-h.seenAt<=onlineWindow,h,now());
            await put(tx,run.runId||dailyId(run.date),run);
        }else if(totalFirst(run)){
            const slot=run.slots[key];
            if(reservedDownloadExpired(run,slot,now()))return false;
            // Seeing the same stalled state every five minutes is not progress.
            if(phase==='download_submitted'&&!slot.downloadPhase || phase==='downloading'&&slot.downloadPhase!=='downloading'){
                Object.assign(slot,{downloadPhase:phase,downloadProgressAt:now()});
                await put(tx,run.runId||dailyId(run.date),run);
            }
        }
        return true;
    }
    async function reserve(tx,platform,source,preferredRunId) {
        const k=slotKey(platform,source);
        const {day,settings,online}=await context(tx);
        const manual=await latestManual(tx);
        const managed=settings.revision>0||(platform==='youtube'&&requireManagedYouTube);
        const grant=(permitted,runId)=>({dailyManaged:managed,permitted:!managed||permitted,day:runId});
        const liveSlot=run=>{const item=run.slots[k];return item && item.phase!=='released' &&
            !reservedDownloadExpired(run,item,now()) && (platform!=='youtube'||item.phase!=='reserved'||online);};
        if(platform==='youtube'){
            const receipt=await uploadReceipt(tx,source);
            if(receipt){
                if(await lateUploadRun(tx,receipt,settings))return grant(true,receipt.date);
                // Once signed, late commits must keep their original run, including
                // when a different scheduled or manual batch is accepting claims.
                const owner=receipt.date===manual?.runId?manual:receipt.date===day.date&&now()<closeAt(day.date)?day:null;
                return grant(!!(owner?.state==='running'&&liveSlot(owner)),receipt.date);
            }
        }
        if(manual?.state==='running' && liveSlot(manual))return grant(true,manual.runId);
        if(day.state==='running' && now()<closeAt(day.date) && liveSlot(day))return grant(true,day.date);
        if(platform==='youtube' && day.state==='running' && now()<closeAt(day.date) && totalFirst(day) &&
            (day.slots[k]?.phase==='released'||reservedDownloadExpired(day,day.slots[k],now())))
            return grant(false,day.date);
        const admit=async({day,settings,online,heartbeat})=>{
            if(day.slots[k])return day.slots[k].phase!=='released';
            if(!settings.enabled||day.state!=='running'||platform==='youtube'&&!online)return false;
            if(platform==='douyin'&&!await allowsDouyin(tx,day))return false;
            if(platform==='youtube' && heartbeat.scanned){
                const pending=Object.values(day.slots).filter(s=>pendingCandidate(day,s,now())).length;
                if(pending>=heartbeat.available)return false;
            }
            const used=balance(day,online,heartbeat,now());
            if(used[platform]>=day.allocated[platform])return false;
            day.slots[k]={platform,source,phase:'reserved',reservedAt:now()};
            return true;
        };
        // Newly discovered manual candidates prefer their originating run. An
        // overlapping run can claim carry-over sources after the original run has closed.
        const preferManual=manual?.state==='running' && manual.runId===preferredRunId;
        if(platform==='youtube' && preferManual && manual.catalogSelections?.includes(source)){
            const {result}=await changeManual(tx,manual.runId,admit);
            return grant(!!result,manual.runId);
        }
        if(platform==='youtube' && day.state==='running' && settings.enabled && now()<closeAt(day.date) &&
            day.date===preferredRunId && day.catalogSelections?.includes(source)){
            const {result}=await change(tx,{mutate:admit});
            return grant(!!result,day.date);
        }
        if(preferManual && (await changeManual(tx,manual.runId,admit)).result)return grant(true,manual.runId);
        if(settings.enabled && now()<closeAt(day.date) && day.state==='running'){
            const {result}=await change(tx,{mutate:admit});
            if(result)return grant(true,day.date);
        }
        if(!preferManual && manual?.state==='running'){
            const {result}=await changeManual(tx,manual.runId,admit);
            if(result)return grant(true,manual.runId);
        }
        return grant(false,day.date);
    }
    async function uploadReceipt(tx,id) {
        const receipt=await read(tx,'daily_upload_'+slotKey('youtube',id));
        if(!receipt||receipt.source!==id)return null;
        const run=await read(tx,isManualRun(receipt.date)?receipt.date:dailyId(receipt.date));
        const slot=run?.slots?.[slotKey('youtube',id)];
        const firstRequestedAt=receipt.firstRequestedAt||slot?.uploadRequestedAt||slot?.reservedAt;
        return {...receipt,firstRequestedAt,lastRequestedAt:receipt.lastRequestedAt||firstRequestedAt};
    }
    async function lateUploadRun(tx,receipt,settings) {
        if(!receipt)return null;
        const manual=isManualRun(receipt.date);
        if(!manual && !settings?.enabled)return null;
        const run=await read(tx,manual?receipt.date:dailyId(receipt.date));
        const slot=run?.slots?.[slotKey('youtube',receipt.source)];
        // Renew only an upload that already received a signature, not a
        // directory entry or a previously unclaimed candidate.
        return run && (totalFirst(run)||run.youtubePublicationTarget) && ['settled','completed','exhausted'].includes(run.state) &&
            slot?.source===receipt.source && slot.phase==='uploading'?run:null;
    }
    async function uploadPermit(tx,id,commit) {
        const settings=await read(tx,'daily_settings');
        if(!settings){
            if(requireManagedYouTube)throw failure('DAILY_SLOT_REQUIRED','请先保存并启用每日计划');
            return null;
        }
        const lock='daily_upload_'+slotKey('youtube',id);
        const receipt=await uploadReceipt(tx,id);
        // An existing source-bound receipt permits late commit and renewal
        // of the same unfinished upload, without consuming a new day's slot.
        if(commit && receipt)return receipt.date;
        if(commit)throw failure('DAILY_SLOT_REQUIRED','此作品尚未取得上传名额');
        if(receipt && await lateUploadRun(tx,receipt,settings)){
            await put(tx,lock,{date:receipt.date,source:id,firstRequestedAt:receipt.firstRequestedAt||now(),lastRequestedAt:now()});
            return receipt.date;
        }
        const manual=await latestManual(tx);
        const mark=({day})=>{
            const item=day.slots[slotKey('youtube',id)];
            if(!item||!['reserved','uploading'].includes(item.phase))return false;
            if(uploadStalled(day,item,now())){
                const used=activeUsed(view(day,now()));
                if(totalFirst(day)){
                    if(sum(used)>=sum(day.goal))return false;
                }else if(!remainingByPlatform(day,used,true).youtube)return false;
            }
            item.uploadRequestedAt=item.uploadRequestedAt||(item.phase==='uploading'?item.reservedAt:now())||now();
            item.phase='uploading';return true;
        };
        const {day,result}=manual?.state==='running' && (!receipt||receipt.date===manual.runId) && manual.slots[slotKey('youtube',id)]
            ? await changeManual(tx,manual.runId,mark) : await change(tx,{mutate:mark});
        if(!result || receipt&&receipt.date!==(day.runId||day.date))throw failure('DAILY_SLOT_REQUIRED','此作品尚未取得上传名额');
        const runId=day.runId||day.date;
        await put(tx,lock,{date:runId,source:id,firstRequestedAt:receipt?.firstRequestedAt||now(),lastRequestedAt:now()});
        return runId;
    }
    async function discoveryReport(tx,params){
        const {state,runId,scopeKey}=params;
        if(!['idle','scanning','selected','exhausted','failed'].includes(state) ||
            (runId!=null && !isManualRun(runId) && !/^\d{4}-\d\d-\d\d$/.test(runId)))
            throw failure('INVALID_DISCOVERY_REPORT','无效的目录状态');
        if(state==='exhausted' && runId){
            const scope=await searchScopes(tx),demand=await catalogDemand(tx,runId,undefined,false,true,scope);
            if(demand?.scopeKey===scopeKey && scopeKey){
                const id=isManualRun(runId)?runId:dailyId(runId),run=await read(tx,id);
                if(run?.state==='running')await put(tx,id,{...run,catalogExhaustedAt:now(),catalogExhaustedScopeKey:scopeKey,
                    catalogExhaustedBaseKey:demand.eligibleScopes?scope.eligibleKey:scope.allKey});
            }
        }
        await put(tx,'linux_catalog_status',{state,runId:runId||null,seenAt:now()});
        return {success:true};
    }
    function rememberSettlement(day) {
        const {completed,published,inFlight,targetCompleted,shortfall}=view(day,now());
        day.settlement={completed,published,inFlight,targetCompleted,shortfall};
    }
    // Call from the same transaction as publication and progress(). An older
    // upload can finish after its replacement; only the first publication of
    // a source may consume the remaining shared budget.
    async function canPublish(tx,date,platform,source,videoId){
        if(!date||isManualRun(date))return true;
        const day=await read(tx,dailyId(date));
        if(!day||!totalFirst(day))return true;
        const slot=day.slots[slotKey(platform,source)];
        if(!slot||slot.phase==='released'||(slot.videoId&&slot.videoId!==videoId))return false;
        if(slot.phase==='verified'&&slot.published===true)return slot.videoId===videoId;
        return view(day,now()).shortfall>0;
    }
    async function progress(tx,date,platform,source,phase,videoId,published,checkTaskId) {
        if(!date)return;
        const mark=({day})=>{
            const k=slotKey(platform,source),item=day.slots[k];
            if(!item||item.phase==='released')return;
            if(item.phase==='verified'){
                // A successful classification retry can publish an already
                // verified video, but never overwrite its source or FileId.
                if((totalFirst(day)||day.youtubePublicationTarget&&platform==='youtube')&&phase==='verified'&&published===true&&
                    item.published!==true&&item.videoId===videoId){
                    item.published=true;item.updatedAt=now();
                }
                return;
            }
            if(phase==='released'){
                if((totalFirst(day)||day.youtubePublicationTarget) && platform==='youtube'){
                    day.releasedYoutubeAttempts=(day.releasedYoutubeAttempts||0)+1;
                    item.phase='released';item.updatedAt=now();item.published=false;
                }else delete day.slots[k];
            }
            else {
                item.phase=phase;item.videoId=videoId||'';item.updatedAt=now();
                if(phase==='checking'&&checkTaskId)item.checkTaskId=checkTaskId;
                if(phase==='verified'&&typeof published==='boolean')item.published=published;
            }
        };
        if(isManualRun(date)){
            const day=await read(tx,date);
            if(day?.state==='running')await changeManual(tx,date,mark);
            // A timed-out upload may finish after a replacement satisfies the
            // target. Keep its receipt linked to the original independent run.
            else if(day?.youtubePublicationTarget){
                mark({day});await put(tx,date,day);
            }
        }
        else {
            const day=await read(tx,dailyId(date));
            if(day?.state==='settled'&&(totalFirst(day)||day.youtubePublicationTarget&&platform==='youtube')){
                if(!day.settlement)rememberSettlement(day);
                mark({day});
                await put(tx,dailyId(date),day);
            }else {
                const changed=await change(tx,{date,mutate:mark});
                if(changed.stored&&changed.day.state==='settled'&&(totalFirst(changed.day)||changed.day.youtubePublicationTarget&&platform==='youtube')){
                    mark({day:changed.day});
                    await put(tx,dailyId(date),changed.day);
                }
            }
        }
    }
    async function notify(date) {
        if(!sendShortfall)return;
        const deliveryHash=randomBytes(24).toString('hex');
        const lease=await db.runTransaction(async tx=>{
            const id=dailyId(date),day=await read(tx,id);
            if(day?.state!=='settled'||!['pending','failed','sending'].includes(day.notice)||day.retryAt>now())return null;
            if(day.notice==='sending'){
                // The process may have died after SMTP accepted the message.
                // A stable message ID alone cannot make another send safe.
                await put(tx,id,{...day,notice:'unknown'});return null;
            }
            Object.assign(day,{notice:'sending',deliveryHash,retryAt:now()+900000});
            await put(tx,id,day);return {...view(day),...(day.settlement||{})};
        });
        if(!lease)return;
        let outcome='sent';
        try {await sendShortfall(lease);}
        catch(e){outcome=e.ambiguous?'unknown':'failed';}
        await db.runTransaction(async tx=>{
            const id=dailyId(date),day=await read(tx,id);
            if(['sending','unknown'].includes(day?.notice)&&day.deliveryHash===deliveryHash)
                await put(tx,id,{...day,notice:outcome,deliveryHash:'',retryAt:now()+900000});
        });
    }
    return {context,change,start,latestManual,changeManual,discoveryRun,catalogDemand,status,save,heartbeat,reportDownload,reserve,uploadPermit,uploadReceipt,canPublish,progress,notify,read,view,discoveryReport,allowsDouyin};
}
module.exports={createDailyPlan,dateAt,clockAt,closeAt,view,balance,isManualRun};
