import './test-environment.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import {step,releaseAttempt,pendingCatalog} from './sandbox-worker.mjs'
import {partnerMediaJobs} from './partner-media.mjs'
import {partners} from './partner-channels.mjs'

test('eligible partner work uses one journal identity per verified source and never borrows another channel',()=>{
  const id='idOfVideo01'
  const p=partners.fixtureB
  const row={id,title:'Public FixtureB video',url:'https://www.youtube.com/watch?v='+id,channelId:p.id,
    channelUrl:p.url,kind:'videos',selection:'manual',state:'awaiting_doremitech',eligible:true}
  const catalog=partnerMediaJobs('',[row])
  const local={source_ids:[],source_channels:{}}
  const pending=pendingCatalog(null,catalog,local,{})
  const f=fixture()
  f.input.pending=pending
  f.input.perform=(received,action,owner)=>{
    assert.equal(received,id);assert.equal(action,'paste');assert.equal(owner,p.id)
    return {state:'submitted'}
  }
  assert.equal(f.scan().state,'submitted')
  assert.equal(f.durable()[id].channelId,p.id)
  f.see({state:'complete',filename:'from guest.mp4'})
  f.input.enroll=(received,file,owner)=>{
    assert.equal(received,id); assert.equal(file,'from guest.mp4'); assert.equal(owner,p.id)
  }
  assert.equal(f.scan().state,'waiting_local_check')
  assert.throws(()=>partnerMediaJobs('',[{...row,eligible:false}]),/授权/)
  assert.throws(()=>partnerMediaJobs('',[{...row,channelUrl:partners.fixtureA.url}]),/授权/)
  assert.throws(()=>pendingCatalog(null,catalog,{source_ids:['youtube:'+id],source_channels:{}},{}),/频道/)
  assert.throws(()=>pendingCatalog(null,catalog,local,{[id]:{phase:'enrolled'}}),/频道/)
  assert.throws(()=>pendingCatalog(null,catalog,{source_ids:[],source_channels:{['youtube:'+id]:partners.fixtureA.id}},{}),/频道/)
})

function fixture() {
  const first = 'idOfVideo01'
  const second = 'idOfVideo02'
  let durable = {}, view = {state:'ready'}
  const clicks = [], files = []
  const input = {
    pending:[first,second].map(id => ({id, url:'https://www.youtube.com/watch?v=' + id, state:'awaiting_doremitech'})),
    binding:{sandboxId:'s1', marker:'m1'}, accepted:new Set(), isPaused:()=>false, isLive:()=>true,
    inspect:()=>view, perform:(id,action)=>{
      clicks.push({id,action})
      view = {state:'awaiting_client'}
      return {state:action === 'paste' ? 'submitted' : 'download_requested'}
    },
    enroll:(id,filename)=>files.push({id,filename}),
  }
  return {first, second, input, files, clicks, see:x=>{view=x}, durable:()=>durable,
    scan:()=>{ const journal=structuredClone(durable); return step({...input,journal,persist:()=>{durable=structuredClone(journal)}}) }}
}

test('run one guest job at a time, confirm once, import real-filename result and continue', ()=>{
  const f=fixture()
  assert.equal(f.scan().state,'submitted')
  assert.equal(f.scan().state,'awaiting_client')
  f.see({state:'choice'})
  assert.equal(f.scan().state,'download_requested')
  assert.equal(f.scan().state,'awaiting_client')
  f.see({state:'downloading'})
  assert.equal(f.scan().state,'downloading')
  f.see({state:'complete',filename:'From Doremitech.mp4'})
  assert.equal(f.scan().state,'waiting_local_check')
  assert.deepEqual(f.files,[{id:f.first,filename:'From Doremitech.mp4'}])
  f.see({state:'ready'})
  assert.equal(f.scan().activeId,f.second)
  assert.deepEqual(f.clicks,[{id:f.first,action:'paste'},{id:f.first,action:'confirm'},{id:f.second,action:'paste'}])
})

test('uncertain click: do not repeat, do not retarget another instance, and report prolonged ambiguity', ()=>{
  const f=fixture()
  f.input.perform=id=>{if(id===f.first)throw Error('lost acknowledgment');return {state:'submitted'}}
  assert.throws(f.scan,/lost acknowledgment/)
  assert.equal(f.durable()[f.first].phase,'paste_intent')
  f.see({state:'awaiting_client'})
  assert.equal(f.scan().state,'awaiting_client')
  f.durable()[f.first].since-=16*60000
  assert.equal(f.scan().state,'needs_reconcile')
  f.see({state:'ready'})
  assert.equal(f.scan().activeId,f.second)
  f.input.binding={sandboxId:'new',marker:'m2'}
  assert.equal(f.scan().state,'needs_reconcile')
})

test('an old confirm intent cannot starve ten later tasks, including after a restart',()=>{
  const f=fixture()
  const pending=[f.first,...Array.from({length:10},(_,i)=>'fixture'+String(i).padStart(4,'0'))]
  f.input.pending=pending.map(id=>({id,url:'https://www.youtube.com/watch?v='+id,state:'awaiting_doremitech'}))
  f.scan()
  f.see({state:'choice'})
  f.scan()
  const old=structuredClone(f.durable()[f.first])
  f.input.binding={sandboxId:'new',marker:'m2'}
  for (const id of pending.slice(1)) {
    f.see({state:'ready'})
    const next=f.scan()
    assert.equal(next.activeId,id)
    assert.equal(next.state,'submitted')
    assert.deepEqual(next.blocked.map(row=>row.id),[f.first])
    assert.deepEqual(f.durable()[f.first],old)
    f.see({state:'complete',filename:id+'.mp4'})
    f.scan()
    f.input.accepted.add('youtube:'+id)
  }
  assert.equal(f.scan().state,'needs_reconcile')
  assert.equal(f.clicks.filter(c=>c.id===f.first).length,2)
  assert.deepEqual(f.files.map(f=>f.id),pending.slice(1))
})

test('a blocked intent does not override guest safety checks or an active download',()=>{
  const f=fixture()
  f.scan()
  f.input.binding={sandboxId:'new',marker:'m2'}
  f.see({state:'waiting_other_job'})
  assert.equal(f.scan().state,'waiting_other_job')
  assert.equal(f.clicks.length,1)
  f.see({state:'ready'})
  assert.equal(f.scan().activeId,f.second)
  f.see({state:'downloading'})
  assert.equal(f.scan().activeId,f.second)
  assert.equal(f.clicks.length,2)
})

test('paused, unbound, unauthorized, already enrolled and ambiguous windows do not submit', ()=>{
  const f=fixture()
  f.input.isPaused=()=>true
  assert.equal(f.scan().state,'paused')
  f.input.isPaused=()=>false
  const binding=f.input.binding
  f.input.binding=null
  assert.equal(f.scan().state,'waiting_sandbox')
  f.input.binding=binding
  f.input.accepted.add('youtube:'+f.first)
  f.see({state:'waiting_window'})
  assert.equal(f.scan().activeId,f.second)
  f.input.pending[1].url='https://another.site/watch?v='+f.second
  assert.equal(f.scan().state,'idle')
  assert.deepEqual(f.clicks,[])
})

test('retry definite no-click and reconcile completed source after lost acknowledgments', ()=>{
  const f=fixture()
  f.input.perform=()=>({state:'not_clicked',detail:'window changed'})
  assert.equal(f.scan().state,'not_clicked')
  assert.equal(f.durable()[f.first],undefined)
  f.input.perform=()=>{throw Error('crash')}
  assert.throws(f.scan,/crash/)
  f.see({state:'complete',filename:'verified.mp4'})
  assert.equal(f.scan().state,'waiting_local_check')
  assert.equal(f.files.length,1)
})

test('missing bound sandbox after shutdown waits without touching the guest or replaying an intent', ()=>{
  const f=fixture()
  assert.equal(f.scan().state,'submitted')
  const saved=structuredClone(f.durable())
  f.input.isLive=binding=>{assert.equal(binding.sandboxId,'s1'); return false}
  f.input.inspect=()=>assert.fail('worker contacted missing guest')
  const result=f.scan()
  assert.equal(result.state,'waiting_sandbox')
  assert.equal(result.activeId,f.first)
  assert.match(result.detail,/node station\.mjs sandbox/)
  assert.deepEqual(f.durable(),saved)
  assert.equal(f.clicks.length,1)
})

test('explicit retry checks old instance lifetime and refuses ambiguous same-instance tasks', ()=>{
  let cleared=0
  const opts={id:'idOfVideo01',accepted:false,binding:{sandboxId:'new',marker:'m2'},job:{binding:'old/m1',phase:'paste_intent'},
    liveIds:['old','new'],inspect:()=>({state:'ready'}),reconcile:()=>({state:'downloading'}),clear:()=>cleared++}
  assert.throws(()=>releaseAttempt(opts),/原沙盒仍在运行/)
  assert.equal(releaseAttempt({...opts,liveIds:['new']}).state,'retry_on_next_scan')
  const same={...opts,binding:{sandboxId:'old',marker:'m1'}}
  assert.throws(()=>releaseAttempt(same),/checked-empty/)
  assert.throws(()=>releaseAttempt({...same,manual:true}),/downloading/)
  assert.equal(releaseAttempt({...same,manual:true,reconcile:()=>({state:'released'})}).state,'retry_on_next_scan')
  assert.equal(releaseAttempt({...same,accepted:true}).state,'already_enrolled')
  let filename
  assert.equal(releaseAttempt({...same,manual:true,reconcile:()=>({state:'complete',filename:'a.mp4'}),
    adopt:name=>{filename=name}}).state,'waiting_local_check')
  assert.equal(filename,'a.mp4')
  assert.equal(cleared,2)
})
