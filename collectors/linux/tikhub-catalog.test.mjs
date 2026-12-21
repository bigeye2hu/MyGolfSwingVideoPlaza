import test from 'node:test'
import assert from 'node:assert/strict'
import {createTikHubRequest,createTikHubCatalog} from './tikhub-catalog.mjs'

const cid='UC'+'a'.repeat(22),other='UC'+'b'.repeat(22)
const row=(id,title='Fixture')=>({video_id:id,title})

test('uses documented curl HTTPS with credential only on stdin; denies other routes and HTTP errors',()=>{
  const key='synthetic-only'
  let body={code:200,data:{videos:[]}},status=200,calls=0
  const request=createTikHubRequest(key,{run:(cmd,args,opts)=>{
    calls++
    assert.equal(cmd,'curl')
    assert.ok(args[0]==='-q'&&!args.includes('-L')&&!args.join(' ').includes(key))
    assert.equal(new URL(args.at(-1)).origin,'https://api.tikhub.io')
    assert.equal(opts.input,'Authorization: Bearer '+key+'\nAccept: application/json\n')
    return {status:0,stdout:JSON.stringify(body)+'\n'+status}
  }})
  assert.deepEqual(request('get_channel_videos',{channel_id:cid}),{videos:[]})
  assert.throws(()=>request('unapproved_route',{}),/未知/)
  status=403;body={error_code:1010,error_name:'browser_signature_banned',secret:key}
  assert.throws(()=>request('get_channel_videos',{}),{message:'TikHub HTTP 403 / 1010'})
  assert.equal(calls,2)
})

test('verifies a fresh head then accepts vendor continuation without repeated channel metadata',()=>{
  const catalog=createTikHubCatalog({request:(route,p)=>{
    assert.equal(route,'get_channel_videos');assert.equal(p.channel_id,cid)
    return p.continuation_token?{videos:[row('History0001')]}:
      {channel:{id:cid},videos:[row('Current0001')],continuation_token:'page2'}
  }})
  const read=catalog.open({id:cid},'videos'),head=read(null)
  assert.equal(head.entries[0].id,'Current0001')
  assert.equal(head.hasMore,true)
  assert.throws(()=>catalog.open({id:cid},'videos')(head.continuation),/分页归属/)
  assert.throws(()=>read({...head.continuation,channelId:other}),/分页归属/)
  assert.deepEqual(read(head.continuation).entries,[{id:'History0001',title:'Fixture',url:'https://www.youtube.com/watch?v=History0001'}])
})

test('rejects wrong channels, broken pagination and public-filter-only channels rather than reporting no new works',()=>{
  let page={channel_id:other,shorts:[row('Current0001')]}
  const catalog=createTikHubCatalog({request:()=>page})
  const read=catalog.open({id:cid},'shorts')
  assert.throws(()=>read(null),/归属/)
  page={channel_id:cid,shorts:[],has_more:true}
  assert.throws(()=>read(null),/分页/)
  assert.throws(()=>catalog.open({id:cid,publicVideos:true},'videos'),/公开筛选/)
  page={channel_id:cid,shorts:[row('Current0001')],has_more:false}
  assert.equal(read(null).entries[0].url,'https://www.youtube.com/shorts/Current0001')
})

test('reads metadata only, never claims playback and never invents a publish date',()=>{
  const item={id:'Current0001',channelId:cid}
  const info={video_id:item.id,channel_id:cid,title:'Fixture',is_private:false,is_unlisted:false,
    playability_status:'LOGIN_REQUIRED',publish_date:'',video_url:'https://example.invalid'}
  const catalog=createTikHubCatalog({request:()=>info})
  assert.deepEqual(catalog.readMetadata(item),{title:'Fixture'})
  info.publish_date='2026-12-01'
  assert.equal(catalog.readMetadata(item).sourcePublishedBy,Date.parse('2026-12-01T00:00:00Z')+36*3600000-1)
  info.publish_date='2 days ago'
  assert.deepEqual(catalog.readMetadata(item),{title:'Fixture'})
  info.date_text='Dec 10, 2026'
  assert.equal(catalog.readMetadata(item).sourcePublishedBy,Date.parse('2026-12-10T00:00:00Z')+36*3600000-1)
  info.date_text='Feb 30, 2026'
  assert.deepEqual(catalog.readMetadata(item),{title:'Fixture'})
  info.is_private=true
  assert.throws(()=>catalog.readMetadata(item),/核实/)
})

test('handle resolution requires independent matching channel metadata',()=>{
  const catalog=createTikHubCatalog({request:(route)=>route==='get_channel_id'?{channel_id:cid}:
    {channel_id:cid,handle:'Fixture'}})
  assert.deepEqual(catalog.resolve('@Fixture'),{channelId:cid,channelUrl:'https://www.youtube.com/channel/'+cid,verifiedHandle:'@Fixture'})
  assert.throws(()=>catalog.resolve('@Different'),/一致/)
})
