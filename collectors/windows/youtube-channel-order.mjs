import fs from 'node:fs'
import path from 'node:path'
import {randomUUID} from 'node:crypto'
import {DatabaseSync} from 'node:sqlite'
import {channelById,cloudBindingKey,openOrderedChannel} from './partner-channels.mjs'

const kinds=['videos','shorts']
export function openRotation(home,config,{preview=false}={}) {
  const file=path.join(home,'youtube-channel-order.sqlite')
  const db=new DatabaseSync(preview&&!fs.existsSync(file)?':memory:':file,{readOnly:preview&&fs.existsSync(file)})
  const key=cloudBindingKey(config),owner=randomUUID()
  let cursorKey=key
  const useExisting=preview&&fs.existsSync(file)
  db.exec('PRAGMA busy_timeout=8000')
  if(!useExisting)db.exec(`CREATE TABLE IF NOT EXISTS leases (binding TEXT PRIMARY KEY,owner TEXT,until_ms INTEGER);
    CREATE TABLE IF NOT EXISTS turns (binding TEXT,channel TEXT,seq INTEGER,kind TEXT,PRIMARY KEY(binding,channel));
    CREATE TABLE IF NOT EXISTS proofs (binding TEXT,channel TEXT,kind TEXT,id TEXT,PRIMARY KEY(binding,channel,kind,id));
    CREATE TABLE IF NOT EXISTS retries (binding TEXT,channel TEXT,kind TEXT,epoch INTEGER,id TEXT,retry_ms INTEGER,
      PRIMARY KEY(binding,channel,kind,epoch,id));
    CREATE TABLE IF NOT EXISTS displaced (binding TEXT,channel TEXT,kind TEXT,epoch INTEGER,id TEXT,seq INTEGER,
      PRIMARY KEY(binding,channel,kind,epoch,id));
    CREATE TABLE IF NOT EXISTS exhausted (binding TEXT,channel TEXT,revision INTEGER,run_id TEXT,PRIMARY KEY(binding,channel));
    CREATE TABLE IF NOT EXISTS scope_checks (binding TEXT,survey TEXT,channel TEXT,checked_at INTEGER,PRIMARY KEY(binding,survey,channel));
    CREATE TABLE IF NOT EXISTS outside_grants (binding TEXT,survey TEXT,channel TEXT,kind TEXT,id TEXT,observed_new INTEGER,checked_at INTEGER,
      PRIMARY KEY(binding,channel,kind,id));
    CREATE TABLE IF NOT EXISTS pages (binding TEXT,channel TEXT,kind TEXT,epoch INTEGER,page TEXT,
      PRIMARY KEY(binding,channel,kind,epoch));`)
  function renew(){
    if(preview)return
    const result=db.prepare('UPDATE leases SET until_ms=? WHERE binding=? AND owner=?').run(Date.now()+180000,key,owner)
    if(!result.changes)throw Error('本次频道轮转已由另一个采集进程接管')
  }
  return {
    acquire(){
      if(preview)return true
      const acquired=Boolean(db.prepare(`INSERT INTO leases VALUES(?,?,?) ON CONFLICT(binding) DO UPDATE SET
        owner=excluded.owner,until_ms=excluded.until_ms WHERE leases.until_ms<=?`).run(key,owner,Date.now()+180000,Date.now()).changes)
      if(acquired){
        const cutoff=Date.now()-7*86400000
        db.prepare('DELETE FROM scope_checks WHERE binding=? AND checked_at<?').run(key,cutoff)
        db.prepare('DELETE FROM outside_grants WHERE binding=? AND checked_at<?').run(key,cutoff)
      }
      return acquired
    }, renew,
    useEligibleCursor(){cursorKey=JSON.stringify([key,'eligibleScopes'])},
    checkedChannels(survey){
      return new Set(db.prepare('SELECT channel FROM scope_checks WHERE binding=? AND survey=?').all(key,survey).map(r=>r.channel))
    },
    markChannelChecked(survey,channel){
      db.prepare('INSERT OR REPLACE INTO scope_checks VALUES(?,?,?,?)').run(key,survey,channel,Date.now())
    },
    outsideGrant(survey,item,observedNew){
      return !!db.prepare('SELECT 1 FROM outside_grants WHERE binding=? AND survey=? AND channel=? AND kind=? AND id=? AND observed_new=?')
        .get(key,survey,item.channelId,item.kind,item.id,Number(observedNew))
    },
    markOutsideGrant(survey,item,observedNew){
      db.prepare('INSERT OR REPLACE INTO outside_grants VALUES(?,?,?,?,?,?,?)')
        .run(key,survey,item.channelId,item.kind,item.id,Number(observedNew),Date.now())
    },
    remember(item){
      if(!preview)db.prepare('INSERT OR IGNORE INTO proofs VALUES(?,?,?,?)').run(key,item.channelId,item.kind,item.id)
    },
    retries(channel,kind,epoch){
      return new Map(db.prepare('SELECT id,retry_ms FROM retries WHERE binding=? AND channel=? AND kind=? AND epoch=? ORDER BY rowid')
        .all(cursorKey,channel,kind,epoch).map(r=>[r.id,r.retry_ms]))
    },
    *displaced(channel,kind,epoch){
      const stmt=db.prepare('SELECT id,seq FROM displaced WHERE binding=? AND channel=? AND kind=? AND epoch=? AND seq<? ORDER BY seq DESC LIMIT 64')
      let before=Number.MAX_SAFE_INTEGER
      for(;;){
        const rows=stmt.all(cursorKey,channel,kind,epoch,before)
        if(!rows.length)return
        yield* rows
        before=rows.at(-1).seq
      }
    },
    keepDisplaced(channel,kind,epoch,ids){
      if(preview||!ids.length)return
      const add=db.prepare(`INSERT OR IGNORE INTO displaced SELECT ?,?,?,?,?,COALESCE(MAX(seq),0)+1
        FROM displaced WHERE binding=? AND channel=? AND kind=? AND epoch=?`)
      for(const id of [...ids].reverse())add.run(cursorKey,channel,kind,epoch,id,cursorKey,channel,kind,epoch)
    },
    forgetDisplaced(item,epoch){
      db.prepare('DELETE FROM displaced WHERE binding=? AND channel=? AND kind=? AND epoch=? AND id=?')
        .run(cursorKey,item.channelId,item.kind,epoch,item.id)
    },
    resetDisplaced(channel,kind,epoch){
      if(!preview)db.prepare('DELETE FROM displaced WHERE binding=? AND channel=? AND kind=? AND epoch=?')
        .run(cursorKey,channel,kind,epoch)
    },
    defer(item,epoch){
      db.prepare('INSERT OR REPLACE INTO retries VALUES(?,?,?,?,?,?)').run(cursorKey,item.channelId,item.kind,epoch,item.id,Date.now()+900000)
    },
    resolved(item,epoch){
      db.prepare('DELETE FROM retries WHERE binding=? AND channel=? AND kind=? AND epoch=? AND id=?')
        .run(cursorKey,item.channelId,item.kind,epoch,item.id)
    },
    markExhausted(channel,run,configs){
      db.prepare('INSERT OR REPLACE INTO exhausted VALUES(?,?,?,?)').run(key,channel.channelId,channel.revision,run)
      const marked=new Map(db.prepare('SELECT channel,revision FROM exhausted WHERE binding=? AND run_id=?')
        .all(key,run).map(r=>[r.channel,r.revision]))
      return [...configs.values()].filter(c=>kinds.some(k=>c.scopes[k])).every(c=>marked.get(c.channelId)===c.revision)
    },
    pick(configs){
      const turns=new Map(db.prepare('SELECT channel,seq,kind FROM turns WHERE binding=?').all(key).map(s=>[s.channel,s]))
      const channels=[...configs.values()].filter(c=>kinds.some(k=>c.scopes[k]))
      channels.sort((a,b)=>(turns.get(a.channelId)?.seq||0)-(turns.get(b.channelId)?.seq||0)||a.channelId.localeCompare(b.channelId))
      if(!channels.length)return null
      const channel=channels[0],prior=turns.get(channel.channelId)
      const order=kinds.filter(k=>channel.scopes[k])
      if(order.length===2&&prior?.kind===order[0])order.reverse()
      return {channel,order}
    },
    arrange(channel,kind){
      if(preview)return
      renew()
      db.prepare('DELETE FROM exhausted WHERE binding=? AND channel=?').run(key,channel)
      db.prepare(`INSERT OR REPLACE INTO turns SELECT ?,?,COALESCE(MAX(seq),0)+1,? FROM turns WHERE binding=?`).run(key,channel,kind,key)
    },
    load(channel,kind,epoch){
      const row=db.prepare('SELECT page FROM pages WHERE binding=? AND channel=? AND kind=? AND epoch=?').get(cursorKey,channel,kind,epoch)
      return row?JSON.parse(row.page):null
    },
    save(channel,kind,epoch,state){
      if(preview)return
      renew()
      db.prepare('INSERT OR REPLACE INTO pages VALUES(?,?,?,?,?)').run(cursorKey,channel,kind,epoch,JSON.stringify(state))
    },
    close(){
      try{if(!preview)db.prepare('DELETE FROM leases WHERE binding=? AND owner=?').run(key,owner)}
      finally{db.close()}
    }
  }
}

export function observedInChannel(home,config,task){
  const file=path.join(home,'youtube-channel-order.sqlite')
  if(!fs.existsSync(file))return false
  const db=new DatabaseSync(file,{readOnly:true})
  try{return !!db.prepare('SELECT 1 FROM proofs WHERE binding=? AND channel=? AND kind=? AND id=?')
    .get(cloudBindingKey(config),task.channelId,task.kind,task.sourceVideoId)}
  finally{db.close()}
}

// Always revisit the current head. The checkpoint retains the current history
// page as well as its continuation, so a crash or failed submission can't skip
// the uncommitted remainder of a page.
export function* orderedEntries(rotation,channel,kind,{open=openOrderedChannel,maxPages=8,stop=()=>false,restartKey}={}) {
  const epoch=channel.scopeEpoch[kind],cid=channel.channelId
  const read=open(channelById(cid),kind)
  const idsFor=page=>{
    if(page.channelId!==cid||page.kind!==kind||!Array.isArray(page.entries)||Boolean(page.continuation)!==page.hasMore)
      throw Error('无法核实频道分页')
    return page.entries.map(e=>e.id)
  }
  const head=read(null)
  const ids=idsFor(head)
  const tokens=new Set(),seen=new Set()
  const stored=rotation.load(cid,kind,epoch)
  const previously=stored?.restartKey===restartKey?stored:null
  const sameHead=previously&&JSON.stringify(ids)===JSON.stringify(previously.head)
  const previousHead=previously?.head||[]
  const start=ids.indexOf(previousHead[0])
  const overlap=start<0?[]:ids.slice(start)
  const shifted=!sameHead&&overlap.length>0&&overlap.every((id,i)=>previousHead[i]===id)
  const displaced=shifted?previousHead.slice(overlap.length):[]
  let state=sameHead||shifted?{...previously,head:ids}:{head:ids,pending:[],next:head.continuation||null}
  const save=()=>rotation.save(cid,kind,epoch,{...state,restartKey})
  if(!sameHead){
    // Persist before advancing the head. A crash can replay these inserts,
    // never lose videos that an upload displaced from the first page.
    if(stored&&!shifted)rotation.resetDisplaced(cid,kind,epoch)
    rotation.keepDisplaced(cid,kind,epoch,displaced)
    save()
  }
  function* visit(list) {
    for(const id of list) {
      if(!/^[\w-]{11}$/.test(id))throw Error('目录作品编号无效')
      if(seen.has(id))continue
      seen.add(id)
      yield {id,channelId:cid,kind,url:'https://www.youtube.com/watch?v='+id}
    }
  }
  yield* visit(ids)
  yield* visit(displaced)
  if(sameHead||shifted)for(const row of rotation.displaced(cid,kind,epoch))yield* visit([row.id])
  yield* visit(state.pending)
  for(let n=0;state.next;n++){
    if(n>=maxPages||stop())return false
    const token=state.next.continuationCommand?.token
    if(!token||tokens.has(token))throw Error('频道目录分页游标无效或重复')
    tokens.add(token)
    let page
    try{page=read(state.next)}
    catch(error){
      // Old continuations may expire. Replay from a fresh head on the next
      // turn; the intake ledger will skip previously submitted videos.
      state={head:ids,pending:[],next:head.continuation||null};save()
      throw error
    }
    state={head:ids,pending:idsFor(page),next:page.continuation||null};save()
    yield* visit(state.pending)
  }
  return true
}
