import fs from 'node:fs'
import path from 'node:path'
import {fileURLToPath} from 'node:url'
import {DatabaseSync} from 'node:sqlite'
import {parseHeader, readList} from './channel-preview.mjs'
import {windowsProxy, publicRequest} from './discover.mjs'
import {readWorkbenchConfig} from './workbench-api.mjs'

const script = fileURLToPath(import.meta.url)
const kinds = ['videos','shorts']
const validId = /^[A-Za-z0-9_-]{11}$/
const site = 'https://www.youtube.com'
export {partners} from './station-config.mjs'
import {partners} from './station-config.mjs'
const partnerById = new Map(Object.values(partners).map(p => [p.id,p]))
export function channelById(id) {
  if (typeof id!=='string' || !/^UC[A-Za-z0-9_-]{22}$/.test(id)) return null
  return partnerById.get(id) || {id,url:site+'/channel/'+id,title:id}
}
const defaultHome = path.resolve(process.env.HUIBEI_QUEUE_HOME || path.join(path.dirname(script),'.collector'))

function expectedFilter(partner,kind) {
  return kind === 'videos' && partner.publicVideos === true ? 'Public' : 'Latest'
}

export function openTab(partner,kind,request=publicRequest,proxyFor=windowsProxy) {
  const proxy = proxyFor(partner.url)
  const tab = parseHeader(request(partner.url+'/'+kind+'?hl=en&gl=US',proxy),kind,partner.url)
  if (tab.channel.id !== partner.id) throw Error('频道身份发生变化')
  return (filter,limit,stop,{resume,saveContinuation}={}) => {
    if(saveContinuation&&tab.unavailable)return {entries:[],hasMore:false,continuation:null,channelId:partner.id,kind}
    const publicVideos=kind==='videos' && filter==='Latest' && tab.chips?.some(c=>c.text==='Public')
    const selected=publicVideos?'Public':filter
    const list = readList(tab,kind,selected,limit,body =>
      JSON.parse(request(site+'/youtubei/v1/browse',proxy,body)),
      {stop,resume,saveContinuation,alsoSelected:selected === 'Public' ? 'Latest' : undefined,
        allowDefaultOrder:selected==='Latest' && tab.chips?.length===0})
    if (list.error || list.unavailable) throw Error(list.error || '此栏目不可用')
    return {...list,channelId:partner.id,kind,filter}
  }
}

// The continuation is issued by the validated channel tab and is bound to the
// channel, scope and activation epoch in the station's checkpoint.
export function openOrderedChannel(partner,kind) {
  const read=openTab(partner,kind)
  return continuation=>read(expectedFilter(partner,kind),1,undefined,{resume:continuation,saveContinuation:true})
}

function liveDirectory(partner,kind,stop) {
  return openTab(partner,kind)(expectedFilter(partner,kind),100,stop)
}

export function catalogPartner(name,kind,sort='latest',pages=1,loadTab=openTab) {
  const p=target(name,kind)
  if (!['latest','popular'].includes(sort) || !Number.isInteger(pages) || pages<1 || pages>100)
    throw Error('清单排序为 latest 或 popular，页数为 1 到 100')
  const load=loadTab(p,kind)
  const filter=expectedFilter(p,kind)
  const list=load(sort==='latest'?filter:'Popular',pages)
  if (sort!=='popular' || filter!=='Public') return {...list,sort}
  const publicList=load('Public',100)
  if (publicList.hasMore) throw Error('公开筛选未读全，请先按最新查看可选作品')
  const allowed=new Set(publicList.entries.map(e=>e.id))
  return {...list,sort,filter:'Public',entries:list.entries.filter(e=>allowed.has(e.id))}
}

// The loader is the discovery boundary. The Windows receiver never accepts a
// video for another channel, a membership-only listing, or an arbitrary URL.
function directory(loader,partner,kind,stop) {
  const list = loader(partner,kind,stop)
  if (list.channelId !== partner.id || list.kind !== kind || list.filter !== expectedFilter(partner,kind) ||
      !Array.isArray(list.entries) || typeof list.hasMore !== 'boolean' || list.error)
    throw Error('无法核实频道、栏目或公开范围')
  for (const e of list.entries) {
    const url = kind === 'shorts' ? site+'/shorts/'+e.id : site+'/watch?v='+e.id
    if (!validId.test(e.id) || e.url !== url || typeof e.title !== 'string' || !e.title.trim()) throw Error('来源作品记录无效')
  }
  return list
}

function target(name, kind) {
  if (typeof name==='object' && name && (!kind || kinds.includes(kind))) {
    const partner=channelById(name.id)
    if (partner && partner.url===name.url) return partner
  }
  if (!Object.hasOwn(partners,name) || (kind !== undefined && !kinds.includes(kind))) throw Error('请选择已配置的频道，以及 videos 或 shorts')
  return partners[name]
}

function withDb(home, write, fn) {
  const file = path.join(home,'partner-channels.sqlite')
  if (!write && !fs.existsSync(file)) return fn(null)
  if (write) fs.mkdirSync(home,{recursive:true})
  const db = new DatabaseSync(file,{readOnly:!write})
  try {
    db.exec('PRAGMA busy_timeout=8000')
    if (write) db.exec(`
      PRAGMA journal_mode=WAL;
      PRAGMA synchronous=FULL;
      CREATE TABLE IF NOT EXISTS scopes (
        channel TEXT NOT NULL, kind TEXT NOT NULL, enabled INTEGER NOT NULL, grant_new INTEGER NOT NULL,
        revision INTEGER NOT NULL, frontier TEXT NOT NULL, checked TEXT, PRIMARY KEY(channel,kind));
      CREATE TABLE IF NOT EXISTS seen (
        channel TEXT NOT NULL, kind TEXT NOT NULL, id TEXT NOT NULL, PRIMARY KEY(channel,kind,id));
      CREATE TABLE IF NOT EXISTS jobs (
        id TEXT PRIMARY KEY, channel TEXT NOT NULL, kind TEXT NOT NULL, title TEXT NOT NULL,
        selection TEXT NOT NULL, eligible INTEGER NOT NULL, created TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS cloud_reads (k TEXT PRIMARY KEY, generation TEXT NOT NULL, expires INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS cloud_status (k TEXT PRIMARY KEY, snapshot TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS cloud_jobs (
        k TEXT NOT NULL,id TEXT NOT NULL,channel TEXT NOT NULL,kind TEXT NOT NULL,title TEXT NOT NULL,
        selection TEXT NOT NULL,eligible INTEGER NOT NULL,generation TEXT NOT NULL,PRIMARY KEY(k,id));
    `)
    return fn(db)
  } finally { db.close() }
}

function transaction(db,fn) {
  db.exec('BEGIN IMMEDIATE')
  try { const r=fn(); db.exec('COMMIT'); return r }
  catch(error) { db.exec('ROLLBACK'); throw error }
}

function decode(row) {
  if (!row) return null
  const p = channelById(row.channel)
  if (!p || !validId.test(row.id) || !kinds.includes(row.kind) || !['manual','new','catalog'].includes(row.selection))
    throw Error('合作频道任务身份无效')
  return {id:row.id,title:row.title,url:site+'/watch?v='+row.id,channelId:p.id,channelUrl:p.url,
    kind:row.kind,selection:row.selection,eligible:row.eligible===1,
    state:row.eligible===1?'awaiting_doremitech':'awaiting_rights'}
}

export function cloudBindingKey(c) { return JSON.stringify([c.origin,c.orgId,c.bindingId]) }
export function beginCloudRead(home,k,generation) {
  withDb(home,true,db=>db.prepare('INSERT OR REPLACE INTO cloud_reads VALUES(?,?,0)').run(k,generation))
}
export function finishCloudRead(home,k,generation,rows,configs,tasks) {
  return withDb(home,true,db=>transaction(db,()=>{
    if (db.prepare('SELECT generation FROM cloud_reads WHERE k=?').get(k)?.generation!==generation) throw Error('另一轮工作台同步已开始')
    const insert=db.prepare('INSERT OR REPLACE INTO cloud_jobs VALUES(?,?,?,?,?,?,1,?)')
    for(const row of rows) insert.run(k,row.sourceVideoId,row.channelId,row.kind,row.title,row.selection,generation)
    const checked=new Date().toISOString()
    const channels=configs.map(c=>{
      const p=channelById(c.channelId)
      const name=Object.keys(partners).find(key=>partners[key].id===p.id)||p.id
      return {name,channelId:p.id,title:c.channelTitle||p.title,url:c.channelUrl,coachId:c.coachId,
        scopes:kinds.map(kind=>({kind,enabled:c.scopes[kind],authorizedNew:c.authorizedNew[kind],checked}))}
    })
    const jobs=tasks.map(t=>({id:t.sourceVideoId,channelId:t.channelId,kind:t.kind,title:t.title,selection:t.selection,
      state:t.state,eligible:t.state==='authorized',url:site+'/watch?v='+t.sourceVideoId}))
    db.prepare('INSERT OR REPLACE INTO cloud_status VALUES(?,?)').run(k,JSON.stringify({channels,jobs,checked,managed:true}))
    db.prepare('UPDATE cloud_reads SET expires=? WHERE k=? AND generation=?').run(Date.now()+6*60*1000,k,generation)
  }))
}
function hasCloudJobs(db) {
  return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='cloud_jobs'").get()
}
function cloudRows(db,c) {
  if (!hasCloudJobs(db)) return []
  return db.prepare(`SELECT j.* FROM cloud_jobs j JOIN cloud_reads r ON j.k=r.k AND j.generation=r.generation
    WHERE j.k=? AND r.expires>? ORDER BY j.id`).all(cloudBindingKey(c),Date.now())
}
export function readPartnerJobs(home=defaultHome) {
  const c=readWorkbenchConfig(home)
  return withDb(home,false,db => !db?[]:(c?cloudRows(db,c):db.prepare('SELECT * FROM jobs WHERE eligible=1 ORDER BY created,id').all()).map(decode))
}

export function readPartnerJob(home,id) {
  if (!validId.test(id || '')) return null
  const c=readWorkbenchConfig(home)
  return withDb(home,false,db => {
    if (!db) return null
    const legacy=db.prepare('SELECT * FROM jobs WHERE eligible=1 AND id=?').get(id)
    const live=c?cloudRows(db,c).find(r=>r.id===id):legacy
    if (live) return decode(live)
    // Archived grants are readable only for source-bound files already admitted
    // to the durable queue. They never appear in readPartnerJobs for scheduling.
    const history=hasCloudJobs(db) && c ? db.prepare('SELECT * FROM cloud_jobs WHERE k=? AND id=?').all(cloudBindingKey(c),id):[]
    if (legacy) history.push(legacy)
    for (const row of history) {
      const job=decode(row)
      if (withQueueProgress(home,[job])[0].queueState) return job
    }
    return null
  })
}

// The downloader consumes authorization records. The operator sees progress
// from the separate, durable media queue, identified by source AND channel.
function withQueueProgress(home,jobs) {
  const file=path.join(home,'queue.sqlite')
  if (!jobs.length || !fs.existsSync(file)) return jobs
  const db=new DatabaseSync(file,{readOnly:true})
  try {
    db.exec('PRAGMA busy_timeout=8000; PRAGMA query_only=ON; BEGIN')
    const tables=new Set(db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name IN ('queue','sources','source_channels')")
      .all().map(row=>row.name))
    if (!tables.has('sources') || !tables.has('queue')) return jobs
    const binding=tables.has('source_channels')
      ? db.prepare('SELECT channel_id FROM source_channels WHERE source=?') : null
    const queued=db.prepare('SELECT q.state FROM sources s JOIN queue q ON q.sha256=s.sha256 WHERE s.source=?')
    return jobs.map(job=>{
      const source='youtube:'+job.id
      const row=queued.get(source)
      if (!row) return job
      if (binding?.get(source)?.channel_id !== job.channelId)
        return {...job,state:'needs_reconcile',detail:'本地成品缺少匹配的来源频道记录'}
      return {...job,state:row.state,queueState:row.state}
    })
  } finally {db.close()}
}

function recordJob(db,partner,kind,entry,selection,eligible) {
  const existing = db.prepare('SELECT channel FROM jobs WHERE id=?').get(entry.id)
  if (existing && existing.channel !== partner.id) throw Error('同一视频 ID 出现两个频道身份')
  db.prepare(`INSERT INTO jobs VALUES(?,?,?,?,?,?,?)
    ON CONFLICT(id) DO UPDATE SET title=excluded.title,
      eligible=CASE WHEN excluded.selection='manual' THEN 1 ELSE jobs.eligible END,
      selection=CASE WHEN excluded.selection='manual' THEN 'manual' ELSE jobs.selection END`)
    .run(entry.id,partner.id,kind,entry.title,selection,Number(eligible),new Date().toISOString())
  return !existing
}

export function selectPartner(home,name,kind,id,loader=liveDirectory) {
  if (readWorkbenchConfig(home)) throw Error('当前由工作台管理，请在教练的 YouTube 采集设置中选择历史作品')
  const p=target(name,kind)
  if (!validId.test(id || '')) throw Error('作品 ID 无效')
  const existing=readPartnerJob(home,id)
  if (existing?.selection==='manual' && existing.channelId===p.id && existing.kind===kind) {
    const [current]=withQueueProgress(home,[existing])
    if (current.queueState || current.state==='needs_reconcile') return current
  }
  const stop = page => page.some(e=>e.id===id)
  const list = directory(loader,p,kind,stop)
  const entry = list.entries.find(e=>e.id===id)
  if (!entry) throw Error(list.hasMore?'达到翻页上限，尚未核实此视频':'未在该频道的可选作品中找到此视频')
  const selected=withDb(home,true,db=>transaction(db,()=>{
    recordJob(db,p,kind,entry,'manual',true)
    return decode(db.prepare('SELECT * FROM jobs WHERE id=?').get(id))
  }))
  return withQueueProgress(home,[selected])[0]
}

export function discoveredPartnerJobs(home) {
  return withDb(home,false,db=>db?db.prepare("SELECT * FROM jobs WHERE selection='new' ORDER BY created,id").all().map(decode):[])
}

function scope(db,p,kind) {
  return db?.prepare('SELECT * FROM scopes WHERE channel=? AND kind=?').get(p.id,kind) ||
    {channel:p.id,kind,enabled:0,grant_new:0,revision:0,frontier:'[]',checked:null}
}

function stateOf(home,p) {
  return withDb(home,false,db=>kinds.map(k=>scope(db,p,k)))
}

function guard(db,p,s) {
  if (scope(db,p,s.kind).revision !== s.revision) throw Error('另一轮检查已更新本频道，稍后重试')
}

function remember(db,p,kind,entries) {
  const insert=db.prepare('INSERT OR IGNORE INTO seen VALUES(?,?,?)')
  const updateTitle=db.prepare('UPDATE jobs SET title=? WHERE channel=? AND id=? AND title<>?')
  for (const e of entries) {
    insert.run(p.id,kind,e.id)
    updateTitle.run(e.title,p.id,e.id,e.title)
  }
}

function head(entries) { return JSON.stringify(entries.slice(0,30).map(e=>e.id)) }

export function configurePartner(home,name,mode,authorizeNew=false,loader=liveDirectory) {
  if (readWorkbenchConfig(home)) throw Error('当前由工作台管理，请在教练的 YouTube 采集设置中更新栏目')
  const p=target(name)
  if (!['off','videos','shorts','both'].includes(mode) || typeof authorizeNew!=='boolean' || (mode==='off'&&authorizeNew))
    throw Error('采集范围为 videos、shorts、both 或 off')
  const before=stateOf(home,p)
  const changes=[]
  for(const s of before) {
    const enabled=Number(mode==='both'||mode===s.kind)
    const grant=Number(Boolean(enabled && authorizeNew))
    if(enabled===s.enabled && grant===s.grant_new) continue
    // Establish a complete baseline before enabling a new tab or expanding
    // rights. Interrupted reads leave the previous configuration untouched.
    let list
    if(enabled && (!s.enabled || (grant && !s.grant_new))) {
      list=directory(loader,p,s.kind)
      if(list.hasMore) throw Error('首轮目录未读全，未启用本次配置')
    }
    changes.push({s,enabled,grant,list})
  }
  withDb(home,true,db=>transaction(db,()=>{
    for(const s of before) guard(db,p,s)
    for(const {s,enabled,grant,list} of changes) {
      if(list) remember(db,p,s.kind,list.entries)
      if (!grant) db.prepare("UPDATE jobs SET eligible=0 WHERE channel=? AND kind=? AND selection='new'").run(p.id,s.kind)
      db.prepare('INSERT OR REPLACE INTO scopes VALUES(?,?,?,?,?,?,?)').run(p.id,s.kind,enabled,grant,
        s.revision+1,list?head(list.entries):s.frontier,list?new Date().toISOString():s.checked)
    }
  }))
  return status(home)
}

function scanKind(home,p,s,loader) {
  const anchors=new Set(JSON.parse(s.frontier))
  const stop=page=>page.some(e=>anchors.has(e.id))
  const list=directory(loader,p,s.kind,stop)
  const boundary=list.entries.findLastIndex(e=>anchors.has(e.id))
  if(anchors.size && boundary<0) throw Error('旧边界不可见，保留检查点；请核对后重新建立基线')
  if(!anchors.size && list.hasMore) throw Error('无法确认空基线之后的分页范围')
  const prefix=boundary<0 ? list.entries : list.entries.slice(0,boundary)
  return withDb(home,true,db=>transaction(db,()=>{
    guard(db,p,s)
    let added=0
    const known=db.prepare('SELECT 1 FROM seen WHERE channel=? AND kind=? AND id=?')
    for(const e of [...prefix].reverse()) {
      if(known.get(p.id,s.kind,e.id)) continue
      if (recordJob(db,p,s.kind,e,'new',Boolean(s.grant_new))) added++
    }
    remember(db,p,s.kind,list.entries)
    db.prepare('UPDATE scopes SET frontier=?, revision=revision+1, checked=? WHERE channel=? AND kind=?')
      .run(head(list.entries),new Date().toISOString(),p.id,s.kind)
    return {channelId:p.id,kind:s.kind,added}
  }))
}

export function scanPartners(home=defaultHome,loader=liveDirectory,channels=Object.values(partners)) {
  const results=[],errors=[]
  for(const p of channels) {
    for(const s of stateOf(home,p).filter(s=>s.enabled)) {
      try { results.push(scanKind(home,p,s,loader)) }
      catch(e) { errors.push({channelId:p.id,kind:s.kind,error:e.message}) }
    }
  }
  return {results,errors}
}

function status(home) {
  const binding=readWorkbenchConfig(home)
  if (binding) return withDb(home,false,db=>{
    const present=db?.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='cloud_status'").get()
    const row=present&&db.prepare('SELECT snapshot FROM cloud_status WHERE k=?').get(cloudBindingKey(binding))
    return row?JSON.parse(row.snapshot):{channels:[],jobs:[],managed:true,checked:null}
  })
  const channels=Object.entries(partners).map(([name,p])=>({name,channelId:p.id,title:p.title,url:p.url,
    scopes:stateOf(home,p).map(s=>({kind:s.kind,enabled:Boolean(s.enabled),authorizedNew:Boolean(s.grant_new),checked:s.checked}))}))
  const jobs=withDb(home,false,db=>db?db.prepare('SELECT * FROM jobs ORDER BY created,id').all().map(decode):[])
  return {channels,jobs:withQueueProgress(home,jobs)}
}

if(process.argv[1] && path.resolve(process.argv[1])===script) {
  try{
    const [cmd='status',...args]=process.argv.slice(2)
    let result
    if(cmd==='status' && !args.length) result=status(defaultHome)
    else if(cmd==='scan' && !args.length) { result=scanPartners(); if(result.errors.length) process.exitCode=1 }
    else if(cmd==='select' && args.length===3) result=selectPartner(defaultHome,...args)
    else if(cmd==='catalog' && args.length>=2 && args.length<=4)
      result=catalogPartner(args[0],args[1],args[2],args[3]===undefined?1:Number(args[3]))
    else if(cmd==='configure' && (args.length===2 || (args.length===3 && args[2]==='--authorized-new')))
      result=configurePartner(defaultHome,args[0],args[1],args.length===3)
    else throw Error('使用 status / scan / catalog <频道> <栏目> [latest|popular] [页数] / select <频道> <栏目> <已授权视频ID> / configure <频道> <videos|shorts|both|off> [--authorized-new]')
    console.log(JSON.stringify(result,null,2))
  }catch(e){console.error(e.message);process.exitCode=1}
}
