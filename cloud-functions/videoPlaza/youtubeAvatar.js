'use strict';

const {createHash} = require('node:crypto');
const pngSignature = Buffer.from('89504e470d0a1a0a','hex');
const maxBytes = 2 * 1024 * 1024;
const invalid = () => Object.assign(new Error('频道头像须为有效的 YouTube 来源 JPEG 或 PNG 图片'),{code:'YOUTUBE_AVATAR_INVALID'});
const dimensionsOK = (w,h) => w>0 && h>0 && w<=2048 && h<=2048;
const hash = value => createHash('sha256').update(value).digest('hex');

function pngImage(b) {
    if (b.length<57 || !b.subarray(0,8).equals(pngSignature) || b.readUInt32BE(8)!==13 ||
        b.toString('ascii',12,16)!=='IHDR' || !dimensionsOK(b.readUInt32BE(16),b.readUInt32BE(20))) return false;
    let pixels=false;
    for(let offset=33;offset+12<=b.length;){
        const size=b.readUInt32BE(offset),type=b.toString('ascii',offset+4,offset+8);
        offset+=12+size;
        if(offset>b.length)return false;
        if(type==='IDAT'&&size) pixels=true;
        if(type==='IEND')return pixels&&size===0&&offset===b.length;
    }
    return false;
}
function jpegImage(b) {
    if(b.length<16 || b.readUInt16BE(0)!==0xffd8 || b.readUInt16BE(b.length-2)!==0xffd9)return false;
    let frame=false;
    for(let offset=2;offset+4<b.length;){
        if(b[offset++]!==0xff)return false;
        while(b[offset]===0xff)offset++;
        if(offset+3>b.length)return false;
        const tag=b[offset++],length=b.readUInt16BE(offset);
        if(length<2||offset+length>b.length-2)return false;
        if([0xc0,0xc1,0xc2].includes(tag)){
            if(length<11||!dimensionsOK(b.readUInt16BE(offset+5),b.readUInt16BE(offset+3)))return false;
            frame=true;
        }
        if(tag===0xda)return frame&&length>=8&&offset+length<b.length-2;
        offset+=length;
    }
    return false;
}
function readAvatar({sourceUrl,imageBase64}) {
    if(typeof sourceUrl!=='string'||sourceUrl.length>3000)throw invalid();
    let url;
    try {url=new URL(sourceUrl);} catch {throw invalid();}
    if(url.protocol!=='https:'||url.username||url.password||url.port||url.pathname==='/'||
       !['yt3.googleusercontent.com','yt3.ggpht.com'].includes(url.hostname))throw invalid();
    if(typeof imageBase64!=='string'||!imageBase64.length||imageBase64.length>4*Math.ceil(maxBytes/3))throw invalid();
    const bytes=Buffer.from(imageBase64,'base64');
    if(bytes.length>maxBytes||bytes.toString('base64')!==imageBase64)throw invalid();
    const ext=jpegImage(bytes)?'jpg':pngImage(bytes)?'png':'';
    if(!ext)throw invalid();
    return {bytes,ext};
}
function createAvatarUploader(app,env) {
    return async({orgId,coachId,channelId,bytes,ext})=>{
        const folder=hash(JSON.stringify([orgId,coachId,channelId]));
        const path='coaches/youtube/'+folder+'/'+hash(bytes)+'.'+ext;
        const result=await app.uploadFile({cloudPath:path,fileContent:bytes});
        const prefix='cloud://'+env+'.';
        if(typeof result.fileID!=='string'||!result.fileID.startsWith(prefix))throw Error('上传头像时未取得有效存储标识');
        const [bucket,...parts]=result.fileID.slice(prefix.length).split('/');
        if(!/^[a-z0-9-]+$/.test(bucket)||parts.join('/')!==path)throw Error('频道头像存储位置异常');
        return 'https://'+bucket+'.tcb.qcloud.la/'+path;
    };
}
module.exports={readAvatar,createAvatarUploader};
