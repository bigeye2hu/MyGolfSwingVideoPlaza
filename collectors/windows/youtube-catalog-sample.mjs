import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {fileURLToPath} from 'node:url'
import {createHash} from 'node:crypto'
import {openRotation,orderedEntries} from './youtube-channel-order.mjs'
import {DatabaseSync} from 'node:sqlite'
import {cloudBindingKey,partners} from './partner-channels.mjs'
import {publicPageData} from './channel-preview.mjs'
import {publicRequest,windowsProxy} from './discover.mjs'
import {catalogCapabilities,readWorkbenchConfig,openWorkbenchApi} from './workbench-api.mjs'
import {readWorkbenchManifest} from './workbench-channels.mjs'
import {deliveryStatus,manualReceipts} from './workbench-delivery.mjs'

const script=fileURLToPath(import.meta.url)
const defaultHome=path.resolve(process.env.HUIBEI_QUEUE_HOME || path.join(path.dirname(script),'.collector'))
const validId=id=>typeof id==='string' && /^[\w-]{11}$/.test(id)
function checkedCount(count) {
  if (!Number.isSafeInteger(count)||count<1||count>200) throw Error('请输入要抽查的条数，范围 1 到 200')
}
function readDb(file,fn) {
  const db=new DatabaseSync(file,{readOnly:true})
  try {db.exec('PRAGMA query_only=ON; PRAGMA busy_timeout=5000');return fn(db)}
  finally {db.close()}
}
function youtubeId(raw) {
  let u
  try {u=new URL(raw)} catch {return null}
  if (!['http:','https:'].includes(u.protocol))return null
  if (u.hostname==='youtu.be')return u.pathname.slice(1)
  if (!['www.youtube.com','m.youtube.com','youtube.com'].includes(u.hostname))return null
  return u.pathname==='/watch'?u.searchParams.get('v'):u.pathname.match(/^\/(?:shorts|live|embed)\/([\w-]{11})\/?$/)?.[1]
}
function exclusions(home,config,manifest) {
  const ids=new Map(),warnings=[],reusable=new Map()
  const add=(id,source)=>{
    if (!validId(id))return
    if (!ids.has(id))ids.set(id,new Set())
    ids.get(id).add(source)
  }
  for (const t of manifest.rows.values())add(t.sourceVideoId,'工作台频道任务')
  for (const receipt of manualReceipts(home,config).values())add(receipt.source,'人工上传回执')
  for (const receipt of deliveryStatus(home,config))add(receipt.source,'点播交付队列')
  const catalogFile=path.join(home,'youtube-catalog-checks.sqlite')
  if(fs.existsSync(catalogFile))readDb(catalogFile,db=>{
    for(const {id} of db.prepare('SELECT id FROM checks WHERE binding=? AND already_present=1').all(cloudBindingKey(config)))
      add(id,'工作台既有来源')
  })
  const journal=path.join(home,'sandbox-worker.json')
  if(fs.existsSync(journal))
    for (const id of Object.keys(JSON.parse(fs.readFileSync(journal,'utf8')).jobs||{}))add(id,'沙盒提交记录')
  const partnerFile=path.join(home,'partner-channels.sqlite')
  if(fs.existsSync(partnerFile))readDb(partnerFile,db=>{
    const table=name=>!!db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?").get(name)
    if(table('jobs'))for(const row of db.prepare('SELECT id FROM jobs').all())add(row.id,'本机频道任务')
    if(table('cloud_jobs'))for(const row of db.prepare('SELECT id FROM cloud_jobs WHERE k=?').all(cloudBindingKey(config)))add(row.id,'本机频道任务')
  })
  const queueFile=path.join(home,'queue.sqlite')
  let doremi=path.join(os.tmpdir(),'Doremitech','4KVD Subscribe','temp','data.db')
  if(fs.existsSync(queueFile))readDb(queueFile,db=>{
    for(const {source} of db.prepare("SELECT source FROM sources UNION SELECT source FROM allowed WHERE source IS NOT NULL").all())
      if(source.startsWith('youtube:'))add(source.slice(8),'本机成品或待校验文件')
    const table=db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='source_channels'").get()
    if(table){
      const assets=db.prepare(`SELECT s.source,q.sha256,q.bytes,c.channel_id FROM sources s
        JOIN source_channels c ON c.source=s.source JOIN queue q ON q.sha256=s.sha256`).all()
      for(const a of assets){
        if(!a.source.startsWith('youtube:')||!/^[0-9a-f]{64}$/.test(a.sha256))continue
        const stat=fs.lstatSync(path.join(home,'media',a.sha256+'.mp4'),{throwIfNoEntry:false})
        if(stat?.isFile()&&stat.size===a.bytes&&a.bytes>0)reusable.set(a.source.slice(8),a.channel_id)
      }
    }
    doremi=db.prepare("SELECT v FROM settings WHERE k='doremitech_db'").get()?.v||doremi
  })
  if(fs.existsSync(doremi))readDb(doremi,db=>{
    for(const row of db.prepare("SELECT url FROM dldata WHERE url LIKE '%youtu%'").iterate())add(youtubeId(row.url),'哆来咪任务历史')
  })
  else warnings.push('宿主哆来咪历史库不可用')
  return {ids,warnings,reusable}
}
function baselineFile(home,config,channel,kind){
  const hash=createHash('sha256').update(cloudBindingKey(config)).digest('hex').slice(0,24)
  const name=Object.keys(partners).find(n=>partners[n].id===channel.channelId)||channel.channelId
  return path.join(home,'cloud-scan',hash,name+'-'+kind+'-'+channel.scopeEpoch[kind],'partner-channels.sqlite')
}
function observedAfterBaseline(home,config,channel,kind,id){
  if(!channel.authorizedNew?.[kind])return false
  const file=baselineFile(home,config,channel,kind)
  return fs.existsSync(file)&&readDb(file,db=>Boolean(db.prepare(
    "SELECT 1 FROM jobs WHERE id=? AND channel=? AND kind=? AND selection='new'").get(id,channel.channelId,kind)))
}
function* observedNewEntries(home,config,channel,kind){
  const file=baselineFile(home,config,channel,kind)
  if(!fs.existsSync(file))throw Error('尚未完成此栏目的新增作品基线检查')
  const ids=readDb(file,db=>{
    const args=[channel.channelId,kind]
    if(!db.prepare('SELECT 1 FROM scopes WHERE channel=? AND kind=? AND enabled=1 AND checked IS NOT NULL').get(...args))
      throw Error('尚未完成此栏目的新增作品基线检查')
    // scanPartners records each new prefix from oldest to newest.
    return db.prepare("SELECT id FROM jobs WHERE channel=? AND kind=? AND selection='new' ORDER BY rowid DESC").all(...args)
  })
  for(const {id} of ids)yield {id,kind,channelId:channel.channelId,url:'https://www.youtube.com/watch?v='+id}
  return true
}
function isExcluded(item,history){
  const sources=history.ids.get(item.id)
  if(!sources)return false
  // Verified local originals may be enrolled and reused without another download.
  const localOnly=['本机成品或待校验文件','哆来咪任务历史','沙盒提交记录']
  return history.reusable?.get(item.id)!==item.channelId || ![...sources].every(s=>localOnly.includes(s))
}
export function readPublicItem(item,request=publicRequest,proxyFor=windowsProxy) {
  const html=request(item.url+'&hl=en',proxyFor(item.url),undefined,15)
  const page=publicPageData(html)
  const rows=page.contents?.twoColumnWatchNextResults?.results?.results?.contents||[]
  const owner=rows.find(r=>r.videoSecondaryInfoRenderer)?.videoSecondaryInfoRenderer?.owner?.videoOwnerRenderer
  const titleField=rows.find(r=>r.videoPrimaryInfoRenderer)?.videoPrimaryInfoRenderer?.title
  const title=titleField?.simpleText || titleField?.runs?.map(r=>r.text).join('')
  if(!title?.trim() || page.currentVideoEndpoint?.watchEndpoint?.videoId!==item.id ||
      owner?.navigationEndpoint?.browseEndpoint?.browseId!==item.channelId)
    throw Error('公开作品页未能确认标题和频道')
  const result={title:title.trim()}
  const encoded=html.match(/(?:var\s+)?ytInitialPlayerResponse\s*=\s*(\{[\s\S]*?\})\s*;?\s*<\/script>/)
  let player
  try{if(encoded)player=JSON.parse(encoded[1])}catch{}
  const samePlayer=player?.videoDetails?.videoId===item.id&&player.videoDetails.channelId===item.channelId
  let published=samePlayer?player.microformat?.playerMicroformatRenderer?.publishDate:undefined
  if(!published){
    // On the anonymous public page the player can omit its microformat;
    // the current video's expanded description still labels its publish date.
    const headers=(page.engagementPanels||[]).flatMap(panel=>
      panel.engagementPanelSectionListRenderer?.content?.structuredDescriptionContentRenderer?.items||[])
    const label=headers.find(row=>row.videoDescriptionHeaderRenderer?.publishDate)?.videoDescriptionHeaderRenderer.publishDate.simpleText
    const parsed=/^(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) ([0-9]{1,2}), ([0-9]{4})$/.exec(label||'')
    if(parsed){
      const month='Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec'.split(' ').indexOf(parsed[1])+1
      published=parsed[3]+'-'+String(month).padStart(2,'0')+'-'+parsed[2].padStart(2,'0')
    }
  }
  if(typeof published!=='string')return result
  const day=published.slice(0,10),dayStart=Date.parse(day+'T00:00:00Z')
  if(!Number.isFinite(dayStart)||new Date(dayStart).toISOString().slice(0,10)!==day)return result
  // The page sometimes supplies a calendar day without a timezone. Its
  // latest possible instant worldwide is end of that day in UTC−12.
  const end=published===day?dayStart+36*3600000-1:
    /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?(?:Z|[+-]\d\d:\d\d)$/.test(published)?Date.parse(published):NaN
  if(Number.isSafeInteger(end)&&end>0)result.sourcePublishedBy=end
  return result
}
export function verifyPublicItem(item,request,proxyFor) {
  return readPublicItem(item,request,proxyFor).title
}
export function publicChecks(home,config,readMetadata=readPublicItem) {
  const db=new DatabaseSync(path.join(home,'youtube-catalog-checks.sqlite'))
  try {
    db.exec(`PRAGMA busy_timeout=8000; CREATE TABLE IF NOT EXISTS checks(
      binding TEXT NOT NULL, id TEXT NOT NULL, channel TEXT NOT NULL, title TEXT NOT NULL,
      checked INTEGER NOT NULL, already_present INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(binding,id,channel))`)
    // NULL denotes old cache rows; zero denotes a page checked for a date that
    // did not provide verified publication metadata.
    db.exec('BEGIN IMMEDIATE')
    if(!db.prepare('PRAGMA table_info(checks)').all().some(c=>c.name==='published_by'))
      db.exec('ALTER TABLE checks ADD COLUMN published_by INTEGER')
    db.exec('COMMIT')
    const key=cloudBindingKey(config)
    const get=db.prepare('SELECT title,checked,published_by FROM checks WHERE binding=? AND id=? AND channel=?')
    const save=db.prepare(`INSERT INTO checks(binding,id,channel,title,checked,published_by) VALUES(?,?,?,?,?,?)
      ON CONFLICT(binding,id,channel) DO UPDATE SET title=excluded.title,checked=excluded.checked,published_by=excluded.published_by`)
    const existing=db.prepare('SELECT 1 FROM checks WHERE binding=? AND id=? AND channel=? AND already_present=1')
    return {isExisting:item=>!!existing.get(key,item.id,item.channelId),metadata(item) {
      const args=[key,item.id,item.channelId],cached=get.get(...args)
      if(cached && cached.published_by!==null && Date.now()-cached.checked < (cached.title?86400000:900000)) {
        if(cached.title)return {title:cached.title,...(cached.published_by&&{sourcePublishedBy:cached.published_by})}
        throw Error('稍后重试公开作品页')
      }
      let metadata
      try {metadata=readMetadata(item)}
      catch(e) {save.run(...args,'',Date.now(),0);throw e}
      save.run(...args,metadata.title,Date.now(),metadata.sourcePublishedBy||0)
      return metadata
    },alreadyPresent(item) {
      db.prepare('UPDATE checks SET already_present=1 WHERE binding=? AND id=? AND channel=?').run(key,item.id,item.channelId)
    },close(){db.close()}}
  }catch(e){db.close();throw e}
}
export async function sampleCatalog(count,{home=defaultHome}={}) {
  checkedCount(count)
  const config=readWorkbenchConfig(home)
  if(config?.environment!=='production')throw Error('需要使用已绑定的正式工作台')
  const remote=await readWorkbenchManifest(openWorkbenchApi(home,config),config.orgId)
  const rotation=openRotation(home,config,{preview:true})
  try{
    const turn=rotation.pick(remote.configs),picks=[],history=exclusions(home,config,remote)
    if(turn)for(const kind of turn.order) {
      for(const item of orderedEntries(rotation,turn.channel,kind)){
        if(isExcluded(item,history)||picks.some(p=>p.id===item.id))continue
        picks.push({...item,...readPublicItem(item),pageVerified:true})
        if(picks.length===count)break
      }
      if(picks.length===count)break
    }
    return {mode:'只读预览下位作者的主页顺序',requested:count,picks,warnings:history.warnings}
  }finally{rotation.close()}
}

function catalogTurn(rotation,configs,demand){
  if(!demand.scopeKey)return {turn:rotation.pick(configs)}
  const groups=demand.eligibleScopes?['eligible']:['preferred','discovery']
  let turn=null,survey=null,remaining=0
  for(const group of groups){
    const key=[demand.runId,demand.scopeKey,group].join('/')
    const checked=rotation.checkedChannels(key),channels=new Map()
    for(const [id,config] of configs){
      if(checked.has(id))continue
      const scopes={}
      for(const kind of ['videos','shorts']){
        const deliverable=Boolean(config.authorizedNew?.[kind]||config.privateHistoryGrant?.[kind]||config.appHistoryGrant?.[kind])
        const included=group==='eligible'?demand.eligibleScopes[id]?.[kind]:deliverable===(group==='preferred')
        scopes[kind]=Boolean(config.scopes[kind] && included)
      }
      if(scopes.videos||scopes.shorts)channels.set(id,{...config,scopes})
    }
    remaining+=channels.size
    if(!turn && channels.size){turn=rotation.pick(channels);survey=key}
  }
  return {turn,survey,last:remaining===1}
}

// One station turn selects at most one video by one author. Only the cloud
// claim and a verified VOD delivery can count towards the completed quota.
export async function submitCatalogCandidates({home,config,call,initialDemand,isPaused,scanIssues=[],
    manifest=readWorkbenchManifest,rotationFor=openRotation,entriesFor=orderedEntries,historyFor=exclusions,
    checks=publicChecks,isNew=observedAfterBaseline,prepareKind,now=Date.now}) {
  if(config.environment!=='production'||!initialDemand?.remaining||isPaused())return null
  const rotation=rotationFor(home,config)
  try {
    if(!rotation.acquire())return {busy:true,runId:initialDemand.runId}
    const remote=await manifest(call,config.orgId),demand=remote.catalogDemand
    if(!demand?.remaining||demand.runId!==initialDemand.runId||isPaused())return null
    const {turn,survey,last}=catalogTurn(rotation,remote.configs,demand)
    const issues=[...(remote.issues||[]),...scanIssues]
    const report={runId:demand.runId,scopeKey:demand.scopeKey,channelId:turn?.channel.channelId,accepted:0,
      duplicates:0,outsideGrant:0,unverified:0,examined:0,exhausted:false}
    if(!turn){report.exhausted=!issues.length;return report}
    if(demand.eligibleScopes)rotation.useEligibleCursor()
    const {channel,order}=turn
    const history=historyFor(home,config,remote)
    const cache=checks(home,config),start=now()
    const stop=()=>isPaused()||now()-start>=45000
    let ended=true
    try {
      rotation.arrange(channel.channelId,order[0])
      for(const kind of order){
        const epoch=channel.scopeEpoch[kind],retries=rotation.retries(channel.channelId,kind,epoch)
        const newOnly=demand.eligibleScopes && channel.authorizedNew?.[kind]===true &&
          channel.privateHistoryGrant?.[kind]===false && channel.appHistoryGrant?.[kind]===false
        const baselineReady=prepareKind?.(channel,kind)!==false
        if(!baselineReady){ended=false;if(newOnly)continue}
        // Retry an unconfirmed watch page even if pagination has since moved on.
        const it=(function*(){
          for(const [id,at] of retries)if(at<=now())yield {id,kind,channelId:channel.channelId,url:'https://www.youtube.com/watch?v='+id}
          if(newOnly)return yield* observedNewEntries(home,config,channel,kind)
          return yield* entriesFor(rotation,channel,kind,{stop,restartKey:demand.eligibleScopes?survey:undefined})
        })()
        const visited=new Set()
        for(;;){
          if(stop())return report
          const next=it.next()
          if(next.done){ended&&=next.value===true;break}
          const item=next.value
          if(visited.has(item.id))continue
          visited.add(item.id)
          if(isExcluded(item,history)||cache.isExisting?.(item)){
            if(retries.has(item.id))rotation.resolved(item,epoch)
            rotation.forgetDisplaced(item,epoch)
            report.duplicates++;continue
          }
          if(retries.get(item.id)>now()){report.unverified++;continue}
          const observedNew=baselineReady&&Boolean(isNew(home,config,channel,kind,item.id))
          if(newOnly&&!observedNew){rotation.resolved(item,epoch);continue}
          if(demand.eligibleScopes && rotation.outsideGrant(survey,item,observedNew)){
            if(retries.has(item.id))rotation.resolved(item,epoch)
            rotation.forgetDisplaced(item,epoch)
            report.outsideGrant++;continue
          }
          let metadata
          try{metadata=cache.metadata(item)}catch{rotation.defer(item,epoch);rotation.forgetDisplaced(item,epoch);report.unverified++;continue}
          if(stop())return report
          rotation.renew()
          rotation.remember(item)
          const reply=await call('ConfirmYouTubeDiscovery',{orgId:config.orgId,...catalogCapabilities,
            selection:'catalog',catalogOrder:'channel_sequence',runId:demand.runId,channelId:channel.channelId,
            ...(demand.scopeKey&&{catalogScopeKey:demand.scopeKey}),
            kind,sourceVideoId:item.id,...metadata,configRevision:channel.revision,
            ...(observedNew?{observedNew:true,scopeEpoch:channel.scopeEpoch[kind]}:{})})
          if(reply?.success!==true||(reply.orgId??reply.task?.orgId)!==config.orgId)throw Error('工作台没有确认本组织的目录候选')
          if(reply.catalogResult==='quota_full')return report
          if(reply.catalogResult==='outside_grant' && !demand.eligibleScopes)return report
          rotation.forgetDisplaced(item,epoch)
          if(retries.has(item.id))rotation.resolved(item,epoch)
          report.examined++
          if(reply.catalogResult==='accepted'){
            report.accepted=1
            rotation.arrange(channel.channelId,kind)
            return report
          }
          if(reply.catalogResult==='outside_grant'){
            rotation.markOutsideGrant(survey,item,observedNew)
            report.outsideGrant++;continue
          }
          if(!['duplicate','existing_source'].includes(reply.catalogResult))throw Error('工作台返回无法确认的候选状态')
          report.duplicates++
          if(reply.catalogResult==='existing_source')cache.alreadyPresent(item)
        }
        if(rotation.retries(channel.channelId,kind,epoch).size)ended=false
      }
      if(ended&&!report.unverified&&!history.warnings.length){
        if(survey&&!issues.some(issue=>issue.channelId===channel.channelId)){
          rotation.markChannelChecked(survey,channel.channelId)
          report.exhausted=last&&!issues.length
        }else if(!survey&&!issues.length)report.exhausted=rotation.markExhausted(channel,demand.runId,remote.configs)
      }
      return report
    } finally {cache.close()}
  } finally {rotation.close()}
}
if(process.argv[1] && path.resolve(process.argv[1])===script) {
  try {console.log(JSON.stringify(await sampleCatalog(Number(process.argv[2])),null,2))}
  catch(e){console.error(e.message);process.exitCode=1}
}
