import {primary} from './station-config.mjs'
import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { openSandbox } from './sandbox-session.mjs'
import {readWorkbenchConfig} from './workbench-api.mjs'

const root = path.dirname(fileURLToPath(import.meta.url))
const home = path.resolve(process.env.HUIBEI_QUEUE_HOME || path.join(root, '.collector'))
const last = path.join(home, 'last-run.json')
function call(script, ...args) {
  const child = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning',
    path.join(root, script), ...args], { cwd: root, windowsHide: true, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024,
      timeout:script==='workbench-sync.mjs' && args[0]==='avatars' ? 60000 : undefined })
  let data
  try { data = JSON.parse(child.stdout) } catch { /* CLI errors may be text only. */ }
  if (child.error || child.status !== 0) {
    const details = data?.errors?.map(item => item.error).filter(Boolean).join('；')
    throw Error(child.error?.message || child.stderr?.trim() || details || JSON.stringify(data) || '执行失败')
  }
  return data
}

function tick() {
  if (call('collector.mjs', 'status').paused) return
  const result = { started: new Date().toISOString() }
  const binding=readWorkbenchConfig(home)
  const stages=[]
  if (primary.id && binding?.environment!=='production') stages.push(['channel','discover.mjs'])
  stages.push(binding?['workbench','workbench-sync.mjs']:['partners','partner-channels.mjs'],
    ['download','sandbox-worker.mjs'],['local','collector.mjs'])
  for (const [key, script] of stages) {
    if (call('collector.mjs', 'status').paused) break
    if (key==='download' && binding?.environment==='production' && result.workbench?.error) continue
    try { result[key] = call(script, 'scan') }
    catch (err) { result[key] = { error: err.message }; process.exitCode = 1 }
  }
  if (binding && !call('collector.mjs','status').paused) {
    try {result.avatars=call('workbench-sync.mjs','avatars')}
    catch (error) {result.avatars={error:error.message}}
  }
  result.finished = new Date().toISOString()
  const tmp = last + '.' + process.pid + '.tmp'
  fs.writeFileSync(tmp, JSON.stringify(result, null, 2), { flush: true })
  fs.renameSync(tmp, last)
}

function status() {
  const local = call('collector.mjs', 'status')
  const channel = call('discover.mjs', 'status')
  const partners = call('partner-channels.mjs', 'status')
  const lastRun = fs.existsSync(last) ? JSON.parse(fs.readFileSync(last, 'utf8')) : {}
  const date = s => s ? new Date(s).toLocaleString('zh-CN', {hour12:false}) : '尚无记录'
  const accepted = new Set(local.source_ids || [])
  const waiting = partners.jobs.filter(row => row.eligible && row.state !== 'draft_created')
  const managed=readWorkbenchConfig(home)?.environment==='production'
  const pending = [...(managed?[]:channel.pending||[]), ...waiting].filter(r => !accepted.has('youtube:' + r.id))
  console.log('采集状态　' + (local.paused ? '已暂停' : '已启用'))
  console.log('定时检查　' + date(lastRun.finished))
  if (primary.id && !managed) console.log('本地频道最近成功检查　' + date(channel.lastSuccess))
  for (const partner of partners.channels) {
    const enabled = partner.scopes.filter(scope => scope.enabled).map(scope => scope.kind === 'videos' ? '普通视频' : 'Shorts')
    const jobs = partners.jobs.filter(job => job.channelId === partner.channelId)
    const verified = jobs.filter(job => accepted.has('youtube:' + job.id)).length
    console.log(partner.title + '　自动跟踪：' + (enabled.join('、') || '关闭') +
      '　已校验 ' + verified + ' 条，待授权 ' + jobs.filter(job => job.state==='awaiting_rights').length + ' 条')
  }
  if(primary.verifiedSample)console.log('沙盒样片　'+primary.verifiedSample+'　'+(accepted.has('youtube:'+primary.verifiedSample)?'已校验入队':'等待成品校验'))
  console.log('新发现、等待哆来咪成品　' + pending.length + ' 条')
  const worker = call('sandbox-worker.mjs', 'status')
  const download = worker.checkedAt && (!lastRun.download?.checkedAt || worker.checkedAt >= lastRun.download.checkedAt)
    ? worker : lastRun.download
  const localComplete = download?.activeId && accepted.has('youtube:' + download.activeId)
  if (download && !download.error) console.log('沙盒下载　' +
    (localComplete ? '已校验入队' : {idle:'等待新视频',submitted:'已提交解析',download_requested:'已确认下载',downloading:'下载中',
      awaiting_client:'等待客户端回执',waiting_focus:'等待选中沙盒里的哆来咪',waiting_local_check:'等待成品校验',
      needs_reconcile:'需要核对上一次提交',waiting_sandbox:'等待打开采集沙盒',waiting_window:'等待确认来宾窗口',
      waiting_other_job:'等待来宾的其他下载完成',waiting_client:'等候哆来咪任务库就绪',guest_not_ready:'沙盒尚未就绪',
      needs_file_check:'请核对沙盒里的成品路径',not_clicked:'窗口发生变化，下轮再检查',worker_error:'沙盒检查出错',
      busy:'沙盒正忙',paused:'已暂停'}[download.state] || download.state) +
    (download.activeId ? '　' + download.activeId : '') + (download.detail ? '　' + download.detail : ''))
  for (const row of download?.blocked||[]) console.log('单条已隔离　'+row.id+'　'+row.detail)
  for (const row of pending.slice(0, 10)) console.log('  ' + row.title + '  ' + row.url)
  if (channel.gap) console.log('频道补扫需核对　' + channel.gap.detail)
  const cloud=call('workbench-sync.mjs','status')
  if (cloud.configured) {
    console.log('本地已校验　' + local.source_ids.length + ' 个来源')
    console.log((cloud.environment==='production'?'正式工作台组织　':'测试工作台组织　') + cloud.orgId + '　自动登记作品 ' + cloud.receipts.filter(r=>r.draft).length + ' 条')
    for (const r of cloud.manualReceipts||[]) console.log('已手工登记　'+r.source+'　FileId '+r.vod)
    const labels={ready:'等待上传',uploading:'上传未完成',committing:'待核对点播回执',vod_received:'等待登记草稿',
      awaiting_cloud_check:'等待云端校验',cloud_check_failed:'云端校验失败',verified:'已通过云端校验'}
    const visibility={published:'已公开',pending_review:'私有待审核'}
    for (const row of cloud.receipts) {
      const publication=row.draft?'　上次工作台回执：'+(visibility[row.workflowStatus]||'未记录发布状态'):''
      console.log('  '+row.source+'　'+labels[row.phase]+publication+(row.draft?'　'+row.draft:'')+(row.problem?'　'+row.problem:''))
    }
  } else console.log('本地已校验、等待后台接口　' + local.waiting_backend + ' 条')
  for (const row of local.recent) console.log('  ' + row.name + '　' + row.seconds + ' 秒')
  const app = local.last_scan?.doremitech
  if (app?.available === false) console.log('哆来咪任务库暂时找不到，仍会扫描专用目录。')
  for (const id of app?.unresolved_ids || []) {
    if (!accepted.has('youtube:' + id)) console.log('哆来咪已有完成记录，需核对 MP4 路径　' + id)
  }
  for (const row of local.retry) console.log('文件待重试　' + row.p + '　' + row.detail)
  for (const stage of [lastRun.local, lastRun.channel, lastRun.partners,lastRun.workbench,download]) if (stage?.error) console.log('上次检查异常　' + stage.error)
  for (const issue of lastRun.workbench?.errors||[]) console.log('工作台频道检查异常　'+(issue.error||issue.code))
  if(lastRun.workbench?.handles?.error)console.log('YouTube 频道账号解析　'+lastRun.workbench.handles.error)
  if (lastRun.avatars?.error) console.log('教练头像检查异常　'+lastRun.avatars.error)
}

try {
  const command = process.argv[2] || 'status'
  if (command === 'tick') tick()
  else if (command === 'sandbox') console.log(await openSandbox())
  else if (command === 'status') status()
  else if (command === 'sample') console.log(JSON.stringify(call('youtube-catalog-sample.mjs', ...process.argv.slice(3)), null, 2))
  else if (command === 'partners') console.log(JSON.stringify(call('partner-channels.mjs', ...process.argv.slice(3)), null, 2))
  else if (command === 'backend') console.log(JSON.stringify(call('workbench-sync.mjs', ...process.argv.slice(3)), null, 2))
  else if (command === 'pause' || command === 'resume') {
    call('collector.mjs', command)
    if (command==='pause' && readWorkbenchConfig(home)?.environment==='production') {
      try {call('workbench-sync.mjs','scan')}
      catch {console.log('工作台暂时不可达，最近的在线状态会自动过期。')}
    }
    console.log(command === 'pause' ? '已暂停后续检查。' : '已恢复，下次计划检查会补扫。')
  } else throw Error('可用命令为 status、pause、resume、sample、sandbox、partners、backend。')
} catch (err) { console.error(err.message); process.exitCode = 1 }
