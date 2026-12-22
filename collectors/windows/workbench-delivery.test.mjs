import './test-environment.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import {createHash} from 'node:crypto'
import {deliveryDb,deliveryStatus,deliverOne,reconcileFileId,takeDeliveryTurn} from './workbench-delivery.mjs'

function setup(t) {
  const home=fs.mkdtempSync(path.join(os.tmpdir(),'huibei-delivery-'))
  t.after(()=>fs.rmSync(home,{recursive:true,force:true}))
  const bytes=Buffer.from('synthetic file for isolated transport test')
  const localPath=path.join(home,'sample.mp4')
  fs.writeFileSync(localPath,bytes)
  const config={orgId:'test-org',origin:'https://fixture.invalid'}
  const task={sourceVideoId:'11111111111',channelId:'UC0000000000000000000000',coachId:'fixture',kind:'videos',state:'authorized',categoryId:'fixture-child'}
  const media={localPath,sourcePlatform:'youtube',videoId:task.sourceVideoId,channelId:task.channelId,kind:task.kind,
    title:'test',bytes:bytes.length,sha256:createHash('sha256').update(bytes).digest('hex'),seconds:10}
  const grant={success:true,authorized:true,...task,orgId:config.orgId,sourceContext:'synthetic-context'}
  const state={offline:false,loseResponse:false,uploads:0,commits:0,video:null}
  const call=async(name,body)=>{
    if (state.offline) throw Object.assign(Error('offline'),{code:'NETWORK_OFFLINE'})
    if (name==='GetYouTubeDraft') return {...grant,video:state.video}
    if (name==='GetYouTubeUploadSignature') return {...grant,signature:'synthetic-signature'}
    assert.equal(name,'CommitYouTubeDraft')
    state.commits++
    state.video={...grant,sourcePlatform:'youtube',videoId:'private-one',vodFileId:body.vodFileId,
      workflowStatus:'pending_review',isAuthorized:false,sha256:body.sha256,bytes:body.bytes,seconds:body.seconds,
      mediaVerification:{status:'pending'}}
    if(state.loseResponse) throw Object.assign(Error('lost'),{code:'RESPONSE_LOST'})
    return {...grant,video:state.video}
  }
  const upload=async({beforeCommit,onReceipt})=>{state.uploads++;beforeCommit();onReceipt('vod-1')}
  return {home,config,task,media,grant,state,call,upload}
}

test('missing media does not monopolize subsequent delivery turns, including after restart',async t=>{
  const f=setup(t),next={...f.task,sourceVideoId:'22222222222'},both=[f.task,next]
  assert.equal(takeDeliveryTurn(f.home,f.config,both,()=>100),f.task)
  fs.unlinkSync(f.media.localPath)
  await assert.rejects(deliverOne(f))
  assert.equal(f.state.uploads,0)
  assert.equal(takeDeliveryTurn(f.home,f.config,both,()=>200),next)
  assert.equal(takeDeliveryTurn(f.home,f.config,both,()=>300),f.task)
})

test('an existing offline file is delivered after reconnect; a lost draft reply and readback reuse one VOD and draft',async t=>{
  const f=setup(t)
  f.state.offline=true
  await assert.rejects(deliverOne(f),{code:'NETWORK_OFFLINE'})
  assert.equal(f.state.uploads,0)
  f.state.offline=false;f.state.loseResponse=true
  await assert.rejects(deliverOne(f),{code:'RESPONSE_LOST'})
  assert.equal(deliveryStatus(f.home,f.config)[0].phase,'vod_received')
  f.task.state='draft_created'
  assert.equal((await deliverOne(f)).phase,'awaiting_cloud_check')
  f.state.video.mediaVerification.status='verified'
  assert.equal((await deliverOne(f)).phase,'verified')
  assert.equal((await deliverOne(f)).draft,'private-one')
  assert.deepEqual([f.state.uploads,f.state.commits,deliveryStatus(f.home,f.config).length],[1,1,1])
  assert.equal(deliveryStatus(f.home,f.config)[0].workflowStatus,'pending_review')
})

test('only a verified catalog publication can satisfy a public delivery readback',async t=>{
  const f=setup(t)
  assert.equal((await deliverOne(f)).phase,'awaiting_cloud_check')
  f.task.state='draft_created'
  Object.assign(f.state.video,{workflowStatus:'published',isAuthorized:true,publicationSource:'youtube_catalog'})
  f.state.video.mediaVerification.status='verified'
  await assert.rejects(deliverOne(f))
  assert.equal(deliveryStatus(f.home,f.config)[0].workflowStatus,'pending_review')
  f.task.selection='catalog'
  assert.equal((await deliverOne(f)).phase,'verified')
  assert.equal(deliveryStatus(f.home,f.config)[0].workflowStatus,'published')
  assert.equal(f.state.uploads,1)
})

test('a verified receipt from an older station keeps its unknown publication state and avoids another transfer',async t=>{
  const f=setup(t)
  await deliverOne(f)
  f.state.video.mediaVerification.status='verified'
  await deliverOne(f)
  const db=deliveryDb(f.home)
  try {db.exec('ALTER TABLE deliveries DROP COLUMN workflowStatus')} finally {db.close()}
  assert.equal(deliveryStatus(f.home,f.config)[0].workflowStatus,null)
  const receipt=await deliverOne({...f,call:()=>assert.fail('existing verified receipt')})
  assert.equal(receipt.phase,'verified')
  assert.equal(receipt.workflowStatus,null)
  assert.deepEqual([f.state.uploads,f.state.commits],[1,1])
})

test('SDK failures before finalization may retry, after finalization they wait for a source-bound VOD receipt',async t=>{
  const f=setup(t)
  await assert.rejects(deliverOne({...f,upload:async()=>{throw Error('offline before commit')}}))
  assert.equal(deliveryStatus(f.home,f.config)[0].phase,'uploading')
  await assert.rejects(deliverOne({...f,upload:async({beforeCommit})=>{beforeCommit();throw Error('unknown finalization')}}))
  assert.equal((await deliverOne(f)).phase,'committing')
  assert.equal(f.state.uploads,0)
  reconcileFileId(f.home,f.config,f.media.videoId,'mistyped-id')
  await assert.rejects(deliverOne({...f,call:async(name,body)=>{
    if(name==='CommitYouTubeDraft') throw Object.assign(Error('wrong receipt'),{code:'MEDIA_IDENTITY_MISMATCH'})
    return f.call(name,body)
  }}),{code:'MEDIA_IDENTITY_MISMATCH'})
  reconcileFileId(f.home,f.config,f.media.videoId,'confirmed-test-id')
  assert.equal((await deliverOne(f)).phase,'awaiting_cloud_check')
  assert.equal(f.state.video.vodFileId,'confirmed-test-id')
  assert.equal(f.state.uploads,0)
})

test('automatic VOD recovery reuses a lost finalization receipt after restart',async t=>{
  const f=setup(t)
  f.config.environment='production'
  f.grant.uploadRecoverySupported=true
  let time=Date.parse('2026-12-22T09:00:00Z'),lookups=0
  const opts={...f,now:()=>time,call:async(name,body)=>{
    if(name==='RecoverYouTubeUpload'){
      lookups++;assert.equal(body.sha256,f.media.sha256)
      return {...f.grant,recovery:{status:'found',fileId:'recovered-vod'}}
    }
    return f.call(name,body)
  }}
  await assert.rejects(deliverOne({...opts,upload:async({beforeCommit})=>{
    beforeCommit();throw Object.assign(Error('response lost'),{code:'VOD_COMMIT_TIMEOUT'})
  }}),{code:'VOD_COMMIT_TIMEOUT'})
  assert.equal(deliveryStatus(f.home,f.config)[0].problemCode,'VOD_COMMIT_TIMEOUT')
  assert.equal((await deliverOne(opts)).phase,'retry_wait')
  time+=5*60000
  assert.equal((await deliverOne(opts)).phase,'awaiting_cloud_check')
  assert.equal(f.state.video.vodFileId,'recovered-vod')
  assert.deepEqual([lookups,f.state.uploads,f.state.commits],[1,0,1])
})

test('an uncertain commit resumes only after two independent absent receipts and retries a transient outage with backoff',async t=>{
  const f=setup(t)
  f.config.environment='production'
  f.grant.uploadRecoverySupported=true
  let time=Date.parse('2026-12-22T09:00:00Z'),lookups=0
  let recovery={status:'pending'}
  const opts={...f,now:()=>time,call:async(name,body)=>{
    if(name==='RecoverYouTubeUpload'){lookups++;return {...f.grant,recovery}}
    return f.call(name,body)
  }}
  await assert.rejects(deliverOne({...opts,upload:async({beforeCommit})=>{beforeCommit();throw Error('unknown')}}))
  time+=5*60000
  assert.equal((await deliverOne(opts)).phase,'committing')
  time+=5*60000;recovery={status:'absent'}
  assert.equal((await deliverOne(opts)).phase,'committing')
  assert.equal((await deliverOne(opts)).phase,'retry_wait')
  time+=5*60000
  assert.equal((await deliverOne(opts)).phase,'awaiting_cloud_check')
  assert.deepEqual([lookups,f.state.uploads],[3,1])
})

test('pre-commit failures persist an increasing retry delay, then resume the source after reconnect',async t=>{
  const f=setup(t)
  f.config.environment='production'
  let time=Date.parse('2026-12-22T09:00:00Z')
  const opts={...f,now:()=>time,upload:async()=>{throw Object.assign(Error('unavailable'),{code:'VOD_TRANSFER_ERROR'})}}
  await assert.rejects(deliverOne(opts),{code:'VOD_TRANSFER_ERROR'})
  assert.equal(deliveryStatus(f.home,f.config)[0].nextAttemptAt,time+5*60000)
  assert.equal((await deliverOne(opts)).phase,'retry_wait')
  time+=5*60000
  await assert.rejects(deliverOne(opts),{code:'VOD_TRANSFER_ERROR'})
  assert.equal(deliveryStatus(f.home,f.config)[0].nextAttemptAt,time+10*60000)
  time+=10*60000
  assert.equal((await deliverOne({...f,now:()=>time})).phase,'awaiting_cloud_check')
  const row=deliveryStatus(f.home,f.config)[0]
  assert.equal(row.failureCount,0);assert.equal(row.nextAttemptAt,0);assert.equal(f.state.uploads,1)
})

test('an uploader launch failure tries a separate Chrome profile on its next scheduled attempt',async t=>{
  const f=setup(t);f.config.environment='production'
  let time=Date.parse('2026-12-22T09:00:00Z')
  await assert.rejects(deliverOne({...f,now:()=>time,upload:async payload=>{
    assert.equal(payload.browserChannel,'msedge')
    throw Object.assign(Error('browser error'),{code:'VOD_BROWSER_LAUNCH_FAILED'})
  }}))
  time+=5*60000
  assert.equal((await deliverOne({...f,now:()=>time,upload:async payload=>{
    assert.equal(payload.browserChannel,'chrome');return f.upload(payload)
  }})).phase,'awaiting_cloud_check')
})

test('a competing scan, a mismatched org or cloud receipt, and a modified local file cannot start a second transfer',async t=>{
  const f=setup(t)
  const transfer=async(payload)=>{
    assert.equal((await deliverOne(f)).phase,'busy')
    return f.upload(payload)
  }
  await assert.rejects(deliverOne({...f,call:async()=>({...f.grant,orgId:'other'})}))
  fs.appendFileSync(f.media.localPath,'x')
  await assert.rejects(deliverOne(f))
  fs.truncateSync(f.media.localPath,f.media.bytes)
  await deliverOne({...f,upload:transfer})
  f.state.video.sha256='1'.repeat(64)
  await assert.rejects(deliverOne(f))
  assert.equal(f.state.uploads,1)
})

test('AI-enabled delivery accepts an empty fallback, saves verified inputs across commit retries and reuses the resulting draft',async t=>{
  const f=setup(t)
  f.grant.categoryId=f.task.categoryId=''
  const inputs={videoDescription:'本期讲开球方向',channelDescription:'高尔夫训练'}
  let reads=0,attempts=0
  const options={...f,aiClassificationEnabled:true,fetchMetadata:identity=>{
    assert.deepEqual(identity,{channelId:f.task.channelId,sourceVideoId:f.task.sourceVideoId})
    reads++;return inputs
  },call:async(name,body)=>{
    if(name==='CommitYouTubeDraft'){
      assert.equal(body.categoryId,'');assert.deepEqual(body.classificationMetadata,inputs)
      if (++attempts===1)throw Object.assign(Error('offline'),{code:'OFFLINE'})
    }
    return f.call(name,body)
  }}
  await assert.rejects(deliverOne(f),/二级分类/)
  await assert.rejects(deliverOne(options),{code:'OFFLINE'})
  assert.equal((await deliverOne(options)).phase,'awaiting_cloud_check')
  assert.equal((await deliverOne(options)).phase,'awaiting_cloud_check')
  assert.deepEqual([reads,f.state.uploads,attempts],[1,1,2])
})

test('an older manually confirmed VOD receipt can deliver with no public descriptions and later read the assigned category',async t=>{
  const f=setup(t)
  const db=deliveryDb(f.home)
  try {
    db.exec('ALTER TABLE deliveries DROP COLUMN classificationMetadata')
    db.prepare(`INSERT INTO deliveries(origin,org,channel,source,sha,phase,vod,operatorVod)
      VALUES(?,?,?,?,?,'vod_received',?,1)`).run(f.config.origin,f.config.orgId,f.task.channelId,
      f.task.sourceVideoId,f.media.sha256,'manual-file-id')
  } finally {db.close()}
  f.grant.categoryId=f.task.categoryId=''
  let reads=0
  const opts={...f,aiClassificationEnabled:true,fetchMetadata:()=>{reads++;return {}},call:async(name,body)=>{
    if(name==='CommitYouTubeDraft') {
      assert.equal(body.title,f.media.title)
      assert.equal(body.vodFileId,'manual-file-id')
      assert.deepEqual(body.classificationMetadata,{})
    }
    return f.call(name,body)
  }}
  assert.equal((await deliverOne(opts)).phase,'awaiting_cloud_check')
  f.state.video.categoryId='ai-classified-child'
  f.state.video.mediaVerification.status='verified'
  assert.equal((await deliverOne(opts)).phase,'verified')
  assert.deepEqual([reads,f.state.uploads,f.state.commits],[1,0,1])
})
