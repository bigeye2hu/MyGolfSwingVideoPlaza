import test from 'node:test'
import assert from 'node:assert/strict'
import {fetchLinuxAvatar,syncLinuxAvatar,chooseAvatar} from './avatars.mjs'
import {createTikHubCatalog} from './tikhub-catalog.mjs'

const channelId='UC'+'a'.repeat(22),sourceUrl='https://yt3.googleusercontent.com/ytc/photo'
const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+nmT8AAAAASUVORK5CYII=','base64')
const thumb={url:sourceUrl,width:1,height:1}

test('TikHub avatar metadata is checked against the fixed channel and the downloaded image',()=>{
  const catalog=createTikHubCatalog({request:(route,p)=>{
    assert.equal(route,'get_channel_description');assert.equal(p.channel_id,channelId)
    return {channel_id:channelId,avatar:[{url:'https://untrusted.invalid/img',width:900,height:900},thumb]}
  }})
  assert.deepEqual(chooseAvatar(catalog.avatar(channelId)),thumb)
  const image=fetchLinuxAvatar(channelId,catalog.avatar,{run:(_cmd,args)=>{
    assert.equal(args.at(-1),sourceUrl);return {status:0,stdout:png}
  }})
  assert.deepEqual(image,{sourceUrl,imageBase64:png.toString('base64')})
  assert.throws(()=>fetchLinuxAvatar(channelId,()=>[{...thumb,width:2,height:2}],{run:()=>({status:0,stdout:png})}),/尺寸/)
  assert.throws(()=>createTikHubCatalog({request:()=>({channel_id:'UC'+'b'.repeat(22),avatar:[thumb]})}).avatar(channelId),/归属/)
})

test('a failed avatar attempt reports its own receipt without touching daily collection',async()=>{
  const orgId='fixture',job={coachId:'coach',channelId,attemptId:'a'.repeat(32)},calls=[]
  const call=async(name,p)=>{
    calls.push([name,p]);return {success:true,orgId,...(name==='ClaimAvatar'?{job}:{filled:true})}
  }
  await assert.rejects(syncLinuxAvatar({orgId,call,load:async(id,record)=>{await record(thumb);throw Error('offline')}}),/offline/)
  assert.deepEqual(calls,[['ClaimAvatar',{}],['AvatarThumbnail',{...job,thumbnail:thumb}],['AvatarFailure',job]])
  calls.length=0
  assert.deepEqual(await syncLinuxAvatar({orgId,call,load:()=>({sourceUrl,imageBase64:png.toString('base64')})}),{coachId:'coach',filled:true})
  assert.deepEqual(calls.map(([name])=>name),['ClaimAvatar','FillAvatar'])
})
