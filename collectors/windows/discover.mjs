import {primary} from './station-config.mjs'
import fs from 'node:fs'
import path from 'node:path'
import net from 'node:net'
import { createHash, randomUUID } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const script = fileURLToPath(import.meta.url)
const home = path.resolve(process.env.HUIBEI_QUEUE_HOME || path.join(path.dirname(script), '.collector'))
const stateFile = path.join(home, 'channel-state.json')
const channel = primary.url
const channelId = primary.id
const videoId = /^[A-Za-z0-9_-]{11}$/

function load() {
  try { return JSON.parse(fs.readFileSync(stateFile, 'utf8')) }
  catch (error) { if (error.code !== 'ENOENT') throw error }
}

function save(state) {
  fs.mkdirSync(home, { recursive: true })
  const tmp = path.join(home, 'channel-' + randomUUID() + '.tmp')
  try {
    fs.writeFileSync(tmp, JSON.stringify(state, null, 2), { encoding: 'utf8', flush: true })
    fs.renameSync(tmp, stateFile)
  } finally { fs.rmSync(tmp, { force: true }) }
}

function baseline(entries, now) {
  return { channel, channelId, baselineAt: now, lastSuccess: now, frontier: entries.map(e => e.id), pending: [], gap: null }
}

export function windowsProxy(url = channel) {
  const cmd = "$url=[uri]$env:HUIBEI_DIRECTORY_URL; $proxy=[Net.WebRequest]::GetSystemWebProxy().GetProxy($url); if($proxy -and $proxy -ne $url){ $proxy.AbsoluteUri }"
  const p = spawnSync('powershell.exe', ['-NoProfile','-NonInteractive','-Command', cmd], {
    windowsHide: true, encoding: 'utf8', timeout: 12000, env: {...process.env, HUIBEI_DIRECTORY_URL:url}
  })
  if (p.error || p.status !== 0) throw Error('未能读取 Windows 当前用户代理设置')
  return p.stdout.trim()
}

export function publicRequest(url, proxy, body, maxSeconds = 35) {
  const args = ['-q', '--silent', '--show-error', '--fail', '--proto', '=https',
    '--connect-timeout', '12', '--max-time', String(maxSeconds), '--compressed', '--proxy', proxy]
  if (body) args.push('--header', 'Content-Type: application/json', '--data-binary', '@-')
  args.push('--', url)
  const result = spawnSync('curl.exe', args, { windowsHide: true, encoding: 'utf8', timeout: (maxSeconds + 5) * 1000,
    maxBuffer: 12 * 1024 * 1024, input: body ? JSON.stringify(body) : undefined })
  if (result.error || result.status !== 0) {
    throw Error('频道目录读取失败 (' + (result.error?.code || result.status) + ')，原有检查点已保留')
  }
  return result.stdout
}

export function parsePublicPage(html) {
  const match = html.match(/var\s+ytInitialData\s*=\s*(\{[\s\S]*?\})\s*;?\s*<\/script>/)
  if (!match) throw Error('无法读取公开目录，检查点已保留')
  const data = JSON.parse(match[1])
  if (data.metadata?.channelMetadataRenderer?.externalId !== channelId) {
    throw Error('频道 ID 与授权来源不一致或缺失，原有检查点已保留')
  }
  const tabs = data.contents?.twoColumnBrowseResultsRenderer?.tabs || []
  const tab = tabs.map(t => t.tabRenderer).find(t => t?.selected)
  const tabPath = tab?.endpoint?.commandMetadata?.webCommandMetadata?.url
  if (!/\/videos\/?(?:\?.*)?$/.test(tabPath || '')) throw Error('页面不是已选中的视频栏目')
  return parseCards(tab.content?.richGridRenderer?.contents || [])
}

function parseCards(items) {
  const entries = []
  let nextCommand
  for (const item of items) {
    if (item.continuationItemRenderer) nextCommand = item.continuationItemRenderer.continuationEndpoint
    const content = item.richItemRenderer?.content
    if (!content || content.shortsLockupViewModel || content.reelItemRenderer) continue
    const card = content.lockupViewModel
    const legacy = content.videoRenderer
    const target = card?.rendererContext?.commandContext?.onTap?.innertubeCommand || legacy?.navigationEndpoint
    const href = target?.commandMetadata?.webCommandMetadata?.url
    if (!href) throw Error('视频目录出现无法识别的条目，检查点已保留')
    const url = new URL(href, channel)
    if (url.pathname.startsWith('/shorts/')) continue
    const id = url.searchParams.get('v')
    if (url.origin !== new URL(channel).origin || url.pathname !== '/watch' || !videoId.test(id || '')) {
      throw Error('视频条目未提供可核实的播放链接')
    }
    const title = card?.metadata?.lockupMetadataViewModel?.title?.content || legacy?.title?.runs?.map(r => r.text).join('') || ''
    entries.push({ id, title })
  }
  if (!entries.length) throw Error('公开视频目录为空，原有检查点已保留')
  return { entries, nextCommand }
}

export function publicDirectory() {
  const proxy = windowsProxy()
  const html = publicRequest(channel, proxy)
  const first = parsePublicPage(html)
  const used = new Set()
  function page({entries, nextCommand}) {
    if (!nextCommand) return { entries }
    return { entries, next() {
      const token = nextCommand.continuationCommand?.token
      const api = nextCommand.commandMetadata?.webCommandMetadata?.apiUrl
      if (api !== '/youtubei/v1/browse' || !token || used.has(token)) throw Error('公开列表未提供有效的新翻页入口')
      used.add(token)
      const config = html.match(/ytcfg\.set\((\{[\s\S]*?\})\);/)
      const client = config && JSON.parse(config[1]).INNERTUBE_CONTEXT?.client
      if (!client?.clientName || !client.clientVersion) throw Error('公开列表不含翻页所需的上下文')
      const { clientName, clientVersion, hl, gl } = client
      const body = { context: { client: { clientName, clientVersion, hl, gl } }, continuation: token }
      const result = JSON.parse(publicRequest(new URL(api, channel).href, proxy, body))
      const action = result.onResponseReceivedActions?.find(a => a.appendContinuationItemsAction)
      if (!action) throw Error('公开列表未返回下一页')
      return page(parseCards(action.appendContinuationItemsAction.continuationItems))
    } }
  }
  return page(first)
}

export function sweep(previous, list, now = new Date().toISOString()) {
  const known = new Set(previous?.frontier || [])
  if (previous && (previous.channel !== channel || (previous.channelId && previous.channelId !== channelId))) {
    throw Error('原有检查点属于另一个频道')
  }
  let page = list()
  const entries = [...page.entries]
  if (!entries.length) throw Error('公开目录为空')
  if (!previous) return baseline(entries, now)
  const frontier = entries.map(e => e.id)
  let boundary = entries.findLastIndex(e => known.has(e.id))
  const intervals = previous.gap?.intervals || []
  while (boundary < 0 && page.next) {
    try { page = page.next() }
    catch (error) {
      return { ...previous, channelId, lastCheckedAt: now, gap: { intervals, retry: true,
        detail: '公开目录翻页未完成：' + error.message + '。下次检查从原有边界重新补扫。' } }
    }
    const index = page.entries.findLastIndex(e => known.has(e.id))
    if (index >= 0) boundary = entries.length + index
    entries.push(...page.entries)
  }
  if (boundary < 0) {
    return { ...previous, channelId, lastCheckedAt: now, frontier, gap: {
      detail: '公开目录结束仍无旧检查点，需人工核对两次检查之间的视频。',
      intervals: [...intervals, { from: previous.lastSuccess, to: now,
        previousHead: previous.frontier[0], visibleAtReturn: entries.slice(0, frontier.length) }]
    } }
  }
  const recorded = new Set([...known, ...previous.pending.map(e => e.id)])
  const added = []
  for (const entry of entries.slice(0, boundary).reverse()) {
    if (recorded.has(entry.id)) continue
    recorded.add(entry.id)
    added.push({ ...entry, url: 'https://www.youtube.com/watch?v=' + entry.id,
      discoveredAt: now, state: 'awaiting_doremitech' })
  }
  const gap = intervals.length ? { intervals, detail: '存在需人工核对的历史补扫区间。' } : null
  return { ...previous, channelId, lastCheckedAt: now, lastSuccess: gap ? previous.lastSuccess : now,
    gap, frontier, pending: [...previous.pending, ...added] }
}

async function exclusive(fn) {
  const lockId = createHash('sha256').update(stateFile.toLowerCase()).digest('hex').slice(0, 24)
  const lock = net.createServer()
  try {
    await new Promise((resolve, reject) => lock.once('error', reject).listen('\\\\.\\pipe\\huibei-channel-' + lockId, resolve))
    return fn()
  } finally { if (lock.listening) lock.close() }
}

export function scanPersisted(list, now) {
  const state = sweep(load(), list, now)
  save(state)
  return state
}

async function main() {
  const [cmd = 'scan', selected] = process.argv.slice(2)
  if (cmd === 'status') return load() || { channel, state: '尚未建立基线' }
  if (!channelId) return {configured:false,pending:0}
  if (cmd === 'enqueue') return exclusive(() => {
    if (!videoId.test(selected || '')) throw Error('请给出授权频道的 11 位视频 ID')
    const state = load()
    if (state?.channel !== channel || state.channelId !== channelId) throw Error('请先核对频道基线')
    if (state.pending.some(r => r.id === selected)) return {id:selected,alreadyListed:true}
    let page = publicDirectory()
    for (;;) {
      const entry = page.entries.find(row => row.id === selected)
      if (entry) {
        state.pending.push({...entry,url:'https://www.youtube.com/watch?v='+selected,
          discoveredAt:new Date().toISOString(),state:'awaiting_doremitech'})
        save(state)
        return entry
      }
      if (!page.next) throw Error('该 ID 不在授权频道的公开正片目录中')
      page = page.next()
    }
  })
  if (cmd !== 'scan') throw Error('支持 scan / status')
  return exclusive(() => {
    const state = scanPersisted(publicDirectory)
    return { channel, lastSuccess: state.lastSuccess, pending: state.pending.length, gap: state.gap }
  })
}

if (process.argv[1] && path.resolve(process.argv[1]) === script) {
  try { console.log(JSON.stringify(await main(), null, 2)) }
  catch (error) { console.error(error.message); process.exitCode = 1 }
}
