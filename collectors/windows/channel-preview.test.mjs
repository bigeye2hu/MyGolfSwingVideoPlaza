import './test-environment.mjs'
import assert from 'node:assert/strict'
import test from 'node:test'
import {channelUrl, parseHeader, readList} from './channel-preview.mjs'

const id = 'fixtureID04'
const other = 'fixtureID06'
const command = token => ({commandMetadata:{webCommandMetadata:{apiUrl:'/youtubei/v1/browse'}},continuationCommand:{token}})
const next = token => ({continuationItemRenderer:{continuationEndpoint:command(token)}})
const video = id => ({richItemRenderer:{content:{videoRenderer:{videoId:id,title:{runs:[{text:'Test'}]},
  navigationEndpoint:{commandMetadata:{webCommandMetadata:{url:'/watch?v='+id}}}}}}})
const short = id => ({richItemRenderer:{content:{shortsLockupViewModel:{overlayMetadata:{primaryText:{content:'Short'}},
  onTap:{innertubeCommand:{commandMetadata:{webCommandMetadata:{url:'/shorts/'+id}},reelWatchEndpoint:{videoId:id}}}}}}})
const tab = {client:{}, chips:[{text:'Latest',selected:true},{text:'Popular',tapCommand:{innertubeCommand:command('sort')}}],
  items:[video(id),next('page2')]}

test('accepts channel home inputs and limits network destinations', () => {
  assert.equal(channelUrl('https://youtube.com/@fixture_a/'), 'https://www.youtube.com/@fixture_a')
  for (const u of ['https://example.com/@fixtureA','https://youtube.com/@fixtureA/videos','https://user@youtube.com/@fixtureA','https://youtube.com/@a%2fwatch'])
    assert.throws(() => channelUrl(u))
})

test('latest deduplicates across pages and exposes truncation or an interrupted continuation', () => {
  const read = n => readList(tab,'videos','Latest',n,body => {
    assert.equal(body.continuation,'page2')
    return {onResponseReceivedActions:[{appendContinuationItemsAction:{continuationItems:[video(id), video(other)]}}]}
  })
  assert.deepEqual([read(2).pages, read(2).hasMore, read(2).duplicates, read(2).entries.length],[2,false,1,2])
  assert.equal(read(1).hasMore,true)
  const failed = readList(tab,'videos','Latest',2,() => {throw Error('offline')})
  assert.equal(failed.error,'offline')
  assert.equal(failed.entries[0].id,id)
  assert.equal(failed.hasMore,true)
})

test('uses the returned Popular body and validates its selected header and Shorts identity', () => {
  const reply = selected => ({onResponseReceivedActions:[
    {reloadContinuationItemsCommand:{slot:'RELOAD_CONTINUATION_SLOT_HEADER',
      continuationItems:[{chipBarViewModel:{chips:[{chipViewModel:{text:'Popular',selected}}]}}]}},
    {reloadContinuationItemsCommand:{slot:'RELOAD_CONTINUATION_SLOT_BODY',continuationItems:[short(other)]}}
  ]})
  const list = readList(tab,'shorts','Popular',1,body => {assert.equal(body.continuation,'sort'); return reply(true)})
  assert.equal(list.entries[0].url,'https://www.youtube.com/shorts/'+other)
  assert.match(readList(tab,'videos','Popular',1,() => reply(true)).error,/分区/)
  assert.match(readList(tab,'shorts','Popular',1,() => reply(false)).error,/确认/)
})

test('ordered cursors resume one real page and skip upcoming videos or non-video cards',()=>{
  const upcoming=video(other)
  upcoming.richItemRenderer.content.videoRenderer.upcomingEventData={startTime:'tomorrow'}
  const mixed={...tab,items:[{richItemRenderer:{content:{postRenderer:{}}}},upcoming,...tab.items]}
  const first=readList(mixed,'videos','Latest',1,()=>assert.fail(),{saveContinuation:true})
  assert.deepEqual(first.entries.map(e=>e.id),[id])
  const resume=readList(mixed,'videos','Latest',1,body=>{
    assert.equal(body.continuation,'page2')
    return {onResponseReceivedActions:[{appendContinuationItemsAction:{continuationItems:[video(other)]}}]}
  },{resume:first.continuation,saveContinuation:true})
  assert.deepEqual(resume.entries.map(e=>e.id),[other])
  assert.equal(resume.continuation,null)
})

test('uses selected sort from a drop-down beside membership filters', () => {
  const root = 'https://www.youtube.com/@fixture_b'
  const makeHeader = active => {
    const listItems = ['Latest','Popular'].map(sort => ({listItemViewModel:{
      title:{content:sort},isSelected:sort === active,
      rendererContext:{commandContext:{onTap:{innertubeCommand:{
        commandExecutorCommand:{commands:[{entityUpdateCommand:{}},command(sort)]}
      }}}}
    }}))
    const sheet = {panelLoadingStrategy:{inlineContent:{sheetViewModel:{content:{listViewModel:{listItems}}}}}}
    return {chipBarViewModel:{chips:[
      {chipViewModel:{text:active,tapCommand:{innertubeCommand:{showSheetCommand:sheet}}}},
      {chipViewModel:{text:'Public',selected:false}}
    ]}}
  }
  const data = {metadata:{channelMetadataRenderer:{externalId:'UCBBBBBBBBBBBBBBBBBBBBBB',vanityChannelUrl:root}},
    contents:{twoColumnBrowseResultsRenderer:{tabs:[{tabRenderer:{selected:true,endpoint:{commandMetadata:{
      webCommandMetadata:{url:'/\u0040fixture_b/videos'}}},content:{richGridRenderer:{contents:[video(id)],header:makeHeader('Latest')}}}}]}}}
  const html = '<script>var ytInitialData = '+JSON.stringify(data)+'</script><script>ytcfg.set('+JSON.stringify({
    INNERTUBE_CONTEXT:{client:{clientName:'WEB',clientVersion:'1'}}
  })+');</script>'
  const parsed = parseHeader(html,'videos',root)
  assert.equal(readList(parsed,'videos','Latest',1,()=>{throw Error('unexpected request')}).entries[0].id,id)
  const popular = readList(parsed,'videos','Popular',1,body => {
    assert.equal(body.continuation,'Popular')
    const slot = (name,items) => ({reloadContinuationItemsCommand:{slot:'RELOAD_CONTINUATION_SLOT_'+name,continuationItems:items}})
    return {onResponseReceivedActions:[slot('HEADER',[makeHeader('Popular')]),slot('BODY',[video(other)])]}
  })
  assert.equal(popular.entries[0].id,other)
})
