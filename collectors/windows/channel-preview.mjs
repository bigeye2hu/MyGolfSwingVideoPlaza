import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { publicRequest, windowsProxy } from './discover.mjs'

const site = 'https://www.youtube.com'
const validId = /^[A-Za-z0-9_-]{11}$/
const validChannel = /^UC[A-Za-z0-9_-]{22}$/
const sorts = ['Latest', 'Popular']

export function channelUrl(input) {
  const u = new URL(input)
  const name = decodeURIComponent(u.pathname).replace(/\/$/, '')
  if (u.protocol !== 'https:' || !['www.youtube.com', 'youtube.com'].includes(u.hostname) ||
      u.port || u.username || u.password || u.search || u.hash ||
      !(/^\/@[\p{L}\p{M}\p{N}_.·-]{1,100}$/u.test(name) || /^\/channel\/UC[A-Za-z0-9_-]{22}$/.test(name))) {
    throw Error('请输入 YouTube 频道主页（/@handle 或 /channel/UC…）')
  }
  return new URL(name, site).href
}

function models(header) {
  const chips = header?.chipBarViewModel?.chips || []
  return chips.map(c => c.chipViewModel).filter(Boolean).flatMap(chip => {
    const sheet = chip.tapCommand?.innertubeCommand?.showSheetCommand
    if (!sheet) return [chip]
    const options = sheet.panelLoadingStrategy?.inlineContent?.sheetViewModel?.content?.listViewModel?.listItems || []
    return options.map(o => o.listItemViewModel).filter(Boolean).map(option => {
      const onTap = option.rendererContext?.commandContext?.onTap?.innertubeCommand
      const cmd = onTap?.commandExecutorCommand?.commands?.find(c => c.continuationCommand)
      return {text:option.title?.content, selected:option.isSelected === true, tapCommand:{innertubeCommand:cmd}}
    })
  })
}

export function publicPageData(html) {
  const initial = html.match(/var\s+ytInitialData\s*=\s*(\{[\s\S]*?\})\s*;?\s*<\/script>/)
  if (!initial) throw Error('无法辨认 YouTube 页面')
  return JSON.parse(initial[1])
}

function metadataChannelUrl(value) {
  const u=new URL(value)
  if(u.port||u.username||u.password)throw Error('频道身份链接无效')
  // YouTube also emits http in identity metadata. Only its channel path is
  // evidence here. All requests are made to the validated HTTPS origin.
  if(u.protocol==='http:')u.protocol='https:'
  return channelUrl(u.href)
}

export function verifiedChannelIdentity(info,root) {
  if(!validChannel.test(info?.externalId||''))throw Error('页面缺少频道身份')
  const expected=channelUrl(root),channelId=info.externalId,channelAddress=site+'/channel/'+channelId
  // Existing UC subscriptions can be checked even if the channel only has
  // a legacy /user or /c vanity URL. Handle binding requires both identities.
  if(expected===channelAddress)return {channelId,verifiedHandle:null,channelUrl:channelAddress}
  const vanity=info.vanityChannelUrl?metadataChannelUrl(info.vanityChannelUrl):null
  const verifiedHandle=vanity&&decodeURIComponent(new URL(vanity).pathname).slice(1)
  const fold=s=>s.normalize('NFC').toLowerCase()
  if(info.channelUrl){
    const reported=metadataChannelUrl(info.channelUrl)
    if(reported!==channelAddress && (!vanity||reported!==vanity))throw Error('返回的频道编号与主页不一致')
  }
  if(!verifiedHandle?.startsWith('@') || fold(decodeURIComponent(new URL(expected).pathname))!==fold('/'+verifiedHandle))
    throw Error('返回的频道身份与输入不一致')
  return {channelId,verifiedHandle,channelUrl:channelAddress}
}

export function parseHeader(html, kind, root) {
  const data = publicPageData(html)
  const info = data.metadata?.channelMetadataRenderer
  const identity=verifiedChannelIdentity(info,root)
  const channel = {id:identity.channelId, title:info.title, url:root}
  const tabs = (data.contents?.twoColumnBrowseResultsRenderer?.tabs || []).map(t => t.tabRenderer).filter(Boolean)
  const tab = tabs.find(t => t.selected)
  const pathname = t => new URL(t?.endpoint?.commandMetadata?.webCommandMetadata?.url || '/', site).pathname
  const availableTabs = tabs.map(t => pathname(t).split('/').pop()).filter(Boolean)
  if (!availableTabs.includes(kind)) return {channel, availableTabs, unavailable:true}
  const grid = tab?.content?.richGridRenderer
  if (pathname(tab).split('/').pop() !== kind || !Array.isArray(grid?.contents)) throw Error('返回的栏目或内容布局无法核实')
  const config = html.match(/ytcfg\.set\((\{[\s\S]*?\})\);/)
  const ctx = config && JSON.parse(config[1]).INNERTUBE_CONTEXT?.client
  if (!ctx?.clientName || !ctx.clientVersion) throw Error('找不到页面翻页上下文')
  const { clientName, clientVersion, hl, gl } = ctx
  return { channel, availableTabs, client:{clientName,clientVersion,hl,gl}, chips:models(grid.header), items:grid.contents }
}

function readEntry(content, kind) {
  if (!content) throw Error('卡片为空')
  const short = content.shortsLockupViewModel
  const video = content.lockupViewModel
  const legacy = content.videoRenderer || content.reelItemRenderer
  const cmd = short?.onTap?.innertubeCommand || video?.rendererContext?.commandContext?.onTap?.innertubeCommand || legacy?.navigationEndpoint
  const href = cmd?.commandMetadata?.webCommandMetadata?.url
  if (!href) throw Error('视频卡片缺少公开播放链接')
  const u = new URL(href, site)
  const id = kind === 'shorts' ? u.pathname.match(/^\/shorts\/([A-Za-z0-9_-]{11})$/)?.[1]
    : u.pathname === '/watch' ? u.searchParams.get('v') : null
  const assertedId = cmd.reelWatchEndpoint?.videoId || cmd.watchEndpoint?.videoId || video?.contentId || legacy?.videoId
  if (u.origin !== site || !validId.test(id || '') || (assertedId && id !== assertedId)) throw Error('卡片来源或分区不匹配')
  const meta = video?.metadata?.lockupMetadataViewModel
  const parts = meta?.metadata?.contentMetadataViewModel?.metadataRows?.flatMap(r => r.metadataParts || []) || []
  const title = short?.overlayMetadata?.primaryText?.content || meta?.title?.content || legacy?.headline?.simpleText ||
    legacy?.title?.runs?.map(r => r.text).join('') || legacy?.title?.simpleText
  if (!title) throw Error('视频卡片缺少标题')
  const views = parts.find(p => /\bviews?\b/i.test(p.accessibilityLabel || p.text?.content || '') || p.leadingIcon?.name === 'PLAY_ARROW_OUTLINED')
  const viewsText = short?.overlayMetadata?.secondRow?.metadataParts?.find(p => /\bviews?\b/i.test(p.text?.content || ''))?.text?.content ||
    views?.accessibilityLabel || views?.text?.content || legacy?.viewCountText?.simpleText || null
  const durationText = video?.contentImage?.thumbnailViewModel?.overlays
    ?.flatMap(o => o.thumbnailBottomOverlayViewModel?.badges || []).map(b => b.thumbnailBadgeViewModel?.text)
    .find(t => /^(?:\d+:){1,2}\d\d$/.test(t || '')) || legacy?.lengthText?.simpleText || null
  return { id, title, url:kind === 'shorts' ? site + '/shorts/' + id : site + '/watch?v=' + id, viewsText, durationText }
}

function readItems(items, kind) {
  if (!Array.isArray(items)) throw Error('列表结构无法辨认')
  const entries = []
  let continuation
  for (const row of items) {
    if (row.continuationItemRenderer) {
      continuation = row.continuationItemRenderer.continuationEndpoint
      if (!continuation?.continuationCommand?.token) throw Error('分页标记不可读')
    } else if (row.richItemRenderer) {
      const content=row.richItemRenderer.content
      if(content?.postRenderer||content?.backstagePostRenderer||content?.playlistRenderer)continue
      const legacy=content?.videoRenderer
      const badges=content?.lockupViewModel?.contentImage?.thumbnailViewModel?.overlays
        ?.flatMap(o=>o.thumbnailBottomOverlayViewModel?.badges||[]).map(b=>b.thumbnailBadgeViewModel?.text)||[]
      if(legacy?.upcomingEventData||legacy?.isPlayable===false||badges.some(b=>/^(LIVE|UPCOMING|PREMIERE)$/i.test(b)))continue
      entries.push(readEntry(content,kind))
    }
    else throw Error('目录出现未知条目，无法确认是否读全')
  }
  return {entries, continuation}
}

function nextItems(response, sort, alsoSelected) {
  const actions = response?.onResponseReceivedActions || []
  if (sort) {
    const reloads = actions.map(a => a.reloadContinuationItemsCommand).filter(Boolean)
    const header = reloads.find(r => r.slot === 'RELOAD_CONTINUATION_SLOT_HEADER')?.continuationItems || []
    const selected = header.flatMap(models).filter(c => c.selected).map(c => c.text)
    if (!selected.includes(sort) || (alsoSelected && !selected.includes(alsoSelected))) throw Error('排序响应没有确认选定的排序或公开筛选')
    const body = reloads.find(r => r.slot === 'RELOAD_CONTINUATION_SLOT_BODY')
    if (!Array.isArray(body?.continuationItems)) throw Error('排序响应缺少视频列表')
    return body.continuationItems
  }
  const append = actions.find(a => a.appendContinuationItemsAction)?.appendContinuationItemsAction
  if (!Array.isArray(append?.continuationItems)) throw Error('翻页响应缺少视频列表')
  return append.continuationItems
}

export function readList(tab, kind, sort, limit, send, {stop, alsoSelected, allowDefaultOrder=false, resume, saveContinuation} = {}) {
  const entries = []
  const ids = new Set()
  const tokens = new Set()
  const result = { pages:0, hasMore:null, entries, duplicates:0 }
  const fetchItems = (cmd, selectedSort) => {
    const api = cmd?.commandMetadata?.webCommandMetadata?.apiUrl
    const token = cmd?.continuationCommand?.token
    if (api !== '/youtubei/v1/browse' || !token || tokens.has(token)) throw Error('无可核实的新分页或排序链接')
    tokens.add(token)
    return nextItems(send({context:{client:tab.client}, continuation:token}), selectedSort, alsoSelected)
  }
  try {
    if (tab.unavailable) return {...result, unavailable:true}
    const chip = tab.chips.find(c => c.text === sort)
    if (!resume && !chip && !allowDefaultOrder) throw Error('页面未提供 ' + sort + ' 排序')
    if (chip?.selected && alsoSelected && !tab.chips.some(c => c.selected && c.text === alsoSelected)) throw Error('栏目未确认所需筛选')
    let items = resume ? fetchItems(resume) : !chip || chip.selected ? tab.items : fetchItems(chip.tapCommand?.innertubeCommand, sort)
    for (;;) {
      const page = readItems(items, kind)
      for (const e of page.entries) {
        if (ids.has(e.id)) result.duplicates++
        else { ids.add(e.id); entries.push(e) }
      }
      result.pages++
      result.hasMore = Boolean(page.continuation)
      if(saveContinuation)result.continuation=page.continuation || null
      if (!page.continuation || result.pages >= limit || stop?.(page.entries)) break
      items = fetchItems(page.continuation)
    }
    return result
  } catch (e) {
    return {...result, error:e.message}
  }
}

function preview(url, latestPages, popularPages) {
  const root = channelUrl(url)
  const proxy = windowsProxy(root)
  const result = {checkedAt:new Date().toISOString(), channel:null, availableTabs:[], lists:{}}
  const all = new Set()
  for (const kind of ['videos','shorts']) {
    let tab
    try {
      tab = parseHeader(publicRequest(root + '/' + kind + '?hl=en&gl=US', proxy), kind, root)
      if (result.channel && result.channel.id !== tab.channel.id) throw Error('两栏之间频道身份发生变化')
      result.channel = tab.channel
      result.availableTabs = [...new Set([...result.availableTabs, ...tab.availableTabs])]
    } catch (e) {
      for (const sort of sorts) result.lists[kind + sort] = {error:e.message,pages:0,hasMore:null,entries:[]}
      continue
    }
    for (const sort of sorts) {
      const list = readList(tab, kind, sort, sort === 'Latest' ? latestPages : popularPages,
        body => JSON.parse(publicRequest(site+'/youtubei/v1/browse',proxy,body)))
      result.lists[kind + sort] = list
      for (const e of list.entries) all.add(e.id)
    }
  }
  result.uniqueCount = all.size
  const overlap = (a,b) => {
    const ids = new Set(result.lists[a].entries.map(e => e.id))
    return result.lists[b].entries.filter(e => ids.has(e.id)).length
  }
  result.overlaps = {videosLatestPopular:overlap('videosLatest','videosPopular'),
    shortsLatestPopular:overlap('shortsLatest','shortsPopular'),videosShortsLatest:overlap('videosLatest','shortsLatest')}
  return result
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const [url, latestPages = '20', popularPages = '1', ...extra] = process.argv.slice(2)
    const validLimit = n => /^\d+$/.test(n) && Number(n) >= 1 && Number(n) <= 100
    if (!url || extra.length || !validLimit(latestPages) || !validLimit(popularPages))
      throw Error('用法：node channel-preview.mjs <YouTube频道主页> [最新最多页数] [热门最多页数]，页数为 1–100')
    const result = preview(url, Number(latestPages), Number(popularPages))
    console.log(JSON.stringify(result, null, 2))
    if (Object.values(result.lists).some(list => list.error)) process.exitCode = 1
  } catch (e) { console.error(e.message); process.exitCode = 1 }
}
