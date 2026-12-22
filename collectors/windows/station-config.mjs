import fs from 'node:fs'

function httpsOrigin(value) {
  if (!value) return ''
  const u=new URL(value)
  if (u.protocol!=='https:' || value!==u.origin || u.host.endsWith('.')) throw Error('工作台地址须为不带路径的 HTTPS origin')
  return u.origin
}

export const productionOrigin=httpsOrigin(process.env.HUIBEI_PRODUCTION_ORIGIN)
export const productionOrg=process.env.HUIBEI_PRODUCTION_ORG || ''
export const collectorUsername=process.env.HUIBEI_COLLECTOR_USERNAME || ''
export function isAllowedStagingOrigin(origin) {
  const host=new URL(origin).hostname
  const productionHost=productionOrigin&&new URL(productionOrigin).hostname.replace(/^www\./,'')
  if (host.endsWith('.') || (productionHost && host.replace(/^www\./,'')===productionHost) ||
      (productionOrg && host.includes(productionOrg)))return false
  return host.endsWith('.invalid') || origin===httpsOrigin(process.env.HUIBEI_STAGING_ORIGIN)
}

// Optional compatibility data for stations that had local sources before
// being paired. A fresh managed station takes its channels from the manifest.
const sources=process.env.HUIBEI_LEGACY_SOURCES_FILE
  ?JSON.parse(fs.readFileSync(process.env.HUIBEI_LEGACY_SOURCES_FILE,'utf8')):{}
const validId=id=>typeof id==='string'&&/^UC[\w-]{22}$/.test(id)
const youtube=address=>{
  const u=new URL(address)
  if (u.origin!=='https://www.youtube.com'||u.username||u.password||u.hash||u.search)throw Error('本地来源须为 YouTube 频道')
  return u
}
export const primary={id:null,url:null,verifiedSample:null,manualSample:null,directory:'manual'}
if(sources.primary) {
  const p=sources.primary
  if(!validId(p.id)||!/^\/(?:@[\p{L}\p{M}\p{N}_.·-]+|channel\/UC[\w-]{22})\/videos$/u.test(decodeURIComponent(youtube(p.url).pathname))||
      typeof p.directory!=='string'||!/^[-_a-zA-Z0-9]{1,64}$/.test(p.directory) ||
      [p.verifiedSample,p.manualSample].some(id=>id!=null&&!/^[\w-]{11}$/.test(id)))throw Error('本地频道配置无效')
  if(p.url.includes('/channel/')&&youtube(p.url).pathname!=='/channel/'+p.id+'/videos')throw Error('本地频道编号不匹配')
  Object.assign(primary,{id:p.id,url:p.url,directory:p.directory,verifiedSample:p.verifiedSample??null,manualSample:p.manualSample??null})
}
export const partners=Object.create(null)
for(const [alias,p] of Object.entries(sources.partners||{})) {
  if(!/^[-_a-zA-Z0-9]{1,64}$/.test(alias)||!validId(p.id)||typeof p.title!=='string'||
      !/^\/(?:@[\p{L}\p{M}\p{N}_.·-]+|channel\/UC[\w-]{22})$/u.test(decodeURIComponent(youtube(p.url).pathname))||
      (p.url.includes('/channel/')&&youtube(p.url).pathname!=='/channel/'+p.id))throw Error('本地合作频道配置无效')
  partners[alias]=Object.freeze({id:p.id,title:p.title,url:p.url,publicVideos:p.publicVideos===true})
}
