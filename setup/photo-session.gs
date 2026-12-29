// Deploy as a standalone Apps Script web app, Execute as: Me, access: Anyone.
// Public endpoint is transport only. All private operations require an owner-verified device
// session. Never publish or return ScriptApp's Google OAuth token or an anonymous Drive URL.
const CLIENT_ID='580980978883-famlfm07johm3pui3tfe3u88ohfjpe0p.apps.googleusercontent.com';
const FOLDER_NAME='GIS_현장기록';
const RECORDS_NAME='gis-field-records.json';
const API='https://www.googleapis.com/drive/v3';
const UP='https://www.googleapis.com/upload/drive/v3/files';
const SESSION_MS=180*24*60*60*1000;
const MAX_MEDIA=16*1024*1024;
const READ='https://www.googleapis.com/auth/drive.readonly';
const WRITE='https://www.googleapis.com/auth/drive.file';
function output_(value){return ContentService.createTextOutput(JSON.stringify(value)).setMimeType(ContentService.MimeType.JSON);}
function ok_(data){return {ok:true,data:data};}
function error_(status,message){return {ok:false,status:status,error:{message:message}};}
function sha_(s){return Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256,s,Utilities.Charset.UTF_8).map(b=>('0'+(b&255).toString(16)).slice(-2)).join('');}
function isId_(v){return typeof v==='string'&&/^[A-Za-z0-9_-]{1,200}$/.test(v);}
function q_(v){return String(v).replace(/\\/g,'\\\\').replace(/'/g,"\\'");}
function url_(base,params){return base+'?'+Object.keys(params).map(k=>encodeURIComponent(k)+'='+encodeURIComponent(params[k])).join('&');}
function request_(url,token,method,body,type){
  const opt={method:method||'get',headers:{Authorization:'Bearer '+token},muteHttpExceptions:true,followRedirects:false};
  if(body!==undefined){opt.payload=body;opt.contentType=type||'application/json';}
  return UrlFetchApp.fetch(url,opt);
}
function json_(r){try{return JSON.parse(r.getContentText());}catch(_){return {};}}
function result_(r){const status=r.getResponseCode(),data=json_(r);return status>=200&&status<300?ok_(data):error_(status,data.error?.message||'Drive request failed');}
function folder_(token){
  const props=PropertiesService.getScriptProperties(),pinned=props.getProperty('PHOTO_FOLDER_ID');
  if(pinned){
    if(!isId_(pinned))throw new Error('Folder configuration error');
    const r=request_(url_(API+'/files/'+pinned,{fields:'id,name,mimeType,trashed,capabilities(canAddChildren)',supportsAllDrives:true}),token);
    const f=json_(r);
    if(r.getResponseCode()!==200||f.trashed||f.name!==FOLDER_NAME||f.mimeType!=='application/vnd.google-apps.folder')throw new Error('Configured GIS photo folder unavailable');
    return f;
  }
  const r=request_(url_(API+'/files',{q:"name = '"+q_(FOLDER_NAME)+"' and mimeType = 'application/vnd.google-apps.folder' and trashed = false",fields:'files(id,name,mimeType,trashed,capabilities(canAddChildren)),nextPageToken',pageSize:100,supportsAllDrives:true,includeItemsFromAllDrives:true}),token);
  const f=json_(r);
  if(r.getResponseCode()!==200||f.files?.length!==1||f.nextPageToken)throw new Error('A unique existing GIS photo folder is required');
  props.setProperty('PHOTO_FOLDER_ID',f.files[0].id);return f.files[0];
}
function owner_(token){
  const r=request_(url_(API+'/about',{fields:'user(permissionId,emailAddress)'}),token);
  if(r.getResponseCode()!==200)throw new Error('Account verification failed');
  const user=json_(r).user;if(!user?.permissionId||!user?.emailAddress)throw new Error('Account verification failed');
  return user;
}
function sessionKey_(key){if(typeof key!=='string'||!/^[0-9a-f]{64}$/.test(key))return null;return 'GIS_SESSION_'+sha_(key);}
function open_(p){
  const k=sessionKey_(p.key),access=p.googleAccessToken;
  if(!k||typeof access!=='string'||access.length<20||access.length>8192||!/^[-._~+/0-9A-Za-z]+=*$/.test(access))return error_(400,'Invalid session request');
  const check=UrlFetchApp.fetch('https://oauth2.googleapis.com/tokeninfo?access_token='+encodeURIComponent(access),{muteHttpExceptions:true,followRedirects:false});
  const v=json_(check);
  if(check.getResponseCode()!==200||![v.aud,v.azp,v.audience,v.issued_to].includes(CLIENT_ID))return error_(401,'Google authorization could not be verified');
  const scopes=String(v.scope||'').split(/\s+/);
  if(!scopes.includes(READ)||!scopes.includes(WRITE))return error_(403,'Existing Drive read and write scopes are required');
  const token=ScriptApp.getOAuthToken(),owner=owner_(token),user=owner_(access);
  if(owner.permissionId!==user.permissionId)return error_(403,'Please use the Google account that owns this photo service');
  folder_(token);
  return pairingLocked_(function(){
    const props=PropertiesService.getScriptProperties();
    if(props.getProperty(k)||props.getProperty(pairChild_(k)))return error_(409,'새 기기 세션 키가 필요합니다.');
    props.setProperty(k,String(Date.now()+SESSION_MS));
    return ok_({session:true,expiresInDays:180});
  });
}
function authed_(p){
  const k=sessionKey_(p.key);if(!k)return false;
  const props=PropertiesService.getScriptProperties(),until=Number(props.getProperty(k));
  if(!until)return false;
  // Common path does not change state. Never refresh a stale read across close/redeem.
  if(until>=Date.now()+SESSION_MS-30*86400000)return true;
  const lock=LockService.getScriptLock();
  if(!lock.tryLock(3000))return Number(props.getProperty(k))>Date.now();
  try{
    const fresh=Number(props.getProperty(k)),now=Date.now();
    if(!(fresh>now)){if(fresh){props.deleteProperty(k);props.deleteProperty(pairChild_(k));}return false;}
    if(fresh<now+SESSION_MS-30*86400000)props.setProperty(k,String(now+SESSION_MS));
    return true;
  }finally{lock.releaseLock();}
}
function list_(p,token,folder){
  const records=p.kind==='records';
  const q="'"+q_(folder.id)+"' in parents and trashed = false"+(records?" and name = '"+q_(RECORDS_NAME)+"'":"");
  const params={q:q,pageSize:records?10:100,orderBy:records?'modifiedTime desc':'name',fields:'nextPageToken,files(id,name,size,mimeType,createdTime,modifiedTime,imageMediaMetadata(time,location,width,height,rotation),thumbnailLink,parents)',supportsAllDrives:true,includeItemsFromAllDrives:true};
  if(typeof p.pageToken==='string'&&p.pageToken.length<4096)params.pageToken=p.pageToken;
  return result_(request_(url_(API+'/files',params),token));
}
function child_(id,token,folder){
  if(!isId_(id))return null;
  if(id===folder.id)return folder;
  const r=request_(url_(API+'/files/'+id,{fields:'id,name,size,mimeType,parents,trashed,modifiedTime,imageMediaMetadata(time,location,width,height,rotation),thumbnailLink',supportsAllDrives:true}),token);
  const f=json_(r);
  if(r.getResponseCode()!==200||f.trashed||!f.parents?.includes(folder.id))return null;
  if(f.name!==RECORDS_NAME&&!String(f.mimeType||'').startsWith('image/')&&!/\.(jpe?g|png|webp|heic|heif|bmp|gif)$/i.test(f.name||''))return null;
  return f;
}
function multipart_(meta,bytes,mime,token){
  const b='gis_'+Utilities.getUuid();
  const head=Utilities.newBlob('--'+b+'\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n'+JSON.stringify(meta)+'\r\n--'+b+'\r\nContent-Type: '+mime+'\r\n\r\n').getBytes();
  const tail=Utilities.newBlob('\r\n--'+b+'--\r\n').getBytes();
  return result_(request_(url_(UP,{uploadType:'multipart',supportsAllDrives:true,fields:'id,name,parents,size,modifiedTime'}),token,'post',head.concat(bytes,tail),'multipart/related; boundary='+b));
}
// Pair two user-controlled devices without carrying Google credentials into a WebView.
// A source key must come from direct owner login. Codes live <=5 min in script cache;
// cache eviction deliberately makes a code unusable. Only hashes reach script storage.
const PAIR_TTL_SEC=300;
function pairingLocked_(fn){
  const lock=LockService.getScriptLock();
  if(!lock.tryLock(3000))return error_(409,'기기 연결 처리 중입니다. 다시 눌러 주세요.');
  try{return fn();}finally{lock.releaseLock();}
}
function pairChild_(sessionProperty){return 'GIS_PAIR_CHILD_'+sessionProperty;}
function pairHead_(sessionProperty){return 'GIS_PAIR_HEAD_'+sessionProperty;}
function pairSlot_(code){return 'GIS_PAIR_CODE_'+sha_(code);}
function createPair_(p){
  if(!authed_(p))return error_(401,'기존 소유자 세션에서 연결 코드를 만들어 주세요.');
  if(typeof p.code!=='string'||!/^[0-9a-f]{32}$/.test(p.code))return error_(400,'연결 코드 형식이 올바르지 않습니다.');
  return pairingLocked_(function(){
    const ownerSession=sessionKey_(p.key),props=PropertiesService.getScriptProperties();
    if(!(Number(props.getProperty(ownerSession))>Date.now())||props.getProperty(pairChild_(ownerSession)))
      return error_(403,'Google로 직접 연결한 소유자 기기에서만 코드를 만들 수 있습니다.');
    const cache=CacheService.getScriptCache(),head=pairHead_(ownerSession),slot=pairSlot_(p.code);
    if(cache.get(slot))return error_(409,'새 연결 코드를 만들어 주세요.');
    const old=cache.get(head);if(old)cache.remove(old);
    const expiresAt=Date.now()+PAIR_TTL_SEC*1000;
    cache.put(slot,JSON.stringify({source:ownerSession,expiresAt:expiresAt}),PAIR_TTL_SEC);
    cache.put(head,slot,PAIR_TTL_SEC);
    return ok_({expiresAt:expiresAt});
  });
}
function redeemPair_(p){
  const key=sessionKey_(p.key);
  if(!key||typeof p.code!=='string'||!/^[0-9a-f]{32}$/.test(p.code))return error_(400,'연결 코드 형식이 올바르지 않습니다.');
  return pairingLocked_(function(){
    const props=PropertiesService.getScriptProperties(),cache=CacheService.getScriptCache(),slot=pairSlot_(p.code);
    const grant=JSON.parse(cache.get(slot)||'null');
    if(!grant||!(Number(grant.expiresAt)>Date.now())||cache.get(pairHead_(grant.source))!==slot||
       !(Number(props.getProperty(grant.source))>Date.now())||props.getProperty(pairChild_(grant.source)))
      return error_(401,'연결 코드가 만료되었거나 사용할 수 없습니다. 기존 브라우저에서 다시 만들어 주세요.');
    if(props.getProperty(key))return error_(409,'이미 등록된 기기입니다.');
    cache.remove(slot);cache.remove(pairHead_(grant.source)); // consume before issuing
    const values={};values[pairChild_(key)]='1';values[key]=String(Date.now()+SESSION_MS);
    props.setProperties(values,false);
    return ok_({session:true,expiresInDays:180});
  });
}
function closePhotoSession_(p){
  return pairingLocked_(function(){
    const props=PropertiesService.getScriptProperties(),key=sessionKey_(p.key);
    props.deleteProperty(key);props.deleteProperty(pairChild_(key));
    const cache=CacheService.getScriptCache(),head=pairHead_(key),old=cache.get(head);
    cache.remove(head);if(old)cache.remove(old);
    return ok_({closed:true});
  });
}

// The inbox is separate from GIS originals. Only an explicit owner setup may pin these folders.
const INBOX_NAME='원본접수', INBOX_TEMP_NAME='GIS_처리중';
const INBOX_TARGET=100*1024;
const INBOX_FIELDS='id,name,mimeType,size,md5Checksum,version,parents,trashed,appProperties';
const INBOX_FOLDER_FIELDS='id,name,mimeType,parents,trashed';
function inboxDigest_(algorithm,bytes){return Utilities.computeDigest(algorithm,bytes).map(b=>('0'+(b&255).toString(16)).slice(-2)).join('');}
function inboxSha_(bytes){return inboxDigest_(Utilities.DigestAlgorithm.SHA_256,bytes);}
function inboxHex_(v,len){return typeof v==='string'&&v.length===len&&/^[0-9a-f]+$/.test(v);}
function inboxDirect_(f,parent){return !!f&&!f.trashed&&Array.isArray(f.parents)&&f.parents.length===1&&f.parents[0]===parent;}
function inboxMeta_(id,token,fields=INBOX_FIELDS){
  if(!isId_(id))return null;
  const r=request_(url_(API+'/files/'+id,{fields:fields,supportsAllDrives:true}),token);
  if(r.getResponseCode()===404)return null;
  if(r.getResponseCode()!==200)throw Error('Inbox metadata unavailable');
  return json_(r);
}
function inboxFolders_(token,folder){
  const props=PropertiesService.getScriptProperties();
  const inbox=inboxMeta_(props.getProperty('PHOTO_INBOX_ID'),token,INBOX_FOLDER_FIELDS);
  const temp=inboxMeta_(props.getProperty('PHOTO_INBOX_TEMP_ID'),token,INBOX_FOLDER_FIELDS);
  if(!inboxDirect_(inbox,folder.id)||inbox.name!==INBOX_NAME||inbox.mimeType!=='application/vnd.google-apps.folder'||
     !inboxDirect_(temp,inbox.id)||temp.name!==INBOX_TEMP_NAME||temp.mimeType!=='application/vnd.google-apps.folder')return null;
  return {inbox:inbox.id,temp:temp.id,root:folder.id,props};
}
function inboxSource_(f,inbox){
  return inboxDirect_(f,inbox)&&f.mimeType==='image/jpeg'&&/\.jpe?g$/i.test(f.name||'')&&
    Number.isSafeInteger(Number(f.size))&&Number(f.size)>3&&Number(f.size)<=MAX_MEDIA&&
    inboxHex_(f.md5Checksum,32)&&/^[0-9]+$/.test(String(f.version||''));
}
function inboxRecordKey_(f){return 'GIS_INBOX_'+sha_(f.md5Checksum+':'+f.size);}
function inboxRecord_(props,key){
  const raw=props.getProperty(key);if(!raw)return null;
  const v=JSON.parse(raw);
  if(!isId_(v.id)||!inboxHex_(v.sha,64)||!inboxHex_(v.sourceSha,64)||!Number.isInteger(v.size)||v.size<4||v.size>INBOX_TARGET)throw Error('Invalid inbox reservation');
  return v;
}
function inboxStatic_(b){
  if(!b||b.length<4||(b[0]&255)!==255||(b[1]&255)!==216)return false;
  if(typeof GisPhotoCodec!=='undefined'&&typeof GisPhotoCodec.isStaticSource==='function'){
    try{return GisPhotoCodec.isStaticSource(b)===true;}catch(_){return false;}
  }
  return (b[b.length-2]&255)===255&&(b[b.length-1]&255)===217;
}
function inboxTrailer_(bytes){
  if(typeof GisPhotoCodec!=='undefined'&&typeof GisPhotoCodec.staticTrailer==='function'){
    return Array.from(GisPhotoCodec.staticTrailer(bytes),b=>b>127?b-256:b);
  }
  return [];
}
function inboxSameTrailer_(a,b){
  try{
    const x=inboxTrailer_(a),y=inboxTrailer_(b);
    return x.length===y.length&&x.every((v,i)=>(v&255)===(y[i]&255));
  }catch(_){return false;}
}
function inboxBytes_(f,token,max){
  if(Number(f.size)<4||Number(f.size)>max)return null;
  const r=request_(url_(API+'/files/'+f.id,{alt:'media',supportsAllDrives:true}),token);
  if(r.getResponseCode()===429||r.getResponseCode()>=500)throw Error('Temporary Drive media error');
  if(r.getResponseCode()!==200)return null;
  const b=r.getContent();
  if(b.length!==Number(f.size)||b.length>max||!inboxStatic_(b))return null;
  // Complete still JPEG or exact recognized static SEF; raw hashes include all trailer bytes.
  return b;
}
function inboxOutput_(v,c,key,token){
  const f=inboxMeta_(v.id,token);
  if(!f)return null;
  if((!inboxDirect_(f,c.temp)&&!inboxDirect_(f,c.root))||f.mimeType!=='image/jpeg'||
     f.appProperties?.gisInboxKey!==key||Number(f.size)!==v.size)throw Error('Inbox result does not match its reservation');
  return f;
}

function inboxUnchangedSource_(a,b,parent){
  return inboxSource_(b,parent)&&a.id===b.id&&a.md5Checksum===b.md5Checksum&&String(a.version)===String(b.version)&&Number(a.size)===Number(b.size);
}
// Owner opt-in only. "trashed" means the inbox copy is moved to Drive Trash,
// not permanently erased. Never call this for a target root photo.
function inboxCleanup_(src,v,c,key,token,rawProof=null){
  if(c.props.getProperty('PHOTO_INBOX_CLEANUP')!=='on')return 'disabled';
  if(!v.verified)return 'retained';
  try{
    const f=inboxOutput_(v,c,key,token);
    if(!inboxDirect_(f,c.root))return 'retained';
    const out=inboxBytes_(f,token,INBOX_TARGET);
    if(!out||inboxSha_(out)!==v.sha)return 'retained';
    let fresh=inboxMeta_(src.id,token);
    if(!inboxUnchangedSource_(src,fresh,c.inbox))return 'retained';
    const raw=rawProof||inboxBytes_(fresh,token,MAX_MEDIA);
    if(!raw||inboxDigest_(Utilities.DigestAlgorithm.MD5,raw)!==src.md5Checksum||inboxSha_(raw)!==v.sourceSha||!inboxSameTrailer_(raw,out))return 'retained';
    const outputNow=inboxOutput_(v,c,key,token);
    if(!inboxDirect_(outputNow,c.root)||String(outputNow.version)!==String(f.version)||outputNow.md5Checksum!==f.md5Checksum)return 'retained';
    fresh=inboxMeta_(src.id,token);
    if(!inboxUnchangedSource_(src,fresh,c.inbox)||c.props.getProperty('PHOTO_INBOX_CLEANUP')!=='on')return 'retained';
    const r=result_(request_(url_(API+'/files/'+fresh.id,{fields:'id,trashed,parents,md5Checksum,version',supportsAllDrives:true}),token,'patch',JSON.stringify({trashed:true}),'application/json'));
    if(r.ok&&r.data.id===fresh.id&&r.data.trashed===true)return 'trashed';
    return 'retained';
  }catch(_){return 'retained';}
}


// Server codec is a separate bounded, dependency-free Apps Script file. No
// source image is returned to the browser for this operation.
function inboxLeaseName_(key){return 'GIS_INBOX_LEASE_'+key;}
function inboxProcess_(p,src,c,token,folder){
  if(typeof GisPhotoCodec==='undefined'||typeof GisPhotoCodec.compress!=='function'||typeof GisPhotoCodec.verify!=='function')return error_(422,'서버 압축 준비 안 됨 · 원본 보존');
  const key=inboxRecordKey_(src),leaseName=inboxLeaseName_(key),lease=Utilities.getUuid(),lock=LockService.getScriptLock();
  if(!lock.tryLock(3000))return error_(503,'접수 준비 중 · 재시도');
  try{
    const active=JSON.parse(c.props.getProperty(leaseName)||'null');
    if(active&&active.until>Date.now())return error_(503,'같은 사진을 처리하고 있습니다.');
    c.props.setProperty(leaseName,JSON.stringify({id:lease,until:Date.now()+370000}));
  }finally{lock.releaseLock();}
  try{
    const raw=inboxBytes_(src,token,MAX_MEDIA);
    if(!raw||inboxDigest_(Utilities.DigestAlgorithm.MD5,raw)!==src.md5Checksum)return error_(409,'원본 사진 확인 실패');
    const sourceSha=inboxSha_(raw);
    let v=inboxRecord_(c.props,key);
    if(v&&v.sourceSha!==sourceSha)return error_(409,'원본 사진 내용이 일치하지 않습니다.');
    let f=v&&inboxOutput_(v,c,key,token);
    if(!f){
      let compressed;
      try{
        const output=GisPhotoCodec.compress(raw);
        if(!output||output.length<4||output.length>INBOX_TARGET||GisPhotoCodec.verify(raw,output)!==true)throw Error('unsafe');
        compressed=Array.from(output,b=>b>127?b-256:b);
      }catch(_){return error_(422,'서버 압축 미지원 · 원본 보존 (필요시 브라우저 압축)');}
      const srcNow=inboxMeta_(src.id,token);
      if(!inboxUnchangedSource_(src,srcNow,c.inbox))return error_(409,'원본 사진이 저장 전 변경됐습니다.');
      const sha=inboxSha_(compressed);
      if(!v){
        const generated=result_(request_(url_(API+'/files/generateIds',{count:1,space:'drive',type:'files'}),token));
        if(!generated.ok||!isId_(generated.data.ids?.[0]))return error_(503,'결과 파일 ID 생성 실패');
        v={id:generated.data.ids[0],size:compressed.length,sha,sourceSha,verified:false};
        c.props.setProperty(key,JSON.stringify(v));
      }else if(v.verified||v.sha!==sha||v.size!==compressed.length)return error_(409,'기존 처리 예약과 결과가 다릅니다. 원본은 보존되었습니다.');
      const made=multipart_({id:v.id,name:src.name.slice(0,250),parents:[c.temp],mimeType:'image/jpeg',appProperties:{gisInboxKey:key}},compressed,'image/jpeg',token);
      f=inboxOutput_(v,c,key,token);
      if(!f)return made.ok?error_(503,'결과 확인 지연'):made;
    }
    // Re-read actual persisted bytes, verify all original capture fields and exact SEF.
    const result=inboxBytes_(f,token,INBOX_TARGET);
    if(!result||inboxSha_(result)!==v.sha)return error_(409,'저장한 결과 파일의 내용이 일치하지 않습니다.');
    try{if(GisPhotoCodec.verify(raw,result)!==true)throw Error('unsafe');}
    catch(_){return error_(422,'서버 저장결과 GPS/촬영일 검증 실패 · 원본 보존');}
    const sourceNow=inboxMeta_(src.id,token);
    if(!inboxUnchangedSource_(src,sourceNow,c.inbox))return error_(409,'원본 사진이 저장 전 변경됐습니다.');
    const outputNow=inboxOutput_(v,c,key,token);
    if(!outputNow||String(outputNow.version)!==String(f.version)||outputNow.md5Checksum!==f.md5Checksum)return error_(409,'저장 결과가 변경됐습니다.');
    if(inboxDirect_(f,c.temp)){
      const moved=result_(request_(url_(API+'/files/'+v.id,{addParents:c.root,removeParents:c.temp,fields:INBOX_FIELDS,supportsAllDrives:true}),token,'patch','{}','application/json'));
      if(!moved.ok)return moved;
      if(!inboxDirect_(moved.data,c.root)||moved.data.md5Checksum!==f.md5Checksum||Number(moved.data.size)!==v.size)return error_(409,'GIS 결과 저장 위치 확인 실패');
    }
    const rootFile=inboxOutput_(v,c,key,token);
    if(!inboxDirect_(rootFile,c.root)||rootFile.md5Checksum!==f.md5Checksum)return error_(409,'GIS 저장 확인 실패');
    v.verified=true;c.props.setProperty(key,JSON.stringify(v));
    const hdrReduced=GisPhotoCodec.hasHdrGainMap(raw)===true&&GisPhotoCodec.hasHdrGainMap(result)!==true;
    const cleanup=inboxCleanup_(sourceNow,v,c,key,token,raw);
    return ok_({verified:true,size:v.size,cleanup,hdrReduced});
  }finally{
    if(lock.tryLock(3000)){
      try{const active=JSON.parse(c.props.getProperty(leaseName)||'null');if(active&&active.id===lease)c.props.deleteProperty(leaseName);}
      finally{lock.releaseLock();}
    }
  }
}
function inboxRpc_(p,token,folder,rawProof=null,knownFolders=null){
  const c=knownFolders||inboxFolders_(token,folder);if(!c)return error_(409,'원본접수 폴더 설정이 필요합니다.');
  if(p.action==='inboxList'){
    const params={q:"'"+q_(c.inbox)+"' in parents and trashed = false and mimeType != 'application/vnd.google-apps.folder'",
      pageSize:50,orderBy:'createdTime',fields:'nextPageToken,files('+INBOX_FIELDS+')',supportsAllDrives:true,includeItemsFromAllDrives:true};
    if(typeof p.pageToken==='string'&&p.pageToken.length<4096)params.pageToken=p.pageToken;
    const r=request_(url_(API+'/files',params),token),out=result_(r);if(!out.ok)return out;
    const files=(out.data.files||[]).filter(f=>inboxDirect_(f,c.inbox)).map(f=>{
      if(!inboxSource_(f,c.inbox))return {eligible:false};
      const v=inboxRecord_(c.props,inboxRecordKey_(f));
      return {eligible:true,id:f.id,name:f.name,size:f.size,md5:f.md5Checksum,version:String(f.version),done:!!v?.verified,cleanupPending:!!v?.verified&&c.props.getProperty('PHOTO_INBOX_CLEANUP')==='on'};
    });
    return ok_({files,nextPageToken:out.data.nextPageToken||''});
  }
  const src=inboxMeta_(p.id,token);
  if(!inboxSource_(src,c.inbox)||src.md5Checksum!==p.md5||String(src.version)!==String(p.version))return error_(409,'원본접수 사진이 변경됐거나 처리할 수 없습니다.');
  const key=inboxRecordKey_(src);
  if(p.action==='inboxProcess')return inboxProcess_(p,src,c,token,folder);
  if(p.action==='inboxMedia'){
    const bytes=inboxBytes_(src,token,MAX_MEDIA);
    if(!bytes||inboxDigest_(Utilities.DigestAlgorithm.MD5,bytes)!==src.md5Checksum)return error_(409,'원본 사진 확인 실패');
    const trailer=inboxTrailer_(bytes);
    return ok_({base64:Utilities.base64Encode(bytes),sha:inboxSha_(bytes),size:bytes.length,mime:'image/jpeg',trailer:trailer.length?Utilities.base64Encode(trailer):''});
  }
  const lock=LockService.getScriptLock();if(!lock.tryLock(5000))return error_(503,'다른 기기에서 원본접수를 처리하고 있습니다.');
  try{
    const active=JSON.parse(c.props.getProperty(inboxLeaseName_(key))||'null');
    if(active&&active.until>Date.now())return error_(503,'같은 사진을 처리하고 있습니다.');
    // Re-check parent, content and version after waiting for the lock.
    const fresh=inboxMeta_(src.id,token);
    if(!inboxSource_(fresh,c.inbox)||fresh.md5Checksum!==src.md5Checksum||String(fresh.version)!==String(src.version)||Number(fresh.size)!==Number(src.size))return error_(409,'원본 사진이 처리 중 변경됐습니다.');
    let v=inboxRecord_(c.props,key);
    if(p.action==='inboxPut'){
      if(!inboxHex_(p.sourceSha,64)||typeof p.base64!=='string'||p.base64.length>Math.ceil(INBOX_TARGET*4/3)+4||!(/^[A-Za-z0-9+/]+={0,2}$/).test(p.base64))return error_(400,'Invalid JPEG payload');
      const b=Utilities.base64Decode(p.base64);
      if(b.length<4||b.length>INBOX_TARGET||!inboxStatic_(b))return error_(400,'압축 결과는 100KB 이하 정적 JPEG여야 합니다.');
      // Reject loss of the validated static trailer before reserving a result ID.
      const original=rawProof||inboxBytes_(fresh,token,MAX_MEDIA);
      if(!original||inboxDigest_(Utilities.DigestAlgorithm.MD5,original)!==fresh.md5Checksum||inboxSha_(original)!==p.sourceSha||!inboxSameTrailer_(original,b))return error_(409,'원본 또는 삼성 촬영정보 추가데이터 불일치');
      const sha=inboxSha_(b);
      if(!v){
        const generated=result_(request_(url_(API+'/files/generateIds',{count:1,space:'drive',type:'files'}),token));
        if(!generated.ok||!isId_(generated.data.ids?.[0]))return error_(503,'결과 파일 ID 생성 실패');
        v={id:generated.data.ids[0],size:b.length,sha,sourceSha:p.sourceSha,verified:false};
        // Reserve the generated ID BEFORE creating a file. A full property store fails safely.
        c.props.setProperty(key,JSON.stringify(v));
      }else if(v.sourceSha!==p.sourceSha)return error_(409,'원본 사진 내용이 일치하지 않습니다.');
      const exists=inboxOutput_(v,c,key,token);
      if(!exists){
        if(v.verified||v.sha!==sha||v.size!==b.length)return error_(409,'기존 처리 예약과 결과가 다릅니다. 원본은 보존되었습니다.');
        const made=multipart_({id:v.id,name:src.name.slice(0,250),parents:[c.temp],mimeType:'image/jpeg',appProperties:{gisInboxKey:key}},b,'image/jpeg',token);
        if(!made.ok&&!inboxOutput_(v,c,key,token))return made;
      }
      return ok_({sha:v.sha,size:v.size});
    }
    if(!v||p.sourceSha!==v.sourceSha)return error_(409,'처리 예약 없음');
    const f=inboxOutput_(v,c,key,token);
    if(!f)return error_(409,'예약된 결과 파일 없음');
    const bytes=inboxBytes_(f,token,INBOX_TARGET);
    if(!bytes||inboxSha_(bytes)!==v.sha)return error_(409,'저장한 결과 파일의 내용이 일치하지 않습니다.');
    if(p.action==='inboxResult')return ok_({base64:Utilities.base64Encode(bytes),sha:v.sha,size:v.size,mime:'image/jpeg'});
    if(p.action==='inboxPublish'){
      if(p.sha!==v.sha)return error_(409,'결과 검증 값 불일치');
      // Compare actual immutable source and stored result's complete static trailer before publish.
      const original=rawProof||inboxBytes_(fresh,token,MAX_MEDIA);
      if(!original||inboxDigest_(Utilities.DigestAlgorithm.MD5,original)!==fresh.md5Checksum||inboxSha_(original)!==v.sourceSha||!inboxSameTrailer_(original,bytes))return error_(409,'원본 및 삼성 촬영정보 추가데이터 불일치');
      if(!inboxUnchangedSource_(fresh,inboxMeta_(fresh.id,token),c.inbox))return error_(409,'원본 사진이 저장 전 변경됐습니다.');
      const hdrReduced=typeof GisPhotoCodec!=='undefined'&&typeof GisPhotoCodec.hasHdrGainMap==='function'&&
        GisPhotoCodec.hasHdrGainMap(original)===true&&GisPhotoCodec.hasHdrGainMap(bytes)!==true;
      if(inboxDirect_(f,c.temp)){
        const moved=result_(request_(url_(API+'/files/'+v.id,{addParents:c.root,removeParents:c.temp,fields:INBOX_FIELDS,supportsAllDrives:true}),token,'patch','{}','application/json'));
        if(!moved.ok)return moved;
        if(!inboxDirect_(moved.data,c.root))return error_(409,'GIS 결과 저장 위치 확인 실패');
      }
      // Only newly reserved output is moved, and only after the browser's capture verification.
      v.verified=true;c.props.setProperty(key,JSON.stringify(v));
      const cleanup=inboxCleanup_(fresh,v,c,key,token,original);
      return ok_({verified:true,size:v.size,cleanup,hdrReduced});
    }
    return error_(400,'Unknown inbox operation');
  }finally{lock.releaseLock();}
}
// Run manually under the photo owner after confirming the named destination.
// Existing unique folder of each exact name may be bound; never search outside the pinned parent.
function setupPhotoInbox(){
  const token=ScriptApp.getOAuthToken(),rootFolder=folder_(token),props=PropertiesService.getScriptProperties();
  function ensure(parent,name,pin){
    const it=parent.getFoldersByName(name);
    const child=it.hasNext()?it.next():null;
    if(it.hasNext())throw Error('중복 폴더: '+name);
    const old=props.getProperty(pin);
    if(old&&(!child||child.getId()!==old))throw Error('기존 폴더 설정이 변경됐습니다: '+name);
    const result=child||parent.createFolder(name);
    props.setProperty(pin,result.getId());return result;
  }
  const inbox=ensure(DriveApp.getFolderById(rootFolder.id),INBOX_NAME,'PHOTO_INBOX_ID');
  ensure(inbox,INBOX_TEMP_NAME,'PHOTO_INBOX_TEMP_ID');
  if(!inboxFolders_(token,rootFolder))throw Error('원본접수 폴더 확인 실패');
}

// Never call during ordinary setup. Run manually only after explicit owner approval.
function enablePhotoInboxCleanup(){
  const token=ScriptApp.getOAuthToken(),folder=folder_(token);
  if(!inboxFolders_(token,folder))throw Error('원본접수 폴더 설정이 필요합니다.');
  PropertiesService.getScriptProperties().setProperty('PHOTO_INBOX_CLEANUP','on');
}
function disablePhotoInboxCleanup(){
  PropertiesService.getScriptProperties().deleteProperty('PHOTO_INBOX_CLEANUP');
}

function main_(p){
  if(p.action==='open')return open_(p);
  if(p.action==='pairCreate')return createPair_(p);
  if(p.action==='pairRedeem')return redeemPair_(p);
  if(!authed_(p))return error_(401,'Device session expired or revoked');
  if(p.action==='close')return closePhotoSession_(p);
  const token=ScriptApp.getOAuthToken(),folder=folder_(token);
  if(p.action==='check')return ok_({session:true,folderName:FOLDER_NAME});
  if(['inboxList','inboxMedia','inboxPut','inboxResult','inboxPublish','inboxProcess'].includes(p.action))return inboxRpc_(p,token,folder);
  if(p.action==='folder')return ok_({files:[folder]});
  if(p.action==='list')return list_(p,token,folder);
  if(p.action==='generate')return result_(request_(url_(API+'/files/generateIds',{count:1,space:'drive',type:'files'}),token));
  if(p.action==='meta'||p.action==='media'){
    const f=child_(p.id,token,folder);if(!f)return error_(404,'File not in GIS folder');
    if(p.action==='meta')return ok_(f);
    if(f.id===folder.id||Number(f.size)>MAX_MEDIA)return error_(413,'File too large');
    const r=request_(url_(API+'/files/'+f.id,{alt:'media',supportsAllDrives:true}),token);
    if(r.getResponseCode()!==200)return error_(r.getResponseCode(),'Media unavailable');
    const bytes=r.getContent();
    if(bytes.length>MAX_MEDIA)return error_(413,'File too large');
    return ok_({base64:Utilities.base64Encode(bytes),mime:f.mimeType||'application/octet-stream'});
  }
  if(p.action==='photo'){
    const name=String(p.name||''),mime=String(p.mime||'');
    if(!isId_(p.id)||!name||name.length>250||!/^(?:image\/(?:jpeg|jpg|png|webp|heic|heif|bmp|gif|tiff|avif))$/i.test(mime)||name===RECORDS_NAME||typeof p.base64!=='string'||p.base64.length>Math.ceil(MAX_MEDIA*4/3)+8)return error_(400,'Invalid photo or photo exceeds 16MB');
    const bytes=Utilities.base64Decode(p.base64);
    if(!bytes.length||bytes.length>MAX_MEDIA)return error_(413,'Photo file too large');
    return multipart_({id:p.id,name:name,parents:[folder.id],mimeType:mime},bytes,mime,token);
  }
  if(p.action==='records'){
    const doc=p.doc;
    if(!doc||typeof doc!=='object'||Array.isArray(doc))return error_(400,'Invalid records data');
    const body=JSON.stringify(doc);
    if(body.length>2*1024*1024)return error_(413,'Records too large');
    const found=list_({kind:'records'},token,folder);
    if(!found.ok)return found;
    const files=found.data.files||[];
    if(files.length>1)return error_(409,'Duplicate records files');
    if(files.length===1){
      const id=files[0].id;
      return result_(request_(url_(UP+'/'+id,{uploadType:'media',supportsAllDrives:true,fields:'id,modifiedTime'}),token,'patch',body,'application/json; charset=UTF-8'));
    }
    return multipart_({name:RECORDS_NAME,parents:[folder.id],mimeType:'application/json'},Utilities.newBlob(body).getBytes(),'application/json; charset=UTF-8',token);
  }
  return error_(400,'Unknown operation');
}
function doGet(){return output_({service:'GIS photo session',version:5,inbox:'parallel-fast-camera-preview',pairing:'single-use',privateOperations:'session required'});}
function doPost(e){
  try{
    const raw=e?.postData?.contents;
    if(typeof raw!=='string'||raw.length>Math.ceil(MAX_MEDIA*4/3)+100000)return output_(error_(413,'Request too large'));
    const p=JSON.parse(raw);
    return output_(main_(p));
  }catch(e){return output_(error_(500,'Photo session service error'));}
}
// Run once under the photo owner's account to authorize Drive and confirm the exact folder.
// DriveApp call ensures Apps Script declares Drive authorization (manifest may specify explicitly).
function setupPhotoSession(){const token=ScriptApp.getOAuthToken();DriveApp.getRootFolder().getName(); const f=folder_(token); console.log('GIS photo folder verified: '+f.name);}
