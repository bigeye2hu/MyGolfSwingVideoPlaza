import {primary} from './station-config.mjs'
import fs from 'node:fs'
import path from 'node:path'
import net from 'node:net'
import { createHash, randomUUID } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { partnerMediaJobs } from './partner-media.mjs'
import {readWorkbenchConfig} from './workbench-api.mjs'

const script = fileURLToPath(import.meta.url)
const root = path.dirname(script)
const home = path.resolve(process.env.HUIBEI_QUEUE_HOME || path.join(root, '.collector'))
const checkpoint = path.join(home, 'sandbox-worker.json')
const channel = primary.url
const channelId = primary.id
const guid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i
const validId = /^[A-Za-z0-9_-]{11}$/

function read(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) }
  catch (error) { if (error.code !== 'ENOENT') throw error }
}

function below(parent, file) {
  const rel = path.relative(parent, file)
  return rel && !path.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + path.sep)
}

function checkedBinding(value) {
  if (!value) return null
  if (value.version !== 1 || !guid.test(value.sandboxId) || !guid.test(value.marker) ||
      !path.isAbsolute(value.outputDirectory)) throw Error('沙盒绑定无效，需要重新核对')
  const output = fs.realpathSync(value.outputDirectory)
  const mappedRoots = [primary.directory,'youtube-sandbox'].map(name=>path.join(root,'downloads',name))
  if (!mappedRoots.some(p => fs.existsSync(p) && (fs.realpathSync(p) === output || below(fs.realpathSync(p), output))))
    throw Error('沙盒输出目录超出已配置的下载目录')
  return { ...value, outputDirectory: output }
}

function command(program, args, opts = {}) {
  return spawnSync(program, args, { cwd: root, encoding: 'utf8', windowsHide: true, timeout: 30000, ...opts })
}

function local(...args) {
  const p = command(process.execPath, ['--disable-warning=ExperimentalWarning', path.join(root, 'collector.mjs'), ...args])
  if (p.error || p.status !== 0) throw Error(p.error?.message || p.stderr || '本地队列读取失败')
  return JSON.parse(p.stdout)
}

function save(current) {
  const tmp = checkpoint + '.' + randomUUID() + '.tmp'
  fs.writeFileSync(tmp, JSON.stringify(current, null, 2), { flush: true })
  try { fs.renameSync(tmp, checkpoint) } finally { fs.rmSync(tmp, { force: true }) }
}

// Ship only the guest executable and the files used by the standalone Microsoft CLI.
// The mapping is read-only in the guest, and the CLI never runs against the host.
function stage() {
  const source = path.join(root, 'DoremiGuestWorker.cs')
  const cliFolder = path.join(home, 'winapp-cli')
  const files = ['winapp.exe','WinApp.DevTools.Managed.dll','WinApp.DevTools.Native.dll',
    'libHarfBuzzSharp.dll','libSkiaSharp.dll','winapp-devtools-schema.json']
  const hash = createHash('sha256').update(fs.readFileSync(source))
  for (const name of files) {
    const s = fs.statSync(path.join(cliFolder, name))
    hash.update(name + '/' + s.size + '/' + s.mtimeMs)
  }
  const version = 'worker-' + hash.digest('hex').slice(0, 16)
  const share = path.join(home, 'sandbox-setup')
  const staged = path.join(share, version)
  if (!fs.existsSync(path.join(staged, '.ready'))) {
    const tmp = fs.mkdtempSync(path.join(home, '.guestbuild-'))
    try {
      const compiler = path.join(process.env.SystemRoot, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe')
      const result = command(compiler, ['/nologo', '/target:winexe', '/platform:x64',
        '/r:System.Web.Extensions.dll', '/r:System.Windows.Forms.dll', '/r:System.Drawing.dll',
        '/out:' + path.join(tmp, 'Guest.exe'), source])
      if (result.error || result.status !== 0) throw Error(result.error?.message || result.stdout || '来宾工具编译失败')
      fs.mkdirSync(staged, {recursive:true})
      for (const name of files) fs.copyFileSync(path.join(cliFolder, name), path.join(staged, name))
      fs.copyFileSync(path.join(tmp, 'Guest.exe'), path.join(staged, 'Guest.exe'))
      fs.writeFileSync(path.join(staged, '.ready'), version, {flush:true})
    } finally {
      if (fs.existsSync(tmp) && below(fs.realpathSync(home), fs.realpathSync(tmp)))
        fs.rmSync(tmp, { recursive: true })
    }
  }
  return 'C:\\DoremiSetup\\' + version + '\\Guest.exe'
}

function guest(binding, id, action) {
  const tool = stage()
  const nonce = randomUUID()
  const report = path.join(binding.outputDirectory, '.huibei-' + nonce + '.json')
  try {
    const result = command('wsb.exe', ['exec', '--id', binding.sandboxId, '--run-as', 'ExistingLogin',
      '--command', [tool, binding.marker, nonce, id, action].join(' ')], { timeout: 45000 })
    const reply = read(report)
    if (result.error || result.status !== 0 || reply?.request !== nonce || reply?.id !== id) {
      // The sandbox can shut down between the initial check and the guest reply.
      if (!bindingIsLive(binding)) return waitingSandbox(id)
      const reason = result.error?.code || (result.status ? '退出码 ' + result.status : '缺少来宾回执')
      throw Error('已绑定沙盒未返回可核实的结果（' + reason + '），请检查原实例、绑定标记和目录映射')
    }
    return reply
  } finally { fs.rmSync(report, { force: true }) }
}

function waitingSandbox(id) {
  return {state:'waiting_sandbox', activeId:id, detail:'专用沙盒尚未运行或绑定。方便时运行 node station.mjs sandbox 后继续。'}
}

export function pendingCatalog(discovered, partners, localStatus, journal) {
  if (discovered && (discovered.channel !== channel || discovered.channelId !== channelId))
    throw Error('原有频道授权检查点不匹配')
  const pending = (discovered?.pending || []).map(r=>({...r,channelId}))
  const primarySource = new Set([...(primary.verifiedSample?[primary.verifiedSample]:[]),...(discovered?.frontier || []),...pending.map(r=>r.id)])
  for (const job of partners.values()) {
    if (primarySource.has(job.id)) throw Error('合作视频 ID 同时出现在其他频道，需核对')
    pending.push(job)
  }
  for (const row of pending) {
    const source = 'youtube:' + row.id
    const history = localStatus.source_channels[source]
    const attempt = journal[row.id]
    if ((history && history !== row.channelId) || (attempt && (attempt.channelId || channelId) !== row.channelId) ||
        (row.channelId !== channelId && !history && localStatus.source_ids.includes(source)))
      throw Error('视频 ' + row.id + ' 的已保存频道与任务不符，需核对')
  }
  return pending
}

function currentCatalog(localStatus, journal) {
  if (readWorkbenchConfig(home)?.environment==='production') {
    return [...partnerMediaJobs(home).values()].map(row=>{
      const source='youtube:'+row.id,history=localStatus.source_channels[source],attempt=journal[row.id]
      if ((history && history!==row.channelId) || (attempt && (attempt.channelId||channelId)!==row.channelId) ||
          (!history && localStatus.source_ids.includes(source))) return {...row,conflict:true}
      return row
    })
  }
  return pendingCatalog(read(path.join(home,'channel-state.json')), partnerMediaJobs(home), localStatus, journal)
}

function requireCurrentJob(id, owner) {
  if ((owner !== channelId || readWorkbenchConfig(home)?.environment==='production') &&
      partnerMediaJobs(home).get(id)?.channelId !== owner)
    throw Error('合作视频已停用或授权已变化，等待重新核对')
}

export function step({pending, accepted, binding, journal, inspect, perform, enroll, persist, isPaused, isLive}) {
  // The discovery checkpoint remains authoritative for source authorization.
  const ids = pending.filter(row => validId.test(row.id) &&
    row.url === 'https://www.youtube.com/watch?v=' + row.id && row.state === 'awaiting_doremitech').map(row => row.id)
  const todo = ids.filter(id => !accepted.has('youtube:' + id))
  // A file already bound to its source can finish settling while the next download starts.
  if (isPaused()) return {state:'paused'}
  const remaining = todo.filter(i=>journal[i]?.phase!=='enrolled')
  if (!remaining.length) return todo.length ? {state:'waiting_local_check', activeId:todo[0]} : {state:'idle'}
  if (!binding || !isLive(binding)) return waitingSandbox(remaining[0])
  const key = binding.sandboxId + '/' + binding.marker
  const blocked = []
  const runnable = remaining.filter(id=>{
    const job=journal[id]
    const conflict=pending.find(row=>row.id===id)?.conflict
    if (!conflict && !job?.blocked && (!job || job.binding===key)) return true
    blocked.push({id,detail:conflict?'本地频道记录不匹配':job?.blocked || '上次提交属于另一沙盒，请核对成品后再重试'})
    return false
  })
  const id = runnable.find(i=>journal[i]) || runnable[0]
  if (!id) return {state:'needs_reconcile',activeId:blocked[0].id,detail:blocked[0].detail,blocked}
  const owner = pending.find(row=>row.id === id)?.channelId || channelId
  const result=advance({id,owner,key,journal,inspect,perform,enroll,persist,isPaused})
  return blocked.length ? {...result,blocked:[...blocked,...(result.blocked||[])]} : result
}

function advance({id,owner,key,journal,inspect,perform,enroll,persist,isPaused}) {
  const job = journal[id]
  const seen = inspect(id)
  if (seen.state === 'complete') {
    enroll(id, seen.filename, owner)
    journal[id] = {phase:'enrolled', binding:key, channelId:owner}
    persist()
    return {state:'waiting_local_check', activeId:id}
  }
  if (seen.state === 'downloading') return {state:'downloading', activeId:id}
  // Preserve the original intent. Only an explicit, verified retry may clear it.
  const uncertain=job && (seen.state==='awaiting_client' || seen.state==='ready' && job.phase==='confirm_intent') &&
    Date.now()-(job.since||0)>15*60000
  if (uncertain || ['needs_reconcile','needs_file_check'].includes(seen.state)) {
    const detail=seen.detail || '哆来咪尚未确认此前操作，需核对原任务；已阻止重复点击'
    journal[id]={phase:'file_check',...job,binding:key,channelId:owner,blocked:detail}
    persist()
    return {state:'needs_reconcile',activeId:id,detail,blocked:[{id,detail}]}
  }
  // Only the same live guest can positively report a button ready again: its
  // durable per-ID receipt and mutex rule out a prior click, even after a host crash.
  const confirm = seen.state === 'choice' && ['paste_intent','confirm_intent'].includes(job?.phase)
  const paste = seen.state === 'ready' && (!job || job.phase === 'paste_intent')
  if (!confirm && !paste) return {state:seen.state === 'ready' && job ? 'awaiting_client' : seen.state,
    activeId:id, detail:seen.detail || (job ? '已有提交记录，等待哆来咪确认' : '等待哆来咪就绪')}
  if (isPaused()) return {state:'paused'}
  journal[id] = {phase:confirm ? 'confirm_intent' : 'paste_intent', binding:key, channelId:owner, since:Date.now()}
  persist() // An uncertain click must not be repeated after process or network failure.
  const reply = perform(id, confirm ? 'confirm' : 'paste', owner)
  if (reply.state === 'not_clicked') {
    if (job) journal[id] = job
    else delete journal[id]
    persist()
  }
  return {state:reply.state, activeId:id, detail:reply.detail}
}

async function exclusive(fn) {
  const lockName = createHash('sha256').update(home.toLowerCase()).digest('hex').slice(0,24)
  const lock = net.createServer()
  try {
    await new Promise((resolve, reject) => lock.once('error', reject).listen('\\\\.\\pipe\\huibei-worker-' + lockName, resolve))
    return fn()
  } finally { if (lock.listening) lock.close() }
}

function probe(id) {
  const state = read(path.join(home,'channel-state.json'))
  const localStatus = local('status')
  const pending = currentCatalog(localStatus,read(checkpoint)?.jobs || {})
  const primarySource = state?.frontier.includes(id) || localStatus.source_channels['youtube:' + id] === channelId
  if (!validId.test(id || '') || pending.some(row=>row.id===id && row.conflict) || !(primarySource || pending.some(row => row.id===id))) {
    throw Error('仅能核对当前授权频道已识别的来源 ID')
  }
  const binding = checkedBinding(read(path.join(home,'sandbox-binding.json')))
  if (!binding || !bindingIsLive(binding)) return waitingSandbox(id)
  return guest(binding, id, 'inspect')
}

function liveSandboxIds() {
  const r = command('wsb.exe', ['list','--raw'])
  if (r.error || r.status !== 0) throw Error('无法核实原沙盒是否仍在运行')
  const rows = JSON.parse(r.stdout.trim()).WindowsSandboxEnvironments
  if (!Array.isArray(rows) || rows.some(row => !guid.test(row.Id))) throw Error('沙盒实例列表格式无效')
  return rows.map(row => row.Id.toLowerCase())
}

function bindingIsLive(binding) {
  return liveSandboxIds().includes(binding.sandboxId.toLowerCase())
}

// Read the durable journal, not the previous process's in-memory queue.
export function downloadSnapshot() {
  const data=read(checkpoint)||{}
  const binding=checkedBinding(read(path.join(home,'sandbox-binding.json')))
  const key=binding && binding.sandboxId+'/'+binding.marker
  return {key,jobs:data.jobs||{},last:data.last}
}

// A bound *guest* must be running the recognized Doremitech client before
// advertising download capacity. Health checks never send input or open windows.
export function sandboxAvailability() {
  try {
    const binding=checkedBinding(read(path.join(home,'sandbox-binding.json')))
    if (!binding || !bindingIsLive(binding)) return false
    const journal=read(checkpoint)
    const active=journal?.last?.activeId
    const id=validId.test(active || '') ? active : '00000000000'
    const state=guest(binding,id,'health').state
    return state==='ready' || state==='downloading'
  } catch { return false }
}

function enrollCompleted(binding, id, filename, owner) {
  if (!filename || path.basename(filename) !== filename || path.extname(filename).toLowerCase() !== '.mp4') throw Error('来宾成品文件名无效')
  const file = fs.realpathSync(path.join(binding.outputDirectory, filename))
  if (!below(binding.outputDirectory, file) || !fs.statSync(file).isFile()) throw Error('无法核实沙盒共享目录成品')
  if (owner === channelId && readWorkbenchConfig(home)?.environment!=='production') local('allow-file', file, 'youtube:' + id)
  else local('allow-partner-file', file, 'youtube:' + id, owner)
}

export function releaseAttempt({id, accepted, binding, job, liveIds, manual, inspect, reconcile, clear, adopt}) {
  if (accepted) return {state:'already_enrolled', activeId:id}
  if (!binding || !job || !['paste_intent','confirm_intent','file_check'].includes(job.phase)) throw Error('没有已绑定的待核对提交')
  const [old, oldMarker] = job.binding.split('/')
  const current = binding.sandboxId.toLowerCase()
  if (!liveIds.includes(current)) throw Error('新的绑定实例尚未就绪')
  const same = old.toLowerCase() === current
  if (same && (oldMarker !== binding.marker || !manual)) throw Error('同一实例内须先核对无活动任务和成品，再指定 --checked-empty')
  if (!same && liveIds.includes(old.toLowerCase())) throw Error('原沙盒仍在运行，需先核对原任务')
  const check = same ? reconcile() : inspect()
  if (check.state === 'complete') {
    adopt(check.filename)
    return {state:'waiting_local_check', activeId:id}
  }
  if (check.state !== (same ? 'released' : 'ready')) throw Error('来宾状态不允许重试：' + check.state)
  clear()
  return {state:'retry_on_next_scan', activeId:id}
}

function retry(id, flag) {
  if (!validId.test(id || '') || (flag && flag !== '--checked-empty')) throw Error('使用 retry <来源 ID> [--checked-empty]')
  const data = read(checkpoint) || {jobs:{}}
  const localStatus = local('status')
  const pending = currentCatalog(localStatus, data.jobs)
  const accepted = localStatus.source_ids.includes('youtube:' + id)
  if (accepted) return {state:'already_enrolled', activeId:id}
  const entry = pending.find(r=>r.id===id && r.url==='https://www.youtube.com/watch?v='+id && r.state==='awaiting_doremitech')
  if (!entry || entry.conflict) throw Error('此 ID 未在授权待下载清单中或频道不匹配')
  const binding = checkedBinding(read(path.join(home,'sandbox-binding.json')))
  const result = releaseAttempt({id, accepted, binding, job:data.jobs[id], liveIds:liveSandboxIds(),
    manual:flag === '--checked-empty', inspect:() => guest(binding,id,'inspect'),
    reconcile:() => guest(binding,id,'reconcile'), clear:() => {delete data.jobs[id]},
    adopt:filename => {
      enrollCompleted(binding,id,filename,entry.channelId)
      data.jobs[id] = {phase:'enrolled',binding:binding.sandboxId + '/' + binding.marker,channelId:entry.channelId}
    }})
  data.last = {...result,checkedAt:new Date().toISOString()}
  save(data)
  return data.last
}

function scan() {
  const data = read(checkpoint) || {jobs:{}}
  try {
    const initial = local('status')
    const pending = currentCatalog(initial, data.jobs)
    const accepted = new Set(initial.source_ids)
    const needsGuest = !initial.paused && pending.some(row => !accepted.has('youtube:' + row.id) && data.jobs[row.id]?.phase !== 'enrolled')
    const binding = needsGuest ? checkedBinding(read(path.join(home, 'sandbox-binding.json'))) : null
    const result = step({pending, accepted, binding, journal:data.jobs, isLive:bindingIsLive,
      inspect:id => guest(binding, id, 'inspect'), perform:(id, action, owner) => {
        requireCurrentJob(id,owner)
        return guest(binding,id,action)
      },
      persist:() => save(data), isPaused:() => local('status').paused,
      enroll:(id, filename, owner) => enrollCompleted(binding,id,filename,owner)})
    data.last = {...result, checkedAt:new Date().toISOString()}
  } catch (error) {
    data.last = {state:'worker_error', detail:error.message, checkedAt:new Date().toISOString()}
    save(data)
    throw error
  }
  save(data)
  return data.last
}

if (process.argv[1] && path.resolve(process.argv[1]) === script) {
  try {
    const mode = process.argv[2] || 'scan'
    if (!['scan','status','health','probe','retry'].includes(mode)) throw Error('使用 scan、status、health、probe <来源 ID> 或 retry <来源 ID> [--checked-empty]')
    const result = mode === 'status' ? (read(checkpoint)?.last || {state:'idle'})
      : mode==='health' ? {ready:sandboxAvailability()}
      : await exclusive(() => {
          if (mode === 'probe') return probe(process.argv[3])
          if (mode === 'retry') return retry(process.argv[3],process.argv[4])
          return scan()
        })
    console.log(JSON.stringify(result))
  } catch (error) { console.error(error.message); process.exitCode = 1 }
}
