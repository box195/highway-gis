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
function main_(p){
  if(p.action==='open')return open_(p);
  if(p.action==='pairCreate')return createPair_(p);
  if(p.action==='pairRedeem')return redeemPair_(p);
  if(!authed_(p))return error_(401,'Device session expired or revoked');
  if(p.action==='close')return closePhotoSession_(p);
  const token=ScriptApp.getOAuthToken(),folder=folder_(token);
  if(p.action==='check')return ok_({session:true,folderName:FOLDER_NAME});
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
function doGet(){return output_({service:'GIS photo session',version:2,pairing:'single-use',privateOperations:'session required'});}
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
