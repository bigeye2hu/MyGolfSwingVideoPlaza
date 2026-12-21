import fs from 'node:fs'
import path from 'node:path'

// Initial tracking needs the full catalog to distinguish old works from new
// uploads. Keep the unfinished snapshot separately from the active baseline.
export function readResumableBaseline(home,partner,kind,{open,maxPages=4,budgetMs=12000,now=Date.now}) {
  const file=path.join(home,'initial-baseline.json')
  const read=open(partner,kind),started=now()
  const checked=page=>{
    if(page.channelId!==partner.id||page.kind!==kind||!Array.isArray(page.entries)||
      typeof page.hasMore!=='boolean'||Boolean(page.continuation)!==page.hasMore)
      throw Error('无法确认初始目录分页')
    return page
  }
  const head=checked(read(null)),headIds=head.entries.map(e=>e.id)
  const fresh=()=>({channelId:partner.id,kind,head:headIds,entries:[...head.entries],
    next:head.continuation||null,tokens:[]})
  let state=fresh()
  if(fs.existsSync(file)){
    const saved=JSON.parse(fs.readFileSync(file,'utf8'))
    if(saved.channelId===partner.id&&saved.kind===kind&&Array.isArray(saved.entries)&&Array.isArray(saved.tokens)&&
      JSON.stringify(saved.head)===JSON.stringify(headIds))state=saved
  }
  fs.mkdirSync(home,{recursive:true,mode:0o700})
  const save=()=>{
    const tmp=file+'.tmp'
    fs.writeFileSync(tmp,JSON.stringify(state),{mode:0o600})
    fs.renameSync(tmp,file)
  }
  save()
  for(let i=1;state.next&&i<maxPages&&now()-started<budgetMs;i++){
    const token=state.next.continuationCommand?.token
    if(!token||state.tokens.includes(token)){
      state=fresh();save();throw Error('初始目录分页游标重复或无效')
    }
    let page
    try{page=checked(read(state.next))}
    catch(error){state=fresh();save();throw error}
    state.tokens.push(token)
    state.entries.push(...page.entries)
    state.next=page.continuation||null
    save()
  }
  return {channelId:partner.id,kind,filter:partner.publicVideos&&kind==='videos'?'Public':'Latest',
    entries:state.entries,hasMore:!!state.next}
}
