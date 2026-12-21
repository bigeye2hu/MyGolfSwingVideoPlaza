import path from 'node:path'
import {createHash, randomUUID} from 'node:crypto'
import {catalogCapabilities,isCatalogCollectionTask,readWorkbenchConfig} from './workbench-api.mjs'
import {channelUrl} from './channel-preview.mjs'
import {observedInChannel} from './youtube-channel-order.mjs'
import {partners,channelById,configurePartner,scanPartners,selectPartner,readPartnerJob,discoveredPartnerJobs,
  cloudBindingKey,beginCloudRead,finishCloudRead} from './partner-channels.mjs'

const names=new Map(Object.entries(partners).map(([name,p])=>[p.id,name]))
const tabs=['videos','shorts']
const states=['awaiting_verification','awaiting_rights','eligible','authorized','draft_created']
const digest=s=>createHash('sha256').update(s).digest('hex').slice(0,24)
const text=s=>typeof s==='string'&&s.length>0&&s.trim()===s
const integer=n=>Number.isSafeInteger(n)&&n>=0
function verifyConfig(c,org,supportsCollection) {
  const partner=channelById(c?.channelId)
  const link=channelUrl(c?.channelUrl)
  const byId=link.includes('/channel/')
  if (!partner || c.orgId!==org || !text(c.coachId) || (byId && link!=='https://www.youtube.com/channel/'+partner.id) || !integer(c.revision) ||
      (c.catalogCollection!==undefined && (typeof c.catalogCollection!=='boolean'||c.catalogCollection&&!supportsCollection)) ||
      typeof c.categoryId!=='string' || tabs.some(k=>typeof c.scopes?.[k]!=='boolean' ||
        typeof c.authorizedNew?.[k]!=='boolean' || c.authorizedNew[k]&&!c.scopes[k] || !integer(c.scopeEpoch?.[k])))
    throw Error('无法核实工作台的组织、频道或栏目配置')
}
function verifyTask(task,c,org,supportsCollection) {
  if (!c || task?.orgId!==org || task.coachId!==c.coachId || task.channelId!==c.channelId ||
      !/^[\w-]{11}$/.test(task.sourceVideoId||'') || !tabs.includes(task.kind) || !states.includes(task.state) ||
      !['new','manual','catalog'].includes(task.selection) || typeof task.categoryId!=='string' ||
      (task.selection==='catalog' && task.state==='awaiting_verification') ||
      (task.state==='draft_created' && !text(task.resultVideoId)) ||
      (task.state!=='draft_created' && task.categoryId!==c.categoryId) ||
      (task.collectionEligible===true && (!supportsCollection || !isCatalogCollectionTask(task))) ||
      (task.state==='eligible'&&(!isCatalogCollectionTask(task)||c.catalogCollection!==true||!c.scopes[task.kind]||!text(task.title))) ||
      (task.state==='authorized' && (!text(task.title) || task.selection==='new'&&!c.authorizedNew[task.kind])))
    throw Error('工作台作品状态、组织、教练或栏目不匹配')
}
export async function readWorkbenchManifest(call,orgId,pageSize=100) {
  async function read() {
    let configs,total,issues,aiClassificationEnabled,catalogDemand,supportsChannelCollection
    const rows=new Map()
    for(let page=1;;page++) {
      const r=await call('GetYouTubeCollectorManifest',{orgId,page,pageSize,...catalogCapabilities})
      if (r?.success!==true || r.orgId!==orgId || r.page!==page || r.pageSize!==pageSize || !integer(r.total) ||
          !Array.isArray(r.tasks)|| !Array.isArray(r.configs) || r.tasks.length!==Math.max(0,Math.min(pageSize,r.total-(page-1)*pageSize)))
        throw Error('工作台清单组织或分页数据不匹配')
      const supportsCollection=r.supportsChannelCollection===true
      r.configs.forEach(c=>verifyConfig(c,orgId,supportsCollection))
      const configMap=new Map(r.configs.map(c=>[c.channelId,c]))
      const aiEnabled=r.aiClassificationEnabled===true
      const demand=r.supportsChannelSequence===true?(r.catalogDemand??null):null
      if(demand && (!(typeof demand.runId==='string' && /^(?:\d{4}-\d{2}-\d{2}|manual_[0-9a-f]{32})$/.test(demand.runId)) ||
          !Number.isSafeInteger(demand.remaining) || demand.remaining<0 || demand.remaining>200))
        throw Error('工作台频道候选需求无效')
      if(demand?.scopeKey!==undefined && (typeof demand.scopeKey!=='string'||!/^[0-9a-f]{32}$/.test(demand.scopeKey)))
        throw Error('工作台候选范围版本无效')
      if(demand?.eligibleScopes!==undefined){
        const scopes=demand.eligibleScopes
        if(!demand.scopeKey || !scopes || typeof scopes!=='object' || Array.isArray(scopes) || !Object.keys(scopes).length ||
            !Object.entries(scopes).every(([id,flags])=>configMap.has(id) && flags && tabs.some(k=>flags[k]===true) &&
              tabs.every(k=>typeof flags[k]==='boolean' && (!flags[k]||configMap.get(id).scopes[k]))))
          throw Error('工作台候选范围与已启用的栏目不匹配')
      }
      if (configMap.size!==r.configs.length || new Set(r.configs.map(c=>c.coachId)).size!==configMap.size ||
          configs && (total!==r.total || aiEnabled!==aiClassificationEnabled || supportsChannelCollection!==supportsCollection || JSON.stringify([...configs])!==JSON.stringify([...configMap])))
        throw Error('读取期间频道配置已变更')
      configs=configMap;total=r.total;aiClassificationEnabled=aiEnabled;catalogDemand=demand;supportsChannelCollection=supportsCollection
      issues=r.issues||[]
      if (!Array.isArray(issues) || issues.some(i=>!channelById(i.channelId)||!text(i.error))) throw Error('工作台频道异常回执无效')
      for (const t of r.tasks) {
        verifyTask(t,configs.get(t.channelId),orgId,supportsChannelCollection)
        if (rows.has(t.sourceVideoId)) throw Error('工作台分页出现重复来源')
        rows.set(t.sourceVideoId,t)
      }
      if (rows.size===total) return {configs,rows,total,issues,aiClassificationEnabled,catalogDemand,supportsChannelCollection}
    }
  }
  const first=await read()
  // A page offset alone cannot identify a snapshot when another worker inserts
  // or edits an earlier page. Require the same complete result twice.
  if (first.total>pageSize) {
    const second=await read()
    if (first.aiClassificationEnabled!==second.aiClassificationEnabled || first.supportsChannelCollection!==second.supportsChannelCollection ||
        JSON.stringify([...first.rows])!==JSON.stringify([...second.rows]) ||
        JSON.stringify([...first.configs])!==JSON.stringify([...second.configs])) throw Error('分页期间工作台任务发生变化，请重试')
  }
  return first
}

export async function syncWorkbenchChannels({home,orgId,call,loader,pageSize=100,admit}) {
  const binding=readWorkbenchConfig(home)
  if (!binding || binding.orgId!==orgId || !integer(pageSize) || pageSize<1 || pageSize>100)
    throw Error('本机没有匹配的工作台组织配置')
  if (binding.environment==='production' && !admit) throw Error('正式工作台要求先核对每日名额')
  const key=cloudBindingKey(binding), generation=randomUUID()
  beginCloudRead(home,key,generation)
  const isolated=path.join(home,'cloud-scan',digest(key))
  const proofHome=path.join(isolated,'verified')
  const previous=await readWorkbenchManifest(call,orgId,pageSize)
  const errors=[], confirmed=new Set()
  const note=(channelId,sourceVideoId,e)=>errors.push({channelId,sourceVideoId,error:e.message})
  function proof(t) {
    // The cache contains only selections validated against a channel's public
    // tab. It is separate from the main database which feeds Doremitech.
    if(['eligible','authorized'].includes(t.state)&&observedInChannel(home,binding,t))return {title:t.title}
    const saved=readPartnerJob(proofHome,t.sourceVideoId)
    if (saved && (saved.channelId!==t.channelId || saved.kind!==t.kind)) throw Error('来源 ID 的本机核验记录冲突')
    return saved || selectPartner(proofHome,channelById(t.channelId),t.kind,t.sourceVideoId,loader)
  }
  async function confirm(t,c,verified) {
    const r=await call('ConfirmYouTubeDiscovery',{orgId,...catalogCapabilities,channelId:c.channelId,kind:t.kind,sourceVideoId:t.sourceVideoId,
      title:verified.title,configRevision:c.revision})
    if (r?.success!==true || r.task?.sourceVideoId!==t.sourceVideoId || r.task.kind!==t.kind) throw Error('工作台没有确认对应的作品')
    verifyTask(r.task,c,orgId,previous.supportsChannelCollection)
    confirmed.add(t.sourceVideoId)
  }
  for (const t of previous.rows.values()) if (t.state==='awaiting_verification') {
    try {await confirm(t,previous.configs.get(t.channelId),proof(t))}
    catch (e) {note(t.channelId,t.sourceVideoId,e)}
  }
  for (const c of previous.configs.values()) for (const kind of tabs) if (c.scopes[kind]) {
    // With a daily plan, every new task must go through the author's turn.
    // Only tabs with a new-release grant need a full pre-grant baseline.
    if(binding.environment==='production'&&!c.authorizedNew[kind])continue
    const partner=channelById(c.channelId)
    const name=names.get(c.channelId)||partner.id
    // Each activation has its own baseline. Re-enabling a tab or widening
    // rights while the station was off cannot promote an old local backlog.
    const scopeHome=path.join(isolated,name+'-'+kind+'-'+c.scopeEpoch[kind])
    try {
      configurePartner(scopeHome,partner,kind,false,loader)
      const check=scanPartners(scopeHome,loader,[partner])
      for (const e of check.errors) note(c.channelId,'',new Error(e.error))
      if(binding.environment==='production')continue
      for (const e of discoveredPartnerJobs(scopeHome)) {
        if (previous.rows.has(e.id) || confirmed.has(e.id)) continue
        const t={...e,sourceVideoId:e.id}
        try {await confirm(t,c,proof(t))} catch (err) {note(c.channelId,e.id,err)}
      }
    } catch (e) {note(c.channelId,'',e)}
  }
  const current=await readWorkbenchManifest(call,orgId,pageSize)
  const eligible=[],completedTasks=[]
  for (const t of current.rows.values()) {
    if (t.state==='draft_created') {completedTasks.push(t);continue}
    if (!['eligible','authorized'].includes(t.state)) continue
    try {proof(t);eligible.push(t)} catch (e) {note(t.channelId,t.sourceVideoId,e)}
  }
  const issues=[...errors,...current.issues]
  const ready=eligible.filter(t=>current.aiClassificationEnabled || t.categoryId)
  const granted=admit ? await admit(ready,issues) : ready
  const stillBound=readWorkbenchConfig(home)
  if (!stillBound || cloudBindingKey(stillBound)!==key) throw Error('同步期间工作台绑定已更改')
  finishCloudRead(home,key,generation,granted,[...current.configs.values()],[...current.rows.values()])
  return {orgId,aiClassificationEnabled:current.aiClassificationEnabled,catalogDemand:current.catalogDemand,
    configs:[...current.configs.values()],tasks:granted,completedTasks,errors:issues}
}
