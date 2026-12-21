import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { spawn, spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { setTimeout } from 'node:timers/promises'

const root = path.dirname(fileURLToPath(import.meta.url))
const home = path.resolve(process.env.HUIBEI_QUEUE_HOME || path.join(root, '.collector'))
const kit = path.join(home, 'sandbox-setup')
const bindingFile = path.join(home, 'sandbox-binding.json')
const opening = path.join(home, 'sandbox-opening.json')
const read = p => fs.existsSync(p) ? JSON.parse(fs.readFileSync(p, 'utf8')) : null
const escape = s => s.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
const guid = /^[a-f\d]{8}(-[a-f\d]{4}){3}-[a-f\d]{12}$/i
function instances() {
  const p = spawnSync('wsb.exe',['list','--raw'],{windowsHide:true,encoding:'utf8',timeout:15000})
  if (p.status !== 0) throw Error('无法读取 Windows 沙盒实例列表')
  const rows = JSON.parse(p.stdout).WindowsSandboxEnvironments
  if (!Array.isArray(rows) || rows.some(r => !guid.test(r.Id))) throw Error('无法辨认 Windows 沙盒实例')
  return rows.map(r => r.Id.toLowerCase())
}
function stage() {
  if (!fs.existsSync(path.join(kit,'DoReMi_4KVD_x64_V6.8.86.exe'))) throw Error('缺少已核对的哆来咪安装包')
  for (const name of ['mark-session.cmd','start-collector.cmd']) fs.copyFileSync(path.join(root,name), path.join(kit,name))
}
function finish(id, o) {
  const proof = path.join(o.outputDirectory,'.bound-' + o.marker)
  if (!fs.existsSync(proof) || fs.readFileSync(proof,'utf8').trim() !== o.marker) return false
  const binding = {version:1,sandboxId:id,marker:o.marker,outputDirectory:o.outputDirectory}
  const tmp = bindingFile + '.' + randomUUID()
  fs.writeFileSync(tmp,JSON.stringify(binding,null,2),{flush:true})
  fs.renameSync(tmp,bindingFile)
  fs.unlinkSync(proof)
  fs.rmSync(opening,{force:true})
  return true
}
function proxyPort() {
  const ps = "$u=[uri]'https://www.youtube.com';$p=[Net.WebRequest]::GetSystemWebProxy().GetProxy($u);if($p.IsLoopback -and $p.Scheme -eq 'http'){$p.Port}"
  const p = spawnSync('powershell.exe',['-NoProfile','-NonInteractive','-Command',ps],{windowsHide:true,encoding:'utf8',timeout:10000})
  const port = Number(p.stdout?.trim())
  return Number.isInteger(port) && port > 0 && port <= 65535 ? port : ''
}
export async function openSandbox() {
  const ids = instances()
  const binding = read(bindingFile)
  if (binding && ids.includes(binding.sandboxId)) return '已绑定的采集沙盒正在运行。'
  stage()
  let o = read(opening)
  if (ids.length && (!o || ids.length !== 1)) throw Error('已有其他沙盒在运行，无法打开新的专用实例。')
  if (!ids.length && (!o || Date.now()-o.started > 180000)) {
    const outputDirectory = path.join(root,'downloads','youtube-sandbox')
    fs.mkdirSync(outputDirectory,{recursive:true})
    o = {marker:randomUUID(), outputDirectory, started:Date.now()}
    fs.writeFileSync(opening,JSON.stringify(o),{flush:true})
    const config = path.join(home,'collector.wsb')
    fs.writeFileSync(config, `<Configuration>
<ClipboardRedirection>Disable</ClipboardRedirection>
<MappedFolders>
<MappedFolder><HostFolder>${escape(kit)}</HostFolder><SandboxFolder>C:\\DoremiSetup</SandboxFolder><ReadOnly>true</ReadOnly></MappedFolder>
<MappedFolder><HostFolder>${escape(outputDirectory)}</HostFolder><SandboxFolder>C:\\Users\\WDAGUtilityAccount\\Videos\\4KVD Subscribe</SandboxFolder><ReadOnly>false</ReadOnly></MappedFolder>
</MappedFolders>
<LogonCommand><Command>cmd.exe /d /c C:\\DoremiSetup\\start-collector.cmd ${o.marker} ${proxyPort()}</Command></LogonCommand></Configuration>`)
    const child = spawn(path.join(process.env.SystemRoot,'System32','WindowsSandbox.exe'),[config],{detached:true,stdio:'ignore'})
    await new Promise((resolve,reject)=>child.once('spawn',resolve).once('error',reject))
    child.unref()
  }
  for (let i=0;i<60;i++) {
    const live = instances()
    if (live.length===1 && finish(live[0],o)) return '专用沙盒已启动并绑定到后台采集任务。'
    await setTimeout(2500)
  }
  throw Error('沙盒尚未回报就绪。保留窗口，稍后重新执行 sandbox 命令检查。')
}
