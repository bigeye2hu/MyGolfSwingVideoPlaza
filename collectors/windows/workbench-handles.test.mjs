import './test-environment.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {resolveYouTubeHandle,syncYouTubeHandles} from './workbench-handles.mjs'

const site='https://www.youtube.com',id='UC'+'A'.repeat(22),orgId='test'
const handle='@教学·GOLF',sourceUrl=new URL('/'+handle,site).href
const job={coachId:'coach',handle,sourceUrl,jobKey:'a'.repeat(32)}
const identity={channelId:id,channelUrl:site+'/channel/'+id,verifiedHandle:handle}
const html=info=>'<script>var ytInitialData='+JSON.stringify({metadata:{channelMetadataRenderer:info}})+'</script>'
const meta={externalId:id,channelUrl:identity.channelUrl,vanityChannelUrl:'http://www.youtube.com/'+handle}
test('matches the handle and canonical ID on both official HTTPS video tabs, with encoded handles and http vanity metadata',()=>{
  const reads=[]
  const resolve=(first,second)=>resolveYouTubeHandle(handle,{proxyFor:()=>'',request:url=>{
    reads.push(url)
    if(url===sourceUrl+'/videos?hl=en')return html(first)
    assert.equal(url,identity.channelUrl+'/videos?hl=en');return html(second)
  }})
  assert.deepEqual(resolve(meta,meta),identity)
  assert.deepEqual(reads,[sourceUrl+'/videos?hl=en',identity.channelUrl+'/videos?hl=en'])
  for(const override of [{vanityChannelUrl:'https://www.youtube.com.fake.invalid/'+handle},
    {vanityChannelUrl:'https://www.youtube.com/@different'}, {channelUrl:site+'/channel/UC'+'Z'.repeat(22)},
    {externalId:'a title instead of a UC identity'}]){
    assert.throws(()=>resolve({...meta,...override},meta))
  }
  assert.throws(()=>resolve(meta,{...meta,externalId:'UC'+'B'.repeat(22),channelUrl:site+'/channel/UC'+'B'.repeat(22)}))
  assert.throws(()=>resolve(meta,{...meta,vanityChannelUrl:undefined}))
})
function fixture(t){
  const home=fs.mkdtempSync(path.join(os.tmpdir(),'plaza-handle-'))
  t.after(()=>fs.rmSync(home,{recursive:true,force:true}))
  return {home,config:{orgId,bindingId:'test-binding'},now:()=>1000,isPaused:()=>false}
}
test('persists the next coach before a failing lookup, retries later, and resolves only the exact listed job',async t=>{
  const f=fixture(t),next={...job,coachId:'next',jobKey:'b'.repeat(32)}
  const lookedUp=[],saved=[]
  let now=1000
  const opts={...f,now:()=>now,resolve:()=>{lookedUp.push(true);if(lookedUp.length===1)throw Error('offline');return identity},
    call:async(name,p)=>{
      if(name==='ListYouTubeHandleJobs'){
        assert.equal(p.limit,20)
        return {orgId,success:true,jobs:p.after?([next]):([job]),nextAfter:p.after?'':'next'}
      }
      assert.equal(name,'ResolveYouTubeHandle');saved.push(p)
      return {orgId,success:true,coachId:p.coachId,channelId:id,resolved:true}
    }}
  await assert.rejects(syncYouTubeHandles(opts),/offline/)
  assert.equal((await syncYouTubeHandles(opts)).coachId,'next')
  assert.deepEqual(saved[0],{orgId,...next,...identity})
  assert.deepEqual(await syncYouTubeHandles(opts),{resolved:false})
  now+=16*60000
  assert.equal((await syncYouTubeHandles(opts)).coachId,'coach')
})
test('skips legacy services and invalid sources, stops at pause, and rejects wrong-org lists without writing',async t=>{
  const f=fixture(t),page={orgId,success:true,jobs:[job],nextAfter:''}
  const never=()=>assert.fail('must not write')
  const disabled=async()=>{throw Object.assign(Error('unavailable'),{code:'YOUTUBE_HANDLE_UNSUPPORTED'})}
  assert.deepEqual(await syncYouTubeHandles({...f,call:disabled,resolve:never}),{supported:false})
  assert.deepEqual(await syncYouTubeHandles({...f,isPaused:()=>true,call:never}),{paused:true})
  await assert.rejects(syncYouTubeHandles({...f,resolve:never,call:async()=>({...page,orgId:'other'})}),/归属|列表/)
  const bad={...job,sourceUrl:'https://example.invalid/'+job.handle}
  assert.deepEqual(await syncYouTubeHandles({...f,resolve:never,call:async()=>({...page,jobs:[bad]})}),{resolved:false})
  let paused=false
  assert.deepEqual(await syncYouTubeHandles({...f,call:async name=>{
    assert.equal(name,'ListYouTubeHandleJobs');return page
  },resolve:()=>{paused=true;return identity},isPaused:()=>paused}),{paused:true})
})

test('a page of broken handles cannot starve its last coach when retries expire between polls',async t=>{
  const f=fixture(t),all=Array.from({length:7},(_,i)=>{
    const handle='@test'+i
    return {...job,handle,sourceUrl:site+'/'+handle,coachId:String(i),jobKey:String(i).padStart(32,'0')}
  })
  const seen=[]
  let clock=1000
  const opts={...f,now:()=>clock,
    call:async(name,p)=>name==='ListYouTubeHandleJobs'?{orgId,success:true,jobs:all,nextAfter:''}:
      {orgId,success:true,coachId:p.coachId,channelId:id,resolved:true},
    resolve:h=>{seen.push(h);if(h!==all.at(-1).handle)throw Error('unavailable');return {...identity,verifiedHandle:h}}}
  for(let i=0;i<all.length-1;i++){await assert.rejects(syncYouTubeHandles(opts),/unavailable/);clock+=5*60000}
  assert.equal((await syncYouTubeHandles(opts)).resolved,true)
  assert.deepEqual(seen,all.map(j=>j.handle))
})
