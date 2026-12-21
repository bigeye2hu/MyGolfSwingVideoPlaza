import './test-environment.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import {fetchClassificationMetadata} from './youtube-classification-metadata.mjs'

const channelId='UC'+'A'.repeat(22),sourceVideoId='example_123',task={channelId,sourceVideoId}
const html=data=>'<script>var ytInitialData = '+JSON.stringify(data)+';</script>'
function watch(video=sourceVideoId,channel=channelId) {
  return html({currentVideoEndpoint:{watchEndpoint:{videoId:video}},contents:{twoColumnWatchNextResults:{results:{
    results:{contents:[{videoSecondaryInfoRenderer:{owner:{videoOwnerRenderer:{navigationEndpoint:{
      browseEndpoint:{browseId:channel}}}},attributedDescription:{content:'A'.repeat(3999)+'😀tail'}}}]}}}}})
}
const profile=(id=channelId)=>html({metadata:{channelMetadataRenderer:{externalId:id,description:'渠'.repeat(1001)}}})
test('verified public video and channel text are bounded independently, even at surrogate boundaries',()=>{
  let tries=0
  const result=fetchClassificationMetadata(task,{proxyFor:()=>'',request:url=>{
    if(url.endsWith('/videos'))return profile()
    if(++tries===1)throw Error('network')
    return watch()
  }})
  assert.equal(tries,2)
  assert.equal(result.videoDescription,'A'.repeat(3999))
  assert.equal(result.channelDescription,'渠'.repeat(1000))
})
test('page identity mismatches, redirects to other content, and missing pages cannot inject another description',()=>{
  const load=(video,channel)=>fetchClassificationMetadata(task,{proxyFor:()=>'',request:u=>u.includes('/watch?')?video:channel})
  assert.deepEqual(load(watch('wrong_id123'),profile('UC'+'B'.repeat(22))),{})
  assert.deepEqual(load(watch(sourceVideoId,'UC'+'B'.repeat(22)),profile()),{channelDescription:'渠'.repeat(1000)})
  assert.deepEqual(load('<html>unavailable</html>',''),{})
  assert.deepEqual(fetchClassificationMetadata(task,{proxyFor:()=>{throw Error('offline')}}),{})
  assert.throws(()=>fetchClassificationMetadata({...task,sourceVideoId:'../private'}))
})
