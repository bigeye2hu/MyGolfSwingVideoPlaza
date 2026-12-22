'use strict';

// A missing client callback is not evidence that a file does not exist.
// Search the original source's complete, bounded upload window before retrying.
const waitMs=90*60*1000;
const fail=code=>Object.assign(new Error('点播回执暂时无法确认'),{code});

function createUploadRecovery(request,{subAppId,now=Date.now,limit=50,maxPages=10}={}) {
    const sub=subAppId?{SubAppId:Number(subAppId)}:{};
    async function query(action,params) {
        const result=await request(action,{...sub,...params},5000);
        if(result?.success!==true||result.Error||!Array.isArray(result.MediaInfoSet))
            throw fail('VOD_RECOVERY_UNAVAILABLE');
        return result;
    }
    return async ({sourceContext,bytes,seconds,firstRequestedAt,lastRequestedAt})=>{
        const at=now();
        if(!/^huibei-youtube-[a-f0-9]{64}$/.test(sourceContext||'')||
            !Number.isSafeInteger(bytes)||bytes<=0||!Number.isFinite(seconds)||seconds<=0||
            !Number.isFinite(firstRequestedAt)||!Number.isFinite(lastRequestedAt)||
            firstRequestedAt>lastRequestedAt||lastRequestedAt>at)
            return {status:'pending'};
        const iso=time=>new Date(time).toISOString().replace(/\.\d+Z$/,'Z');
        const matches=new Map(),seen=new Set();
        for(let offset=0,page=0;page<maxPages;page++){
            if(now()-at>18000)throw fail('VOD_RECOVERY_TIMEOUT');
            const result=await query('SearchMedia',{CreateTime:{After:iso(firstRequestedAt-5*60000),Before:iso(at)},
                Filters:['basicInfo'],Categories:['Video'],Sort:{Field:'CreateTime',Order:'Asc'},Offset:offset,Limit:limit});
            const rows=result.MediaInfoSet;
            if(!Number.isSafeInteger(result.TotalCount)||result.TotalCount<0||rows.length>limit||
                rows.length!==Math.max(0,Math.min(limit,result.TotalCount-offset)))
                throw fail('VOD_RECOVERY_INCOMPLETE');
            for(const row of rows){
                if(typeof row.FileId!=='string'||seen.has(row.FileId))throw fail('VOD_RECOVERY_INCOMPLETE');
                seen.add(row.FileId);
            }
            for(let i=0;i<rows.length;i+=20){
                const ids=rows.slice(i,i+20).map(r=>r.FileId);
                if(now()-at>18000)throw fail('VOD_RECOVERY_TIMEOUT');
                const detail=await query('DescribeMediaInfos',{FileIds:ids,Filters:['basicInfo','metaData']});
                const returned=detail.MediaInfoSet;
                if(returned.length!==ids.length||new Set(returned.map(r=>r.FileId)).size!==ids.length||
                    returned.some(r=>!ids.includes(r.FileId)||!r.BasicInfo))
                    throw fail('VOD_RECOVERY_INCOMPLETE');
                for(const row of returned){
                    if(row.BasicInfo.SourceInfo?.SourceContext===sourceContext)matches.set(row.FileId,row);
                }
            }
            offset+=rows.length;
            if(offset<result.TotalCount)continue;
            if(matches.size>1)return {status:'conflict',code:'VOD_RECOVERY_MULTIPLE_FILES'};
            if(matches.size===1){
                const [fileId,row]=matches.entries().next().value;
                const size=Number(row.MetaData?.Size||row.BasicInfo.Size),duration=Number(row.MetaData?.Duration);
                if(!size||!duration)return {status:'pending'};
                if(size!==bytes||Math.abs(duration-seconds)>Math.max(2,seconds*.02))
                    return {status:'conflict',code:'VOD_RECOVERY_FILE_MISMATCH'};
                return {status:'found',fileId};
            }
            return at-lastRequestedAt>=waitMs?{status:'absent'}:{status:'pending'};
        }
        throw fail('VOD_RECOVERY_INCOMPLETE');
    };
}

module.exports={createUploadRecovery};
