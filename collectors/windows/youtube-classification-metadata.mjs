import {publicRequest, windowsProxy} from './discover.mjs'
import {publicPageData} from './channel-preview.mjs'

const site = 'https://www.youtube.com'
function boundedText(value, limit) {
  if (typeof value !== 'string') return ''
  return value.replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')
    .trim().slice(0, limit).replace(/[\uD800-\uDBFF]$/, '').trimEnd()
}

function videoDescription(html, channelId, videoId) {
  const page = publicPageData(html)
  const rows = page.contents?.twoColumnWatchNextResults?.results?.results?.contents || []
  const details = rows.find(row => row.videoSecondaryInfoRenderer)?.videoSecondaryInfoRenderer
  const ownerId = details?.owner?.videoOwnerRenderer?.navigationEndpoint?.browseEndpoint?.browseId
  if (page.currentVideoEndpoint?.watchEndpoint?.videoId !== videoId || ownerId !== channelId) return ''
  const text = details.attributedDescription?.content || details.description?.simpleText ||
    details.description?.runs?.map(run => run.text).join('')
  return boundedText(text, 4000)
}

function channelDescription(html, channelId) {
  const profile = publicPageData(html).metadata?.channelMetadataRenderer
  return profile?.externalId === channelId ? boundedText(profile.description, 1000) : ''
}

// The upload already has a verified catalogue title. A missing description
// degrades that one input only; it must never prevent saving the private draft.
export function fetchClassificationMetadata({channelId, sourceVideoId},
    {proxyFor = windowsProxy, request = publicRequest} = {}) {
  if (!/^UC[\w-]{22}$/.test(channelId) || !/^[\w-]{11}$/.test(sourceVideoId)) {
    throw Error('分类资料的来源编号无效')
  }
  const watch = site + '/watch?v=' + sourceVideoId
  let proxy
  try { proxy = proxyFor(watch) } catch { return {} }
  function read(url, parse) {
    for (let attempt = 0; attempt < 2; attempt++) {
      let html
      try { html = request(url, proxy, undefined, 10) } catch { continue }
      try { return parse(html, channelId, sourceVideoId) } catch { return '' }
    }
    return ''
  }
  const video = read(watch, videoDescription)
  const channel = read(site + '/channel/' + channelId + '/videos', channelDescription)
  return {...(video && {videoDescription:video}), ...(channel && {channelDescription:channel})}
}
