import {primary} from './station-config.mjs'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { fileURLToPath } from 'node:url'
import { createHash, randomUUID } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { DatabaseSync } from 'node:sqlite'
import { readCompleted } from './doremitech-records.mjs'
import { partnerMediaJob, partnerMediaJobs } from './partner-media.mjs'
import {readWorkbenchConfig} from './workbench-api.mjs'

const projectRoot = path.dirname(fileURLToPath(import.meta.url))
const home = path.resolve(process.env.HUIBEI_QUEUE_HOME || path.join(projectRoot, '.collector'))
const objects = path.join(home, 'media')
const manifestOnly = process.argv[2] === 'handoff'
if (!manifestOnly) fs.mkdirSync(objects, { recursive: true })
const database = path.join(home, 'queue.sqlite')
if (manifestOnly && !fs.existsSync(database)) { console.error('本地队列尚未建立'); process.exit(1) }
const db = new DatabaseSync(database, {readOnly:manifestOnly})
if (manifestOnly) db.exec('PRAGMA busy_timeout=15000; PRAGMA query_only=ON')
else db.exec(`
  PRAGMA busy_timeout=15000;
  PRAGMA journal_mode=WAL;
  PRAGMA synchronous=FULL;
  CREATE TABLE IF NOT EXISTS settings (k TEXT PRIMARY KEY, v TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS allowed (
    p TEXT PRIMARY KEY COLLATE NOCASE, kind TEXT NOT NULL, source TEXT);
  CREATE TABLE IF NOT EXISTS sandbox_outputs (p TEXT PRIMARY KEY COLLATE NOCASE);
  CREATE TABLE IF NOT EXISTS observations (
    p TEXT PRIMARY KEY COLLATE NOCASE, fingerprint TEXT NOT NULL,
    since INTEGER NOT NULL, phase TEXT NOT NULL, detail TEXT);
  CREATE TABLE IF NOT EXISTS queue (
    sha256 TEXT PRIMARY KEY, name TEXT NOT NULL, bytes INTEGER NOT NULL,
    seconds REAL NOT NULL, video TEXT NOT NULL, audio TEXT,
    created TEXT NOT NULL, state TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS sources (source TEXT PRIMARY KEY, sha256 TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS source_channels (source TEXT PRIMARY KEY, channel_id TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS partner_files (
    source TEXT PRIMARY KEY, p TEXT NOT NULL UNIQUE COLLATE NOCASE, stamp TEXT NOT NULL,
    title TEXT NOT NULL, kind TEXT NOT NULL);
`)
const get = (sql, ...args) => db.prepare(sql).get(...args)
const all = (sql, ...args) => db.prepare(sql).all(...args)
const run = (sql, ...args) => db.prepare(sql).run(...args)
const setting = (key) => get('SELECT v FROM settings WHERE k=?', key)?.v
const set = (key, value) => run('INSERT OR REPLACE INTO settings VALUES (?,?)', key, value)
const paused = () => setting('paused') === '1'
const now = () => new Date().toISOString()
const settleMs = 10000
const youtubeChannel = primary.url
const youtubeChannelId = primary.id

function channelVideoIds() {
  // This specific pilot ID was observed on the channel-ID-verified Videos page
  // before the queue began persisting channel membership.
  const ids = new Set(primary.verifiedSample?[primary.verifiedSample]:[])
  if (!youtubeChannelId) return ids
  const stateFile = path.join(home,'channel-state.json')
  if (!fs.existsSync(stateFile)) return ids
  const state = JSON.parse(fs.readFileSync(stateFile,'utf8'))
  if (state.channel !== youtubeChannel || state.channelId !== youtubeChannelId) return ids
  for (const id of state.frontier) ids.add(id)
  for (const item of state.pending)
    if (item.url === 'https://www.youtube.com/watch?v=' + item.id) ids.add(item.id)
  return ids
}

function rememberChannels() {
  const missing = all(`SELECT s.source FROM sources s LEFT JOIN source_channels c ON c.source=s.source
    WHERE c.source IS NULL AND s.source GLOB 'youtube:*'`)
  if (!missing.length) return
  const ids = channelVideoIds()
  const matched = missing.filter(row => ids.has(row.source.slice('youtube:'.length)))
  if (matched.length) transaction(() => {
    for (const row of matched) run('INSERT OR IGNORE INTO source_channels VALUES (?,?)', row.source, youtubeChannelId)
  })
}

function handoff(videoId) {
  if (!/^[A-Za-z0-9_-]{11}$/.test(videoId || '')) throw Error('请提供 11 位 YouTube 视频 ID')
  const source = 'youtube:' + videoId
  const row = get('SELECT q.* FROM sources s JOIN queue q ON q.sha256=s.sha256 WHERE s.source=?', source)
  if (!row) throw Error('该来源尚无已校验的本地队列记录')
  const hasHistory = get("SELECT 1 FROM sqlite_master WHERE type='table' AND name='source_channels'")
  const history = hasHistory && get('SELECT channel_id FROM source_channels WHERE source=?', source)
  const channelId = history?.channel_id || (channelVideoIds().has(videoId) ? youtubeChannelId : null)
  if (!channelId) throw Error('未找到该视频属于授权频道的已核实记录')
  const job = partnerMediaJob(home, videoId)
  if (job && job.channelId !== channelId) throw Error('来源频道记录冲突，需核对')
  let partner
  const enrolled=get("SELECT 1 FROM sqlite_master WHERE type='table' AND name='partner_files'") &&
    get('SELECT p, title, kind FROM partner_files WHERE source=?', source)
  if (channelId !== youtubeChannelId || enrolled) {
    partner = enrolled
    if (job?.channelId !== channelId || !partner || job.kind !== partner.kind)
      throw Error('合作视频当前没有可交接的授权来源记录')
  } else if (job && readWorkbenchConfig(home)?.environment==='production') partner={p:row.name,title:job.title,kind:job.kind}
  if (!/^[a-f\d]{64}$/.test(row.sha256)) throw Error('队列中的 SHA-256 格式无效')
  const localPath = path.join(objects, row.sha256 + '.mp4')
  const blob = fs.lstatSync(localPath, { throwIfNoEntry:false })
  if (!blob?.isFile() || blob.size !== row.bytes || blob.size <= 0)
    throw Error('持久 MP4 副本缺失或大小与入队记录不符')
  return {
    platform:'youtube', sourcePlatform:'youtube', channelId, videoId,
    sourceUrl:'https://www.youtube.com/watch?v=' + videoId,
    originalName:partner ? path.basename(partner.p) : row.name,
    ...(partner ? {title:partner.title, kind:partner.kind} : {}),
    localPath, sha256:row.sha256, bytes:row.bytes,
    seconds:row.seconds, videoCodec:row.video, audioCodec:row.audio
  }
}

function transaction(fn) {
  db.exec('BEGIN IMMEDIATE')
  try {
    const result = fn()
    db.exec('COMMIT')
    return result
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
}

function pathIsInside(parent, child) {
  const rel = path.relative(parent, child)
  return rel === '' || (!rel.startsWith('..' + path.sep) && rel !== '..' && !path.isAbsolute(rel))
}

function sandboxOutputs() {
  const channel = path.join(projectRoot, 'downloads', primary.directory)
  const shared = path.join(projectRoot, 'downloads', 'youtube-sandbox')
  // The trial and the collector keep writing to these paths even if a session
  // disappears between delivery of an MP4 and inspection of its completion row.
  const roots = new Set([path.join(channel, 'sandbox'), shared])
  if(primary.verifiedSample)roots.add(path.join(channel,primary.verifiedSample))
  for (const name of ['sandbox-opening.json', 'sandbox-binding.json']) {
    let output
    try { output = JSON.parse(fs.readFileSync(path.join(home, name), 'utf8')).outputDirectory }
    catch (e) { if (e.code === 'ENOENT') continue; throw e }
    if (typeof output !== 'string' || !path.isAbsolute(output) ||
        !(pathIsInside(channel, output) || pathIsInside(shared, output)))
      throw Error('沙盒输出目录配置无效，无法安全扫描目录')
    if (!roots.has(path.resolve(output))) run('INSERT OR IGNORE INTO sandbox_outputs VALUES (?)', path.resolve(output))
  }
  // A rotated or closed binding must not turn its former output into a general inbox.
  for (const row of all('SELECT p FROM sandbox_outputs')) roots.add(row.p)
  for (const dir of [...roots]) if (fs.existsSync(dir)) roots.add(fs.realpathSync(dir))
  const directories = [...roots]
  return p => {
    if (directories.some(dir => pathIsInside(dir, p))) return true
    if (!fs.existsSync(p)) return false
    const real = fs.realpathSync(p)
    return directories.some(dir => pathIsInside(dir, real))
  }
}

const hasVideoId = source => /^youtube:[A-Za-z0-9_-]{11}$/.test(source || '')

function allow(kind, input, source, partner) {
  if (!input || !path.isAbsolute(input)) throw Error('请提供绝对路径')
  const p = path.resolve(input)
  if (pathIsInside(home, p)) throw Error('队列内部文件不能作为输入')
  if (kind === 'file' && path.extname(p).toLowerCase() !== '.mp4') throw Error('仅接收 MP4')
  if (kind === 'dir' && !fs.statSync(p).isDirectory()) throw Error('专用下载目录不存在')
  const mapped = kind === 'file' && sandboxOutputs()(p)
  return transaction(() => {
    const existing = get('SELECT * FROM allowed WHERE p=?', p)
    if (mapped && !hasVideoId(source || existing?.source)) throw Error('沙盒成品需绑定具体的 YouTube 视频 ID')
    if (existing?.source && source && existing.source !== source) throw Error('该路径已绑定其他源 ID')
    const assigned = source || existing?.source || null
    if (partner) {
      const job = partnerMediaJobs(home).get(source.slice('youtube:'.length))
      if (!mapped || job?.channelId !== partner) throw Error('沙盒成品缺少匹配的合作频道授权')
      const history = get('SELECT channel_id FROM source_channels WHERE source=?', source)
      if ((channelVideoIds().has(job.id) && partner!==youtubeChannelId) || (history && history.channel_id !== job.channelId) ||
          (!history && get('SELECT 1 FROM sources WHERE source=?', source)))
        throw Error('该来源 ID 已有不同或未核实的频道绑定')
      const owner = get('SELECT * FROM partner_files WHERE source=? OR p=?',source,p)
      if (owner && (owner.p.toLowerCase() !== p.toLowerCase() || owner.source !== source))
        throw Error('成品路径或合作视频来源存在冲突')
      const stamp = fingerprint(p)
      if (owner && owner.stamp !== stamp) throw Error('此前已绑定的合作成品发生变化，需核对')
      run('INSERT OR IGNORE INTO source_channels VALUES (?,?)',source,job.channelId)
      run('INSERT OR IGNORE INTO partner_files VALUES (?,?,?,?,?)',source,p,stamp,job.title,job.kind)
    }
    run('INSERT OR REPLACE INTO allowed VALUES (?,?,?)', p, kind, assigned)
    if (source && !existing?.source) run('DELETE FROM observations WHERE p=?', p)
    return { allowed:p, kind, source:assigned }
  })
}

function collectFiles(errors, client) {
  const found = new Map()
  const needsBinding = sandboxOutputs()
  function walk(directory, root) {
    if (pathIsInside(home, directory) || needsBinding(directory)) return
    try {
      for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
        const p = path.join(directory, entry.name)
        if (entry.isSymbolicLink() || pathIsInside(home, p)) continue
        if (entry.isDirectory()) walk(p, root)
        else if (entry.isFile() && path.extname(p).toLowerCase() === '.mp4' &&
          pathIsInside(root, fs.realpathSync(p))) found.set(p.toLowerCase(), { p, source: null })
      }
    } catch (e) { errors.push({ path: directory, error: e.message }) }
  }
  const rules = all('SELECT * FROM allowed')
  for (const rule of rules.filter(r => r.kind === 'dir')) {
    try { walk(rule.p, fs.realpathSync(rule.p)) }
    catch (e) { errors.push({ path: rule.p, error: e.message }) }
  }
  for (const rule of rules.filter(r => r.kind === 'file')) {
    if (needsBinding(rule.p) && !hasVideoId(rule.source)) continue
    found.set(rule.p.toLowerCase(), { p: rule.p, source: rule.source })
  }
  const appDb = setting('doremitech_db')
  if (appDb) {
    try {
      const records = readCompleted(appDb, home)
      client.available = records.available
      client.unresolved_ids = records.unresolved
      const conflicts = new Set()
      for (const record of records.matches) {
        if (pathIsInside(home, record.p) || needsBinding(record.p)) continue
        const key = record.p.toLowerCase()
        const prior = found.get(key)?.source
        if (prior && prior !== record.source) conflicts.add(key)
        found.set(key, record)
      }
      for (const key of conflicts) {
        errors.push({ path: found.get(key).p, error: '同一成品路径关联多个来源，需核对' })
        found.delete(key)
      }
    } catch (e) { errors.push({ path: appDb, error: e.message }) }
  }
  const files = all('SELECT f.*, c.channel_id FROM partner_files f JOIN source_channels c ON c.source=f.source')
  if (files.length) {
    const bySource = new Map(files.map(file=>[file.source,file]))
    for (const [key,match] of found) {
      const file = bySource.get(match.source)
      if (!file) continue
      // Enrollment durably binds this exact fingerprint and source. A network
      // outage after the download must not interrupt settling and decoding.
      if (key !== file.p.toLowerCase()) found.delete(key)
      else match.enrolledStamp = file.stamp
    }
  }
  return Array.from(found.values())
}

function fingerprint(p) {
  const s = fs.lstatSync(p, { bigint: true })
  if (!s.isFile() || s.isSymbolicLink()) throw Error('输入类型不符')
  return [s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs].join('/')
}

function mediaTool(name, args) {
  const exe = setting(name) || name
  const result = spawnSync(exe, args, { encoding: 'utf8', windowsHide: true, timeout: 6 * 3600000 })
  if (result.error) throw result.error
  if (result.status !== 0) throw new Error(name + ' 校验失败 ' +
    (result.stderr?.trim().slice(-900) || String(result.status)))
  return result.stdout
}

function verifyMedia(p) {
  const report = JSON.parse(mediaTool('ffprobe',
    ['-v', 'error', '-show_format', '-show_streams', '-of', 'json', p]))
  const video = report.streams?.find(s => s.codec_type === 'video' && !s.disposition?.attached_pic)
  const audio = report.streams?.find(s => s.codec_type === 'audio')
  const seconds = Number(report.format?.duration)
  const brand = report.format?.tags?.major_brand || ''
  if (!report.format?.format_name?.split(',').includes('mp4') ||
      !/^(iso.|mp4.|avc1|hvc1|hev1|av01|dash|M4V |MSNV|cmf.)$/i.test(brand) ||
      !video?.width || !video?.height || !Number.isFinite(seconds) || seconds <= 0) {
    throw Error('未识别到有效的 MP4 视频轨、品牌标记或时长')
  }
  const args = ['-nostdin', '-v', 'error', '-xerror', '-threads', '1', '-i', p,
    '-map', '0:' + video.index]
  if (audio) args.push('-map', '0:' + audio.index)
  args.push('-threads', '1', '-abort_on', 'empty_output', '-f', 'null', '-')
  mediaTool('ffmpeg', args)
  return { video: video.codec_name, audio: audio?.codec_name || null, seconds }
}

function stageFile(input, tmp) {
  fs.copyFileSync(input, tmp, fs.constants.COPYFILE_EXCL)
  const file = fs.openSync(tmp, 'r+')
  const hash = createHash('sha256')
  const buf = Buffer.alloc(1024 * 1024)
  try {
    fs.fsyncSync(file)
    let count
    while ((count = fs.readSync(file, buf)) > 0) hash.update(buf.subarray(0, count))
  } finally { fs.closeSync(file) }
  return hash.digest('hex')
}

function checkFile({ p, source, enrolledStamp }) {
  let stamp
  try { stamp = fingerprint(p) }
  catch (e) {
    if (e.code === 'ENOENT') return 'missing'
    throw e
  }
  const seen = get('SELECT * FROM observations WHERE p=?', p)
  if (enrolledStamp && stamp !== enrolledStamp) throw Error('合作视频的已完成文件已变化，需核对来源')
  if (seen?.fingerprint !== stamp) {
    run('INSERT OR REPLACE INTO observations VALUES (?,?,?,?,NULL)',
      p, stamp, Date.now(), 'settling')
    return 'settling'
  }
  if (seen.phase === 'queued' && fs.existsSync(path.join(objects, seen.detail + '.mp4'))) {
    if (source) run('INSERT OR IGNORE INTO sources VALUES (?,?)', source, seen.detail)
    return 'known'
  }
  if (Date.now() - seen.since < settleMs) return 'settling'

  const tmp = path.join(objects, '.stage-' + randomUUID())
  const updatePhase = (phase, detail) => run(
    'UPDATE observations SET phase=?,detail=? WHERE p=? AND fingerprint=?', phase, detail, p, stamp)
  try {
    const sha = stageFile(p, tmp)
    if (fingerprint(p) !== stamp) return 'changing'
    const blob = path.join(objects, sha + '.mp4')
    const known = get('SELECT sha256 FROM queue WHERE sha256=?', sha)
    const sourceMatch = source && get('SELECT sha256 FROM sources WHERE source=?', source)
    const reused = Boolean(known && fs.existsSync(blob))
    const metadata = !reused && (!sourceMatch || sourceMatch.sha256 === sha) ? verifyMedia(tmp) : null
    if (fingerprint(p) !== stamp) return 'changing'
    return transaction(() => {
      if (paused()) return 'paused'
      const mapped = source && get('SELECT sha256 FROM sources WHERE source=?', source)
      const canonical = mapped?.sha256 || sha
      const recorded = get('SELECT sha256 FROM queue WHERE sha256=?', canonical)
      if (canonical === sha) {
        // The immutable object is committed before its queue row. A crash in
        // between leaves the source available for the next scan to reconcile.
        if (!recorded || !fs.existsSync(blob)) fs.renameSync(tmp, blob)
        if (metadata) run('INSERT OR IGNORE INTO queue VALUES (?,?,?,?,?,?,?,?)',
          sha, path.basename(p), fs.statSync(blob).size, metadata.seconds, metadata.video,
          metadata.audio, now(), 'waiting_backend')
        if (source) run('INSERT OR IGNORE INTO sources VALUES (?,?)', source, sha)
      }
      updatePhase('queued', canonical)
      return recorded ? 'duplicate' : 'queued'
    })
  } catch (e) {
    updatePhase('retry', e.message.slice(-1200))
    throw e
  } finally {
    try { fs.unlinkSync(tmp) } catch (e) { if (e.code !== 'ENOENT') throw e }
  }
}

function scan() {
  if (paused()) return { paused: true }
  try { os.setPriority(0, os.constants.priority.PRIORITY_BELOW_NORMAL) } catch {}
  const counts = {}
  const errors = []
  const client = {}
  // Only expired private staging files from interrupted scans are reclaimed.
  for (const entry of fs.readdirSync(objects, { withFileTypes: true })) {
    if (!entry.isFile() || !/^\.stage-[\da-f-]{36}$/.test(entry.name)) continue
    const p = path.join(objects, entry.name)
    try {
      const info = fs.statSync(p)
      if (Date.now() - Math.max(info.ctimeMs, info.birthtimeMs) > 86400000) fs.unlinkSync(p)
    } catch (e) { if (e.code !== 'ENOENT') errors.push({ path: p, error: e.message }) }
  }
  for (const file of collectFiles(errors, client)) {
    if (paused()) break
    try {
      const outcome = checkFile(file)
      counts[outcome] = (counts[outcome] || 0) + 1
    } catch (e) { errors.push({ path: file.p, error: e.message }) }
  }
  try { rememberChannels() } catch (e) { errors.push({path:path.join(home,'channel-state.json'),error:e.message}) }
  const summary = { at: now(), counts, doremitech: client, errorCount: errors.length, errors: errors.slice(0, 10) }
  set('last_scan', JSON.stringify(summary))
  if (errors.length) process.exitCode = 1
  return summary
}

function status() {
  return {
    paused: paused(), allowed: all('SELECT * FROM allowed'),
    last_scan: JSON.parse(setting('last_scan') || 'null'),
    waiting_backend: get("SELECT count(*) AS n FROM queue WHERE state='waiting_backend'").n,
    source_ids: all('SELECT source FROM sources ORDER BY source').map(r => r.source),
    source_channels: Object.fromEntries(all('SELECT source, channel_id FROM source_channels').map(r=>[r.source,r.channel_id])),
    media_directory: objects,
    recent: all('SELECT * FROM queue ORDER BY created DESC LIMIT 10'),
    retry: all("SELECT p, detail FROM observations WHERE phase='retry' LIMIT 10")
  }
}

function dispatch([cmd, arg, extra, channelId]) {
  switch (cmd) {
    case 'allow-file': return allow('file', arg, extra)
    case 'allow-partner-file':
      if (!channelId || !hasVideoId(extra)) throw Error('合作成品需要来源 ID 和频道 ID')
      return allow('file', arg, extra, channelId)
    case 'allow-dir': return allow('dir', arg)
    case 'set-doremitech-db':
      if (!arg || !path.isAbsolute(arg) || !fs.statSync(arg).isFile()) throw Error('请提供客户端任务库完整路径')
      set('doremitech_db', path.resolve(arg))
      return { doremitech_db: path.resolve(arg) }
    case 'set-tools':
      if (![arg, extra].every(p => p && path.isAbsolute(p) && fs.statSync(p).isFile()))
        throw Error('请依次提供 ffprobe 和 ffmpeg 的绝对路径')
      transaction(() => { set('ffprobe', arg); set('ffmpeg', extra) })
      return { ffprobe: arg, ffmpeg: extra }
    case 'scan': return scan()
    case 'handoff': return handoff(arg)
    case 'status': return status()
    case 'pause': set('paused', '1'); return { paused: true }
    case 'resume': set('paused', '0'); return { paused: false }
    default: throw Error('使用 scan / status / pause / resume / allow-file <MP4> [源ID] / allow-dir <专用目录> / set-tools <ffprobe> <ffmpeg>')
  }
}

try {
  console.log(JSON.stringify(dispatch(process.argv.slice(2)), null, 2))
} catch (e) {
  console.error(e.message)
  process.exitCode = 1
} finally { db.close() }
