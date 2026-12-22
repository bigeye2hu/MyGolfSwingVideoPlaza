import './test-environment.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import {createHash,randomUUID} from 'node:crypto'
import {createRequire} from 'node:module'
import {syncWorkbenchChannels} from './workbench-channels.mjs'
import {deliverOne} from './workbench-delivery.mjs'
import {partners} from './partner-channels.mjs'

const require=createRequire(import.meta.url)
const repo='../../cloud-functions/'
test('real workbench and Windows receiver reconcile one private classified fixture after a lost commit response',async t=>{
  const {createPlazaTestDatabase}=require(repo+'testSupport/plazaDatabase')
  const {createContentStaffService}=require(repo+'videoPlaza/contentStaff')
  const {createContentWorkbench}=require(repo+'videoPlaza/contentWorkbench')
  const {isPublicVideo}=require(repo+'videoPlaza/publicSource')
  const home=fs.mkdtempSync(path.join(os.tmpdir(),'huibei-real-boundaries-'))
  t.after(()=>fs.rmSync(home,{recursive:true,force:true}))
  const orgId='offline-test',sourceVideoId='fixtureID03',channelId=partners.fixtureB.id
  const config={orgId,version:1,origin:'https://fixture.invalid',endpoint:'https://fixture.invalid/plaza-api/videoPlaza',
    username:'test-collector',bindingId:randomUUID()}
  fs.writeFileSync(path.join(home,'workbench.json'),JSON.stringify(config))
  const contents=Buffer.from('synthetic fixture; no video or network request')
  const sha256=createHash('sha256').update(contents).digest('hex')
  const media={sourcePlatform:'youtube',channelId,videoId:sourceVideoId,kind:'videos',title:'Fixture',
    bytes:contents.length,seconds:60,sha256,localPath:path.join(home,'fixture.mp4')}
  fs.writeFileSync(media.localPath,contents)
  const db=createPlazaTestDatabase(), ownerSecret=randomUUID()
  const staff=createContentStaffService(db,{ownerSecret})
  const {token:owner}=await staff.issueOwnerSession({ownerSecret})
  const password=randomUUID()
  await staff.createAccount({token:owner,role:'collector',username:config.username,displayName:'Fixture',password})
  const {token}=await staff.login({username:config.username,password})
  let sourceContext='', uploads=0
  const service=createContentWorkbench(db,staff,{youtubeOrgId:orgId,
    uploadSignature:async p=>{sourceContext=p.sourceContext;return {success:true,signature:'fixture-only'}},
    mediaInfo:async({fileId})=>({success:true,mediaInfo:{size:media.bytes,duration:media.seconds,
      sourceContext,vodURL:'https://fixture.vod-qcloud.com/'+fileId+'.mp4'}})})
  await db.collection('plaza_coaches').doc('c').set({id:'c',name:'Fixture',externalLinks:[{platform:'youtube',url:'https://www.youtube.com/channel/'+channelId}]})
  await db.collection('plaza_categories').doc('parent').set({id:'parent',name:'教学'})
  await db.collection('plaza_categories').doc('child').set({id:'child',parentId:'parent',name:'开球'})
  const off={videos:false,shorts:false}
  await service.handle('SaveYouTubeChannelConfig',{coachId:'c',categoryId:'child',scopes:off,authorizedNew:off,expectedRevision:0},owner)
  await service.handle('SelectYouTubeVideo',{coachId:'c',kind:'videos',sourceVideoId},owner)
  const loader=()=>({channelId,kind:'videos',filter:'Public',hasMore:false,entries:[
    {id:sourceVideoId,title:'Fixture',url:'https://www.youtube.com/watch?v='+sourceVideoId}]})
  const call=(name,p)=>service.handle(name,{...p,orgId},token)
  const sync=()=>syncWorkbenchChannels({home,orgId,call,loader})
  const snapshot=await sync()
  assert.deepEqual(snapshot.errors,[])
  assert.equal(snapshot.tasks.length,1)
  const base={home,media,config,task:snapshot.tasks[0],call,upload:async({beforeCommit,onReceipt})=>{
    uploads++;beforeCommit();onReceipt('offline-vod-id')
  }}
  await assert.rejects(deliverOne({...base,call:async(name,p)=>{
    const response=await call(name,p)
    if(name==='CommitYouTubeDraft') throw Object.assign(Error('simulated'),{code:'RESPONSE_LOST'})
    return response
  }}),{code:'RESPONSE_LOST'})
  const retry=await sync()
  assert.equal(retry.tasks.length,0)
  assert.equal(retry.completedTasks.length,1)
  assert.equal((await deliverOne({...base,task:retry.completedTasks[0]})).phase,'awaiting_cloud_check')
  const rows=(await db.collection('plaza_videos').where({}).get()).data
  assert.equal(rows.length,1)
  assert.deepEqual([rows[0].categoryId,rows[0].workflowStatus,rows[0].sourcePlatform,isPublicVideo(rows[0]),uploads],
    ['child','pending_review','youtube',false,1])
})
