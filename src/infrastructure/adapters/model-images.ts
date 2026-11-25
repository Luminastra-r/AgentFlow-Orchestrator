import type { ModelRequest } from '../../domain/model-gateway.js';
export function validateModelImages(messages:ModelRequest['messages']){
  let count=0,total=0;
  for(const m of messages)for(const c of Array.isArray(m.content)?m.content:[]){if(c.type!=='image')continue;
    if(m.role!=='user')throw Error('IMAGE_ROLE_UNSUPPORTED');if(++count>8)throw Error('IMAGE_COUNT_LIMIT');
    if(c.url.startsWith('data:')){
      const match=/^data:(image\/(?:png|jpeg|webp|gif));base64,([A-Za-z0-9+/]+={0,2})$/.exec(c.url);if(!match||match[2]!.length%4!==0)throw Error('INVALID_IMAGE');
      const bytes=Buffer.from(match[2]!,'base64');total+=bytes.length;if(bytes.length>4*1024*1024||total>8*1024*1024)throw Error('IMAGE_SIZE_LIMIT');
      const mime=match[1],valid=mime==='image/png'?bytes.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10])):mime==='image/jpeg'?bytes[0]===255&&bytes[1]===216&&bytes[2]===255:mime==='image/gif'?bytes.subarray(0,3).toString()==='GIF':bytes.subarray(0,4).toString()==='RIFF'&&bytes.subarray(8,12).toString()==='WEBP';
      if(!valid||(c.mime_type&&c.mime_type!==mime))throw Error('IMAGE_MIME_MISMATCH');
    }else {const u=new URL(c.url);if(u.protocol!=='https:'||u.username||u.password||['localhost','127.0.0.1','[::1]','169.254.169.254'].includes(u.hostname))throw Error('UNAPPROVED_IMAGE_URL');}
  }
}
