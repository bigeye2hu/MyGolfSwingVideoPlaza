import './test-environment.mjs'
import assert from 'node:assert/strict'
import test from 'node:test'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {avatarThumbnail,checkAvatar,syncCoachAvatar} from './workbench-avatars.mjs'

const louis='UCLLLLLLLLLLLLLLLLLLLLLL'
const sourceUrl='https://yt3.googleusercontent.com/channel-photo'
const picture={url:sourceUrl,width:1,height:1}
const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j30cAAAAASUVORK5CYII=','base64')
const page=(externalId,thumbnails)=>'<script>var ytInitialData='+JSON.stringify({
  metadata:{channelMetadataRenderer:{externalId,avatar:{thumbnails}}},banner:{thumbnails:[picture]}})+';</script>'

test('checks the channel identity, image origin, dimensions and image format',()=>{
  assert.deepEqual(avatarThumbnail(page(louis,[{...picture,url:'https://unrelated.invalid/'},picture]),louis),picture)
  assert.throws(()=>avatarThumbnail(page(louis,[]),louis))
  assert.throws(()=>avatarThumbnail(page('UC'+'x'.repeat(22),[picture]),louis))
  assert.throws(()=>avatarThumbnail(page(louis,[{...picture,url:'https://yt3.ggpht.com.example.net/img'}]),louis))
  checkAvatar(png,picture)
  assert.throws(()=>checkAvatar(png,{...picture,height:2}))
  assert.throws(()=>checkAvatar(Buffer.from('<svg/>'),picture))
})

test('failed or slow avatar jobs leave other coaches eligible across subsequent polls',async t=>{
  const home=fs.mkdtempSync(path.join(os.tmpdir(),'plaza-avatar-'))
  t.after(()=>fs.rmSync(home,{recursive:true,force:true}))
  const config={orgId:'example',bindingId:'local'}, jobs=Array.from({length:15},(_,i)=>({coachId:String(i),channelId:louis}))
  let time=1,paused=false
  const attempted=[]
  const call=async(name,params)=>{
    if(name==='ListYouTubeAvatarJobs')return {success:true,orgId:config.orgId,jobs}
    assert.equal(name,'FillYouTubeAvatar')
    attempted.push(params.coachId)
    assert.equal(params.channelId,louis)
    assert.equal(params.sourceUrl,sourceUrl)
    assert.equal(params.imageBase64,png.toString('base64'))
    throw Error('offline')
  }
  const load=()=>({sourceUrl,imageBase64:png.toString('base64')})
  const poll=()=>syncCoachAvatar({home,config,call,isPaused:()=>paused,load,now:()=>time})
  for(const job of jobs){
    await assert.rejects(poll,/offline/)
    assert.equal(attempted.at(-1),job.coachId)
    time+=300000
  }
  paused=true
  assert.deepEqual(await poll(),{paused:true})
  assert.equal(attempted.length,15)
})

test('prevents a write on pause or wrong organization and accepts an existing avatar',async t=>{
  const home=fs.mkdtempSync(path.join(os.tmpdir(),'plaza-avatar-'))
  t.after(()=>fs.rmSync(home,{recursive:true,force:true}))
  const config={orgId:'example',bindingId:'local'}, job={coachId:'fixture_primary',channelId:louis}
  const reply={success:true,orgId:'example',jobs:[job]}
  let paused=false,success=false
  const call=async(name,payload)=>{
    if(name==='ListYouTubeAvatarJobs')return reply
    assert.equal(name,'FillYouTubeAvatar')
    assert.equal(payload.coachId,job.coachId)
    success=true
    return {...job,orgId:'example',filled:false,success:true}
  }
  await assert.rejects(()=>syncCoachAvatar({home,config,call:async()=>({...reply,orgId:'other'}),isPaused:()=>false}))
  await syncCoachAvatar({home,config,call,isPaused:()=>paused,load:()=>{paused=true;return {}}})
  assert.equal(success,false)
  const result=await syncCoachAvatar({home,config,call,isPaused:()=>false,now:()=>Date.now()+7200000,
    load:()=>({sourceUrl,imageBase64:png.toString('base64')})})
  assert.equal(success,true)
  assert.equal(result.filled,false)
})
