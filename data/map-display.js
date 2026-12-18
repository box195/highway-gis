// Names stay at their geographic point. Only compact symbols are separated.
(function(root){
 'use strict';
 const junctions=[
  {id:'MAP_PANGYO_IC',name:'판교IC',type:'IC',lat:37.39742,lng:127.10066,desc:'경부고속도로 판교 나들목',coordinate_status:'PUBLIC_REFERENCE'},
  {id:'MAP_SINGAL_JC',name:'신갈JC',type:'JCT',lat:37.295386,lng:127.103562,desc:'경부고속도로 · 영동고속도로 분기점',coordinate_status:'PUBLIC_REFERENCE'}
 ];
 const key=s=>String(s||'').replace(/\s/g,'').toUpperCase().replace(/JCT$/,'JC');
 function withJunctions(items=[]){const seen=new Set(items.map(p=>key(p.name)));return [...items,...junctions.filter(p=>!seen.has(key(p.name)))];}
 const officeKey=o=>JSON.stringify([o.id||String(o.name||'').replace(/\s/g,''),Number(o.lat),Number(o.lng)]);
 const overlaps=(a,b,gap=2)=>a.x<b.x+b.width+gap&&a.x+a.width+gap>b.x&&a.y<b.y+b.height+gap&&a.y+a.height+gap>b.y;
 const MAX_ICON_SHIFT=28;
 const nearby=[];
 for(let dx=-MAX_ICON_SHIFT;dx<=MAX_ICON_SHIFT;dx+=2)for(let dy=-MAX_ICON_SHIFT;dy<=MAX_ICON_SHIFT;dy+=2)
  if(dx*dx+dy*dy<=MAX_ICON_SHIFT**2)nearby.push({dx,dy});
 nearby.sort((a,b)=>a.dx*a.dx+a.dy*a.dy-b.dx*b.dx-b.dy*b.dy||b.dx-a.dx||b.dy-a.dy);
 function placeIcons(items,previous=new Map()){
  const placed=[];
  for(const item of items.slice().sort((a,b)=>(b.priority||0)-(a.priority||0)||String(a.id).localeCompare(String(b.id)))){
   const saved=previous.get(item.id);let best=null;
   for(const offset of [...(saved?[saved]:[]),...nearby]){
    const rect={...item,x:item.x+offset.dx,y:item.y+offset.dy,...offset};
    if(!placed.some(p=>overlaps(rect,p))){best=rect;break;}
   }
   // A very low zoom must never send an icon far away from its real point.
   best??={...item,dx:0,dy:0};previous.set(item.id,{dx:best.dx,dy:best.dy});placed.push(best);
  }
  return placed;
 }
 function create(map,leaflet){
  let markers=[],frame=0;
  const previous=new Map(),leaders=leaflet.layerGroup().addTo(map);
  const schedule=()=>{if(!frame)frame=requestAnimationFrame(layout);};
  function layout(){
   frame=0;leaders.clearLayers();const entries=[];
   const zoom=map.getZoom();
   const sizes=zoom>=10?[16,14]:zoom>=9?[12,10]:zoom>=8?[8,6]:zoom>=7?[6,5]:[4,3];
   map.getContainer().style.setProperty('--map-office-icon-size',`${sizes[0]}px`);
   map.getContainer().style.setProperty('--map-junction-icon-size',`${sizes[1]}px`);
   for(const entry of markers){
    const node=entry.marker.getElement?.();if(!node)continue;
    for(const label of node.querySelectorAll('[data-map-label]')){label.style.translate='';label.style.visibility='';}
    const icon=node.querySelector('.map-junction-symbol,.custom-office-symbol,.map-inspection-anchor');
    if(!icon)continue;icon.style.translate='';const rect=icon.getBoundingClientRect();if(!rect.width||!rect.height)continue;
    const p=entry.marker.getLatLng();entries.push({...entry,icon,id:JSON.stringify([p.lat,p.lng,node.textContent.replace(/\s+/g,' ').trim()]),x:rect.left,y:rect.top,width:rect.width,height:rect.height});
   }
   for(const p of placeIcons(entries,previous)){
    p.icon.style.translate=`${p.dx}px ${p.dy}px`;
    if(Math.hypot(p.dx,p.dy)<=3)continue;
    const a=map.latLngToContainerPoint(p.marker.getLatLng());
    leaflet.polyline([p.marker.getLatLng(),map.containerPointToLatLng([a.x+p.dx,a.y+p.dy])],{color:p.color||'#64748b',weight:1,opacity:.6,interactive:false}).addTo(leaders);
   }
  }
  map.on('moveend zoomend resize',schedule);
  const observer=typeof ResizeObserver!=='undefined'?new ResizeObserver(schedule):null;observer?.observe(map.getContainer());document.fonts?.ready.then(schedule);
  return {
   begin(){markers=[];leaders.clearLayers();schedule();},
   add(marker,priority=0,color='#64748b'){
    marker.getElement?.()?.querySelector('.custom-office-icon > div > div:first-child')?.classList.add('custom-office-symbol');
    markers.push({marker,priority,color});schedule();
   },schedule,
   destroy(){map.off('moveend zoomend resize',schedule);observer?.disconnect();if(frame)cancelAnimationFrame(frame);leaders.remove();previous.clear();}
  };
 }
 root.HighwayMapDisplay={withJunctions,officeKey,overlaps,placeIcons,MAX_ICON_SHIFT,create};
})(globalThis);

// GIS-STREETVIEW-LIVE-V04: standalone drawer integration; no auto SDK or coordinate requests.
(function(root){
  'use strict';
  if(typeof document==='undefined')return;
// Host owns SDK loading and persistence. No requests until open().
const result = (status, reason) => ({status, captureDate:null, ...(reason ? {reason} : {})});
const idOK = n => Number.isSafeInteger(n) && n > 0;
const targetOK = t => t && Number.isFinite(t.lat) && Math.abs(t.lat)<=90 && Number.isFinite(t.lng) && Math.abs(t.lng)<=180;
const viewOK = v => v && Number.isFinite(v.pan) && v.pan>=0 && v.pan<=360 && Number.isFinite(v.tilt) && Math.abs(v.tilt)<=90 && Number.isInteger(v.zoom) && Math.abs(v.zoom)<=3;
const savedOK = s => s?.provider==='kakao' && idOK(s.panoId) && viewOK(s.view);
function mountKakao(container, options={}) {
  if (!container?.ownerDocument || !container.appendChild) throw new TypeError('container required');
  const radius = options.radius ?? 50, timeout = options.timeoutMs ?? 12000;
  if (!Number.isFinite(radius)||radius<=0||!Number.isFinite(timeout)||timeout<=0) throw new RangeError('invalid options');
  let active=null, disposed=false, current=null, status='unconfigured', target=null;
  const notify = r => { status=r.status; try { options.onStatus?.(r); } catch {} return r; };
  function clear() {
    if (!current) return;
    const {maps,rv,node,listeners}=current; current=null;
    for (const [event,fn] of listeners) { try { maps.event.removeListener(rv,event,fn); } catch {} }
    node.remove();
  }
  function cancel(reason) { if(active) active.finish(result('stale',reason)); }
  function open({target:t,savedView,signal}={}) {
    cancel('superseded'); clear(); target=null;
    if(disposed || signal?.aborted) return Promise.resolve(notify(result('stale',disposed?'disposed':'aborted')));
    if(!targetOK(t)) return Promise.resolve(notify(result('error','invalid-target')));
    target={lat:t.lat,lng:t.lng};
    const maps=options.maps ?? globalThis.kakao?.maps;
    if(!maps?.Roadview || !maps?.RoadviewClient || !maps?.LatLng || !maps?.event) return Promise.resolve(notify(result('unconfigured','sdk-not-ready')));
    return new Promise(resolve=>{
      let timer, done=false, phase='lookup';
      const abort=()=>finish(result('stale','aborted'));
      function finish(r) {
        if(done) return; done=true; clearTimeout(timer); signal?.removeEventListener('abort',abort);
        if(active===job) { active=null; if(r.status!=='available') clear(); notify(r); }
        resolve(r);
      }
      const job={finish}; active=job;
      signal?.addEventListener('abort',abort,{once:true});
      const saved=savedOK(savedView)?{panoId:savedView.panoId,view:{...savedView.view}}:null;
      timer=setTimeout(()=>finish(result(phase==='saved'?'stale':'error',phase==='saved'?'saved-pano-unverified':'timeout')),timeout);
      notify(result('loading'));
      if(done) return;
      try {
        const pos=new maps.LatLng(t.lat,t.lng);
        const client=new maps.RoadviewClient();
        client.getNearestPanoId(pos,radius,nearest=>{
          if(done || phase!=='lookup') return;
          if(nearest===null && !saved) return finish(result('unavailable','no-pano'));
          if(nearest!==null && !idOK(nearest)) return finish(result('error','invalid-pano-response'));
          const wanted=saved?.panoId ?? nearest;
          phase=saved?'saved':'nearest';
          try {
            const node=container.ownerDocument.createElement('div');
            node.style.width='100%'; node.style.height='100%'; container.appendChild(node);
            current={maps,node,rv:null,listeners:[]};
            const rv=new maps.Roadview(node); current.rv=rv;
            let initialized=false;
            const ready=()=>{
              if(done || !initialized) return;
              try {
                if(rv.getPanoId()!==wanted) return;
                if(saved) rv.setViewpoint(saved.view);
                if(!viewOK(rv.getViewpoint())) return finish(result('error','invalid-viewpoint'));
                finish(result('available'));
              } catch { finish(result('error','viewpoint-failed')); }
            };
            for(const [event,fn] of [['init',()=>{initialized=true;ready();}],['panoid_changed',ready]]) {
              current.listeners.push([event,fn]); maps.event.addListener(rv,event,fn);
            }
            rv.setPanoId(wanted,pos);
          } catch { finish(result('error','roadview-init-failed')); }
        });
      } catch { finish(result('error','lookup-failed')); }
    });
  }
  function getView(){
    if(status!=='available'||!current) return null;
    try { const panoId=current.rv.getPanoId(), v=current.rv.getViewpoint();
      return idOK(panoId)&&viewOK(v)?{provider:'kakao',panoId,captureDate:null,view:{pan:v.pan,tilt:v.tilt,zoom:v.zoom}}:null;
    } catch { return null; }
  }
  return {open,getView,
    setAngles(v){if(status!=='available'||!current||!viewOK(v))return false;try{const {rv,maps}=current;rv.setViewpoint(typeof maps.Viewpoint==='function'?new maps.Viewpoint(v.pan,v.tilt,v.zoom):{pan:v.pan,tilt:v.tilt,zoom:v.zoom});return viewOK(rv.getViewpoint());}catch{return false;}},
    setView(savedView){ if(!savedOK(savedView)||!target||disposed) return Promise.resolve(result('error','invalid-saved-view')); return open({target,savedView}); },
    getHistoryOptions(){return {supported:false,reason:'public-sdk-no-history-api'};},
    getExternalLink({target:t}={}){return targetOK(t)?`https://map.kakao.com/link/roadview/${t.lat},${t.lng}`:null;},
    resize(){if(current?.rv) current.rv.relayout();},
    dispose(){if(disposed)return; disposed=true; cancel('disposed'); clear(); target=null; status='stale';}
  };
}
  // Keep only a user-selected viewing angle; resolve a new pano through the official SDK on every open.
  const PREF='highway.streetview.kakao.angle.v1:';
  const NAVER_PREF='highway.streetview.naver.share.v1:',naverMemory=new Map();
  const NAVER_FILE='naver-streetview-links.json',naverPublished=new Map();
  let naverLoaded=false,naverLoading=null;
  function validNaverId(k){try{const a=JSON.parse(k);return typeof k==='string'&&k.length<=1024&&Array.isArray(a)&&a.length===3&&a.every(x=>typeof x==='string'&&x.length>0)&&(a[1]==='id'||a[1]==='name')&&JSON.stringify(a)===k;}catch{return false;}}
  function parseNaverFile(data){
    if(data?.version!==1||!Array.isArray(data.links)||data.links.length>20000)throw Error('공용 링크 파일 형식 오류');
    const out=new Map();
    for(const row of data.links){if(!Array.isArray(row)||row.length!==2||!validNaverId(row[0])||out.has(row[0]))throw Error('공용 링크 식별자 오류');const v=naverShareURL(row[1]);if(!v)throw Error('공용 네이버 링크 형식 오류');out.set(row[0],v);}
    return out;
  }
  async function loadNaverPublished(force=false){
    if(naverLoading)return naverLoading;
    if(naverLoaded&&!force)return;
    if(naverWriteBusy)throw Error('저장 중에는 새로고침할 수 없습니다.');
    if(tokenOK(naverWriteToken)){const task=(async()=>replacePublished(decodeGitHubFile(await githubNaverRequest('GET',naverWriteToken))))();naverLoading=task;try{await task;}finally{if(naverLoading===task)naverLoading=null;}return;}
    const task=(async()=>{const r=await fetch(new URL('./data/'+NAVER_FILE,document.baseURI),{cache:'no-store',credentials:'same-origin'});if(!r.ok)throw Error('GitHub 공용 링크 조회 실패 ('+r.status+')');const raw=await r.text();if(raw.length>8*1024*1024)throw Error('공용 링크 파일 용량 초과');const next=parseNaverFile(JSON.parse(raw));naverPublished.clear();for(const [k,v] of next)naverPublished.set(k,v);naverLoaded=true;})();
    naverLoading=task;try{await task;}finally{if(naverLoading===task)naverLoading=null;}
  }
  function localNaverShare(k){if(naverMemory.has(k))return naverMemory.get(k);try{const raw=localStorage.getItem(NAVER_PREF+k);return raw==='null'?null:naverShareURL(raw)||undefined;}catch{return undefined;}}
  // Repository-scoped token lives in page memory only; never persist it.
  const NAVER_API='https://api.github.com/repos/box195/highway-gis/contents/data/'+NAVER_FILE;
  let naverWriteToken='',naverWriteBusy=false;
  function tokenOK(t){return typeof t==='string'&&/^github_pat_[A-Za-z0-9_]{20,250}$/.test(t);}
  function githubError(status){
    if(status===401){naverWriteToken='';return Error('인증이 만료되었거나 토큰이 잘못되었습니다. 다시 연결하세요.');}
    if(status===403||status===404)return Error('GitHub 저장 권한을 확인하세요. highway-gis 저장소의 Contents: Read and write 권한이 필요합니다.');
    if(status===409||status===422)return Error('동시 수정 충돌 또는 저장 거부 · 다시 시도하세요.');
    return Error('GitHub 요청 실패 ('+status+')');
  }
  async function githubNaverRequest(method,token,body){
    const opts={method,cache:'no-store',credentials:'omit',redirect:'error',headers:{Accept:'application/vnd.github+json','X-GitHub-Api-Version':'2022-11-28',Authorization:'Bearer '+token}};
    if(body){opts.headers['Content-Type']='application/json';opts.body=JSON.stringify(body);}
    let r;try{r=await fetch(NAVER_API+(method==='GET'?'?ref=main':''),opts);}catch{throw Error('GitHub 연결 실패 · 네트워크를 확인하세요.');}
    if(!r.ok)throw githubError(r.status);
    return r.json();
  }
  function decodeGitHubFile(file){
    if(file?.encoding!=='base64'||typeof file.content!=='string'||file.content.length>12*1024*1024||!/^([a-f0-9]{40})$/.test(file.sha))throw Error('GitHub 파일 형식 오류 또는 용량 초과');
    const bytes=Uint8Array.from(atob(file.content.replace(/\s/g,'')),c=>c.charCodeAt(0));
    return parseNaverFile(JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes)));
  }
  function encodeGitHubFile(links){
    const raw=JSON.stringify({version:1,links:Array.from(links).sort((a,b)=>a[0].localeCompare(b[0]))},null,2)+'\n';
    parseNaverFile(JSON.parse(raw));
    const bytes=new TextEncoder().encode(raw);if(bytes.length>900000)throw Error('GitHub 링크 파일 용량 한도 초과');
    let binary='';for(let i=0;i<bytes.length;i+=8192)binary+=String.fromCharCode(...bytes.subarray(i,i+8192));return btoa(binary);
  }
  function replacePublished(map){naverPublished.clear();for(const [k,v] of map)naverPublished.set(k,v);naverLoaded=true;}
  function dropLocalIf(k,v){
    if(localNaverShare(k)!==v)return;
    naverMemory.delete(k);try{localStorage.removeItem(NAVER_PREF+k);}catch{naverMemory.set(k,v);}
  }
  function collectLocalLinks(){
    const keys=new Set(naverMemory.keys());
    try{for(let i=0;i<localStorage.length;i++){const k=localStorage.key(i);if(k?.startsWith(NAVER_PREF))keys.add(k.slice(NAVER_PREF.length));}}catch{}
    const out=new Map();for(const k of keys){if(!validNaverId(k))continue;const v=localNaverShare(k);if(v===null||v)out.set(k,v);}
    return out;
  }
  async function commitNaver(task){
    if(naverWriteBusy)throw Error('다른 저장이 진행 중입니다.');
    if(!tokenOK(naverWriteToken))throw Error('GitHub 편집 인증이 필요합니다.');
    naverWriteBusy=true;const token=naverWriteToken;
    try{
      if(naverLoading)try{await naverLoading;}catch{}
      const file=await githubNaverRequest('GET',token),fresh=decodeGitHubFile(file);
      const next=new Map(fresh),applied=new Map();let skipped=0;
      if(task.kind==='one'){
        if(!validNaverId(task.key)||(task.value!==null&&!naverShareURL(task.value)))throw Error('시설 또는 링크 오류');
        if(task.value===null)next.delete(task.key);else next.set(task.key,task.value);
        applied.set(task.key,task.value);
      }else if(task.kind==='migrate'){
        for(const [k,v] of collectLocalLinks()){if(v===null||fresh.has(k)){if(v!==null&&fresh.get(k)===v)applied.set(k,v);else skipped++;continue;}next.set(k,v);applied.set(k,v);}
      }else throw Error('지원하지 않는 저장 작업');
      const changed=next.size!==fresh.size||Array.from(next).some(([k,v])=>fresh.get(k)!==v);
      let commit=null;
      if(changed){const result=await githubNaverRequest('PUT',token,{message:'Update Naver streetview links',content:encodeGitHubFile(next),sha:file.sha,branch:'main'});commit=result?.commit?.sha;if(!/^[a-f0-9]{40}$/.test(commit||''))throw Error('커밋 결과 확인 실패 · 다시 조회하세요.');}
      replacePublished(next);for(const [k,v] of applied)dropLocalIf(k,v);
      return {commit,applied:applied.size,skipped,total:next.size};
    }finally{naverWriteBusy=false;}
  }
  function naverShareURL(value){
    if(typeof value!=='string'||value.length>4096)return null;
    try{
      const u=new URL(value.trim());
      if(u.protocol!=='https:'||u.username||u.password||u.port)return null;
      if(u.hostname==='map.naver.com'&&/^\/p(?:\/|$)/.test(u.pathname)&&u.searchParams.get('p')?.trim())return u.href;
      if(u.hostname==='naver.me'&&/^\/[a-zA-Z0-9]+\/?$/.test(u.pathname)&&!u.search&&!u.hash)return u.href;
      if((u.hostname==='viewer.map.naver.com'||u.hostname==='app.map.naver.com')&&/^\/panorama\/?$/.test(u.pathname)&&naverWebShare(u))return u.href;
    }catch{}
    return null;
  }
  // Open NAVER's own web viewer, which accepts latlng without our loading an SDK.
  function naverWebShare(u){
    const out=new URL('https://viewer.map.naver.com/panorama'),q=u.searchParams;
    let id,heading,tilt,fov;
    if(u.hostname==='map.naver.com'){
      const p=(q.get('p')||'').split(',');[id,heading,tilt,fov]=p;
    }else if((u.hostname==='viewer.map.naver.com'||u.hostname==='app.map.naver.com')&&/^\/panorama\/?$/.test(u.pathname)){
      id=q.get('id');heading=q.get('heading');tilt=q.get('tilt');fov=q.get('fov');
      if(!id){const raw=q.get('latlng'),parts=raw?.split(',');
        if(parts?.length!==2||parts.some(v=>!v.trim())||!targetOK({lat:Number(parts[0]),lng:Number(parts[1])}))return null;
        out.searchParams.set('latlng',parts.map(Number).join(','));
      }
    }else return null;
    if(id){
      if(!/^[A-Za-z0-9_+\/-]{10,200}={0,2}$/.test(id))return null;
      out.searchParams.set('id',id.replace(/\+/g,'-').replace(/\//g,'_').replace(/=+$/,''));
    }else if(!out.searchParams.has('latlng'))return null;
    for(const [name,raw,min,max] of [['heading',heading,-360,360],['tilt',tilt,-90,90],['fov',fov,1,180]]){
      if(raw!=null&&String(raw).trim()!==''&&Number.isFinite(Number(raw))&&Number(raw)>=min&&Number(raw)<=max)out.searchParams.set(name,String(Number(raw)));
    }
    out.searchParams.set('lang','ko');return out.href;
  }
  function naverWebURL(target,share){
    const valid=naverShareURL(share);if(valid){const saved=naverWebShare(new URL(valid));if(saved)return saved;}
    if(!targetOK(target))return null;
    const u=new URL('https://viewer.map.naver.com/panorama');u.searchParams.set('latlng',target.lat+','+target.lng);u.searchParams.set('lang','ko');return u.href;
  }
  function getNaverShare(k){if(!k)return null;const v=localNaverShare(k);return v!==undefined?v:naverPublished.get(k)||null;}
  function saveNaverShare(k,url){const v=naverShareURL(url);if(!k||!v)return false;naverMemory.set(k,v);try{localStorage.setItem(NAVER_PREF+k,v);return true;}catch{return false;}}
  function clearNaverShare(k){if(!k)return false;naverMemory.set(k,null);try{localStorage.setItem(NAVER_PREF+k,'null');return true;}catch{return false;}}
  const memory=new Map(), visited=new Map();
  let sdkKey='53a679a65e18c5ff5bc17bedb3011583',sdkPromise=null,active=null,generation=0;
  const identityIndex = packs => {
    const counts=new Map(),objects=new WeakMap();
    for(const p of Object.values(packs||{}))for(const m of p.manholes||[]){
      const branch=m.branch_code||p.branch_code,id=m.id??m.name;
      if(!branch||id==null||String(id).trim()==='')continue;
      const k=JSON.stringify([String(branch),m.id==null?'name':'id',String(id)]);
      counts.set(k,(counts.get(k)||0)+1);objects.set(m,k);
    }
    return {key(m){const k=objects.get(m);return counts.get(k)===1?k:null;}};
  };
  function readAngle(k){if(!k)return null;try{const v=JSON.parse(localStorage.getItem(PREF+k)||'null');if(viewOK(v))return {pan:v.pan,tilt:v.tilt,zoom:v.zoom};}catch{}return memory.get(k)||null;}
  function saveAngle(k,v){if(!k||!viewOK(v))throw Error('invalid-angle');const a={pan:v.pan,tilt:v.tilt,zoom:v.zoom};memory.set(k,a);try{localStorage.setItem(PREF+k,JSON.stringify(a));return true;}catch{return false;}}
  function eraseAngle(k){if(!k)return;memory.delete(k);visited.delete(k);try{localStorage.removeItem(PREF+k);}catch{}}
  const ready=()=>!!(root.kakao?.maps?.Roadview&&root.kakao?.maps?.RoadviewClient&&root.kakao?.maps?.LatLng&&root.kakao?.maps?.event);
  function sdk(key){
    if(ready())return Promise.resolve(root.kakao.maps);
    if(sdkPromise)return sdkPromise;
    const p=new Promise((resolve,reject)=>{
      let done=false,timer;const script=document.createElement('script');
      function finish(reason){if(done)return;done=true;clearTimeout(timer);script.onload=script.onerror=null;
        if(reason){script.remove();reject(Error(reason));}else resolve(root.kakao.maps);
      }
      script.async=true;script.src='https://dapi.kakao.com/v2/maps/sdk.js?appkey='+encodeURIComponent(key)+'&autoload=false';
      script.onerror=()=>finish('SDK 스크립트 차단/인증 실패 · JavaScript 키, 등록 도메인, 네트워크 확인');
      script.onload=()=>{try{if(ready())finish();else if(typeof root.kakao?.maps?.load==='function')root.kakao.maps.load(()=>finish(ready()?null:'SDK 초기화 실패'));else finish('카카오 SDK 초기화 함수 없음');}catch{finish('SDK 초기화 예외');}};
      timer=setTimeout(()=>finish('SDK 로드 시간 초과 · 키/도메인 또는 네트워크 확인'),15000);document.head.append(script);
    });
    sdkPromise=p;p.catch(()=>{if(sdkPromise===p)sdkPromise=null;});return p;
  }
  function close(){generation++;const a=active;active=null;if(!a)return;try{a.controller?.abort();}catch{}try{a.adapter?.dispose();}catch{}try{a.observer?.disconnect();}catch{}try{a.section.remove();}catch{}}
  function create(tag,label,parent){const n=document.createElement(tag);n.textContent=label||'';parent.append(n);return n;}
  function button(label,fn,parent){const n=create('button',label,parent);n.type='button';n.style.cssText='border:1px solid #64748b;border-radius:6px;padding:7px 9px;margin:2px;color:inherit;background:#334155;cursor:pointer;font-size:12px';n.addEventListener('click',fn);return n;}
  // Provider buttons are explicit requests; never query automatically when opening a facility.
  function attach(type,item){
    if(type!=='manhole'||!item)return;
    const body=document.getElementById('drawer-body');if(!body)return;
    const target={lat:Number(item.lat),lng:Number(item.lng)};
    if(item.lat==null||item.lng==null||String(item.lat).trim()===''||String(item.lng).trim()===''||!targetOK(target))return;
    let key=null;try{key=identityIndex(AppState.loadedDataPacks).key(item);}catch{}
    const section=document.createElement('section');section.dataset.streetviewVersion='v046-web';section.style.cssText='padding:9px;border:1px solid #475569;border-radius:10px;background:#0f172a;color:#e2e8f0';body.prepend(section);
    const a={section,controller:null,adapter:null,observer:null,seq:0,busy:false,available:false};active=a;
    const head=create('div','거리뷰 · v0.4.6',section);head.style.cssText='font-weight:700;color:#67e8f9;font-size:13px';
    const note=create('p','거리뷰 버튼을 누르면 선택한 위치가 해당 지도 서비스에 전송됩니다. 외부 조회가 승인된 시설만 사용하세요. 카카오: 내장 영상 / 네이버: 웹 거리뷰. 공용 링크는 GitHub에 공개됩니다.',section);note.style.cssText='margin:4px 0;color:#cbd5e1;font-size:11px';
    const row=create('div','',section);row.style.cssText='display:flex;flex-wrap:wrap;gap:2px';
    const panel=create('div','',section);panel.hidden=true;
    const status=create('p','카카오 로드뷰를 선택하세요.',panel);status.setAttribute('role','status');status.style.cssText='font-size:11px;overflow-wrap:anywhere;color:#cbd5e1';
    const viewer=create('div','',panel);viewer.style.cssText='height:clamp(260px,42vh,460px);width:100%;min-width:0;position:relative;overflow:hidden;background:#020617;border-radius:6px';viewer.hidden=true;
    const actions=create('div','',panel);actions.style.cssText='display:flex;flex-wrap:wrap;gap:2px';
    const info=create('p','',panel);info.style.cssText='font-size:11px;color:#cbd5e1;overflow-wrap:anywhere';
    const keyRow=create('div','',panel);keyRow.style.cssText='margin:4px 0';keyRow.hidden=true;
    const input=create('input','',keyRow);input.type='password';input.autocomplete='off';input.spellcheck=false;input.placeholder='카카오 JavaScript 키 (32자리)';input.setAttribute('aria-label','카카오 JavaScript 키');input.style.cssText='max-width:100%;width:100%;padding:8px;background:#020617;border:1px solid #64748b;border-radius:5px;color:#fff';
    const submit=button('키 입력 후 로드뷰 조회',()=>{
      const k=input.value.trim();if(!/^[a-f0-9]{32}$/i.test(k)){status.textContent='JavaScript 키 32자리를 확인하세요.';return;}
      sdkKey=k;input.value='';keyRow.hidden=true;void open(true);
    },keyRow);
    const stopViewer=()=>{a.seq++;a.controller?.abort();try{a.adapter?.dispose();}catch{}a.adapter=null;a.available=false;a.busy=false;viewer.replaceChildren();viewer.hidden=true;};
    const alive=(seq)=>active===a&&a.seq===seq&&section.isConnected;
    function update(){const v=readAngle(key);save.disabled=!a.available||!key||a.busy;restore.disabled=!v||a.busy;reset.disabled=!v||a.busy;latest.disabled=a.busy;hide.disabled=panel.hidden;info.textContent=!key?'시설 ID 중복/미확인: 저장 비활성':v?'저장 각도: '+v.pan.toFixed(1)+'° / 기울기 '+v.tilt.toFixed(1)+'° / 확대 '+v.zoom:'저장 각도 없음';}
    async function open(useSaved){
      if(active!==a)return;stopViewer();const seq=a.seq;a.busy=true;panel.hidden=false;viewer.hidden=false;status.textContent='카카오 SDK 불러오는 중…';update();
      try{
        const maps=await sdk(sdkKey);if(!alive(seq))return;
        a.controller=new AbortController();a.adapter=mountKakao(viewer,{maps,timeoutMs:15000,radius:50});
        status.textContent='로드뷰 조회 중…';const r=await a.adapter.open({target,signal:a.controller.signal});if(!alive(seq))return;
        a.available=r.status==='available';if(!a.available){viewer.hidden=true;status.textContent=r.status==='unavailable'?'주변 50m 이내 로드뷰 없음':'로드뷰 조회 실패 · '+(r.reason||r.status);return;}
        a.adapter.resize();const old=readAngle(key),cur=a.adapter.getView();let message='카카오 로드뷰 · 드래그/확대 조절 가능';
        if(useSaved&&old&&cur){const prev=key&&visited.get(key);const applied=a.adapter.setAngles(old);message=applied?(prev&&prev!==cur.panoId?'촬영 지점 변경 · 새 영상에 저장 각도 적용, 방향 확인 필요':'현재 조회 영상에 저장 각도 적용 · 촬영 지점 변경 가능'):'저장 각도 적용 실패';}
        if(key&&cur)visited.set(key,cur.panoId);status.textContent=message;
      }catch(e){if(alive(seq)){viewer.hidden=true;status.textContent=String(e?.message||'SDK 또는 조회 실패').replace(/[a-f0-9]{32}/ig,'[키 숨김]');if(!ready()){sdkKey='';keyRow.hidden=false;}}}
      finally{if(alive(seq)){a.busy=false;update();}}
    }
    function select(useSaved){panel.hidden=false;if(!ready()&&!sdkKey){keyRow.hidden=false;status.textContent='카카오 JavaScript 키를 한 번 입력하세요. 키는 이 페이지에서만 사용됩니다.';input.focus();update();return;}void open(useSaved);}
    const kakaoButton=button('카카오 로드뷰',()=>select(true),row);
    const naverMapURL=naverWebURL(target);
    const naverOpen=button('네이버 웹 거리뷰 ↗',()=>{root.open(naverWebURL(target,getNaverShare(key)),'_blank','noopener,noreferrer');},row);
    const naverOriginal=button('저장 원본 링크 ↗',()=>{const link=getNaverShare(key);if(link)root.open(link,'_blank','noopener,noreferrer');},row);naverOriginal.hidden=true;
    const naverHint=create('p','',section);naverHint.style.cssText='font-size:11px;color:#cbd5e1;margin:4px 0';naverHint.hidden=true;
    const naverEdit=button('네이버 시점 저장',()=>{naverForm.hidden=!naverForm.hidden;if(!naverForm.hidden){naverInput.value=getNaverShare(key)||'';naverInput.focus();}},row);
    naverEdit.disabled=!key;
    const naverForm=create('div','',section);naverForm.hidden=true;
    naverForm.style.cssText='margin:5px 0;padding:6px;border:1px solid #475569;border-radius:6px';
    const naverHelp=create('p','네이버 웹 거리뷰에서 위치·날짜·방향을 맞춘 뒤 더보기 → 공유의 주소를 붙여넣으세요. 고정 시점은 id가 포함된 긴 거리뷰 주소로 저장하세요. 단축주소는 원본 링크로 유지됩니다.',naverForm);
    naverHelp.style.cssText='font-size:11px;color:#cbd5e1';
    const naverInput=create('input','',naverForm);naverInput.type='url';naverInput.placeholder='네이버 거리뷰 공유 URL';naverInput.autocomplete='off';naverInput.spellcheck=false;naverInput.setAttribute('aria-label','네이버 거리뷰 공유 URL');naverInput.style.cssText='width:100%;max-width:100%;padding:7px;color:#fff;background:#020617;border:1px solid #64748b;border-radius:5px';
    const naverState=create('p','',naverForm);naverState.setAttribute('role','status');naverState.style.cssText='font-size:11px;overflow-wrap:anywhere';
    let pendingTask=null,uiBusy=false;
    function refreshNaver(){
      const link=getNaverShare(key),local=key?localNaverShare(key):undefined,dirty=local!==undefined&&local!==(naverPublished.get(key)||null);
      const fixed=link&&naverWebShare(new URL(link));
      naverOpen.textContent=fixed?(dirty?'네이버 임시 웹 거리뷰 ↗':'네이버 저장 웹 거리뷰 ↗'):'네이버 웹 거리뷰 ↗';
      naverOriginal.hidden=!link||!!fixed;naverHint.hidden=!link||!!fixed;
      naverHint.textContent='이 저장 주소는 웹 시점으로 변환할 수 없습니다. 웹 거리뷰는 시설 좌표로 열며, 저장 원본 링크도 사용할 수 있습니다.';
      naverEdit.textContent=link?'네이버 시점 변경':'네이버 시점 저장';naverEdit.disabled=!key;
      naverRemove.disabled=!key||!link||uiBusy;
      naverSave.disabled=!key||uiBusy;naverRetry.disabled=!key||local===undefined||uiBusy;
      naverSync.disabled=uiBusy;naverMigrate.disabled=uiBusy;naverConnect.disabled=uiBusy;naverDisconnect.disabled=uiBusy||!naverWriteToken;
      naverAuthLabel.textContent=naverWriteToken?'GitHub 인증 입력됨 · 이 페이지에서만 유지':'GitHub 편집 미인증';
      naverOpen.title=fixed?'저장한 네이버 시점을 웹 거리뷰로 열기':'선택한 좌표 주변 네이버 웹 거리뷰 열기';
    }
    async function runNaver(task){
      if(uiBusy)return;
      pendingTask=task;
      if(!tokenOK(naverWriteToken)){authBox.hidden=false;naverState.textContent='GitHub에 반영하려면 아래 편집 인증을 한 번 입력하세요.';tokenInput.focus();refreshNaver();return;}
      uiBusy=true;refreshNaver();naverState.textContent='GitHub 저장 중…';
      try{
        const result=await commitNaver(task);pendingTask=null;
        if(active===a){naverInput.value='';naverState.textContent=(result.commit?'GitHub 저장 완료 · '+result.commit.slice(0,7):'GitHub에 동일한 내용이 저장되어 있음')+' · 공용 '+result.total+'개'+(result.skipped?' · 기존 공용 링크 충돌/삭제 '+result.skipped+'개 건너뜀':'');}
      }catch(e){if(active===a){naverState.textContent=(e?.message||'GitHub 저장 실패')+' · 미반영 변경은 로컬에 유지됩니다.';if(!naverWriteToken)authBox.hidden=false;}}
      finally{uiBusy=false;if(active===a)refreshNaver();}
    }
    const naverSave=button('GitHub에 시점 저장',()=>{
      const v=naverShareURL(naverInput.value);
      if(!key||!v){naverState.textContent='네이버 거리뷰 공유 주소를 확인하세요.';return;}
      if(uiBusy)return;
      saveNaverShare(key,v);void runNaver({kind:'one',key,value:v});
    },naverForm);
    button('현재 좌표 웹 거리뷰 ↗',()=>root.open(naverMapURL,'_blank','noopener,noreferrer'),naverForm);
    const naverRemove=button('시점 해제',()=>{if(!key||uiBusy)return;clearNaverShare(key);void runNaver({kind:'one',key,value:null});},naverForm);
    const naverRetry=button('미반영 시점 다시 저장',()=>{const v=localNaverShare(key);if(key&&v!==undefined)void runNaver({kind:'one',key,value:v});},naverForm);
    const naverMigrate=button('기존 로컬 링크 일괄 반영',()=>void runNaver({kind:'migrate'}),naverForm);
    const naverSync=button('공용 링크 새로고침',()=>void syncNaver(true),naverForm);
    const naverConnect=button('GitHub 편집 인증',()=>{authBox.hidden=!authBox.hidden;if(!authBox.hidden)tokenInput.focus();},naverForm);
    const naverDisconnect=button('인증 해제',()=>{if(uiBusy||naverWriteBusy)return;naverWriteToken='';tokenInput.value='';refreshNaver();},naverForm);
    const naverAuthLabel=create('p','',naverForm);naverAuthLabel.style.cssText='font-size:11px;color:#94a3b8';
    const authBox=create('div','',naverForm);authBox.hidden=true;authBox.style.cssText='margin:5px 0;padding:6px;border:1px solid #64748b;border-radius:5px';
    const authHelp=create('p','Fine-grained 토큰을 highway-gis 저장소 하나에만 발급하고 Contents: Read and write 권한을 지정하세요. 짧은 만료 기간을 권장합니다. 토큰은 이 페이지 메모리에만 유지되며 새로고침하면 다시 입력해야 합니다. 링크 조회에는 인증이 필요 없습니다.',authBox);authHelp.style.cssText='font-size:11px;color:#cbd5e1';
    button('GitHub 토큰 발급 ↗',()=>root.open('https://github.com/settings/personal-access-tokens/new','_blank','noopener,noreferrer'),authBox);
    const tokenInput=create('input','',authBox);tokenInput.type='password';tokenInput.autocomplete='off';tokenInput.spellcheck=false;tokenInput.placeholder='github_pat_…';tokenInput.setAttribute('aria-label','GitHub 편집용 토큰');tokenInput.style.cssText='width:100%;max-width:100%;padding:7px;color:#fff;background:#020617;border:1px solid #64748b;border-radius:5px';
    button('인증 입력 완료',()=>{if(uiBusy||naverWriteBusy)return;const token=tokenInput.value.trim();tokenInput.value='';if(!tokenOK(token)){naverState.textContent='Fine-grained 토큰(github_pat_…)을 입력하세요.';return;}naverWriteToken=token;authBox.hidden=true;refreshNaver();if(pendingTask)void runNaver(pendingTask);else naverState.textContent='인증 정보 입력 완료 · 저장할 때 권한을 확인합니다.';},authBox);
    const naverPublicNote=create('p','저장 시 시설 식별자와 링크가 공개 GitHub에 바로 커밋됩니다. 삭제 후에도 기록에 남을 수 있습니다. 일괄 반영은 기존 공용 링크를 덮어쓰지 않습니다.',naverForm);naverPublicNote.style.cssText='font-size:11px;color:#fbbf24';
    button('닫기',()=>{naverForm.hidden=true;naverInput.value='';tokenInput.value='';},naverForm);
    async function syncNaver(force=false){naverSync.disabled=true;try{await loadNaverPublished(force);if(active===a){refreshNaver();naverState.textContent='GitHub 공용 링크 '+naverPublished.size+'개 확인';}}catch(e){if(active===a)naverState.textContent=e.message||'공용 링크 조회 실패';}finally{if(active===a)refreshNaver();}}
    refreshNaver();
    void syncNaver();
    const save=button('현재 시야 저장',()=>{if(!key||!a.available)return;const cur=a.adapter?.getView();if(!cur){status.textContent='시야를 다시 확인하세요.';return;}const persisted=saveAngle(key,cur.view);visited.set(key,cur.panoId);status.textContent=persisted?'사용자 각도 저장 완료 (이 브라우저)':'임시 각도 저장 완료 (브라우저 저장 실패)';update();},actions);
    const restore=button('저장 시야 복원',()=>select(true),actions);
    const latest=button('최신 영상 조회',()=>select(false),actions);
    const reset=button('저장 각도 초기화',()=>{if(key&&root.confirm('이 시설의 저장 각도만 삭제할까요?')){eraseAngle(key);status.textContent='저장 각도 초기화 완료';update();}},actions);
    const hide=button('닫기',()=>{stopViewer();panel.hidden=true;keyRow.hidden=true;input.value='';update();},actions);
    button('카카오 공식 로드뷰 ↗',()=>{root.open('https://map.kakao.com/link/roadview/'+target.lat+','+target.lng,'_blank','noopener,noreferrer');},actions);
    if(typeof ResizeObserver==='function'){a.observer=new ResizeObserver(()=>{try{a.adapter?.resize();}catch{}});a.observer.observe(viewer);}
    update();
  }
  function install(){
    const show=root.showDetailDrawer,hide=root.closeDetailDrawer;
    if(typeof show!=='function'||typeof hide!=='function'||root.HighwayStreetviewLive)return;
    root.showDetailDrawer=function(type,item){close();const result=show.apply(this,arguments);try{attach(type,item);}catch{}return result;};
    root.closeDetailDrawer=function(){close();return hide.apply(this,arguments);};
    root.addEventListener('highway:datachange',close);root.addEventListener('pagehide',close);
    root.HighwayStreetviewLive=Object.freeze({version:'v046-web',close});
  }
  if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',install,{once:true});else install();
})(globalThis);

// FIELD-RECORDS-DRIVE-V01: private storage connection and reversible round-trip test.
// Loads GIS OAuth only when the user opens this panel; no token persistence.
(function(root){
  'use strict';
  if(typeof document==='undefined')return;
  const CLIENT='580980978883-famlfm07johm3pui3tfe3u88ohfjpe0p.apps.googleusercontent.com';
  const SCOPE='https://www.googleapis.com/auth/drive.file';
  const API='https://www.googleapis.com/drive/v3/';
  const UPLOAD='https://www.googleapis.com/upload/drive/v3/files';
  const FOLDER='GIS_현장기록', TAG='highway-gis-field-records-v1';
  const PROP={gisApp:TAG};
  let token='',expires=0,folderId='',client=null,loading=null,active=false;
  let status=()=>{},update=()=>{};
  function connected(){return !!token && Date.now()<expires-15000;}
  function disconnect(){token='';expires=0;folderId='';clearFieldSession();update();}
  async function call(url,options={}){
    if(!connected()){disconnect();throw new Error('Google Drive를 다시 연결하세요.');}
    const response=await fetch(url,{...options,headers:{...options.headers,Authorization:'Bearer '+token},cache:'no-store',credentials:'omit'});
    if(response.status===401){disconnect();throw new Error('인증이 만료됐습니다. 다시 연결하세요.');}
    if(!response.ok){
      const error=await response.json().catch(()=>({}));
      throw new Error('Drive '+response.status+' · '+(error.error?.message||response.statusText));
    }
    return response;
  }
  function json(url,options={}){return call(url,options).then(r=>r.json());}
  const body=object=>({method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(object)});
  const query=params=>new URLSearchParams(params).toString();
  const quote=s=>String(s).replace(/\\/g,'\\\\').replace(/'/g,"\\'");
  async function list(q,fields='id,name,appProperties'){
    let pageToken='',files=[];
    do{
      const page=await json(API+'files?'+query({q:'trashed = false and ('+q+')',spaces:'drive',pageSize:'100',fields:'nextPageToken,files('+fields+')',...(pageToken?{pageToken}:{})}));
      files.push(...(page.files||[]));pageToken=page.nextPageToken||'';
    }while(pageToken);
    return files;
  }
  const marker=(k,v)=>"appProperties has { key='"+quote(k)+"' and value='"+quote(v)+"' }";
  async function ensureFolder(){
    if(folderId)return folderId;
    const q="mimeType = 'application/vnd.google-apps.folder' and "+marker('gisApp',TAG)+' and '+marker('purpose','root');
    const folders=await list(q);
    if(folders.length>1)throw new Error('전용 폴더가 여러 개 있습니다. 중복 폴더 확인이 필요합니다.');
    const file=folders[0]||await json(API+'files?fields=id,name',body({name:FOLDER,mimeType:'application/vnd.google-apps.folder',appProperties:{...PROP,purpose:'root'}}));
    if(!file.id)throw new Error('폴더 ID가 없습니다.');
    folderId=file.id;return folderId;
  }
  async function put(parent,name,blob,properties){
    const boundary='gis_'+crypto.randomUUID();
    const meta={name,parents:[parent],mimeType:blob.type,appProperties:{...PROP,...properties}};
    const payload=new Blob(['--'+boundary+'\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n',JSON.stringify(meta),'\r\n--'+boundary+'\r\nContent-Type: '+blob.type+'\r\n\r\n',blob,'\r\n--'+boundary+'--\r\n']);
    return json(UPLOAD+'?uploadType=multipart&fields=id,name,size',{method:'POST',headers:{'Content-Type':'multipart/related; boundary='+boundary},body:payload});
  }
  async function trash(id){return json(API+'files/'+encodeURIComponent(id)+'?fields=id,trashed',{method:'PATCH',headers:{'Content-Type':'application/json'},body:'{"trashed":true}'});}
  async function test(){
    const parent=await ensureFolder();
    status('전용 폴더 확인 완료 · 테스트 파일 생성 중');
    const nonce=crypto.randomUUID();
    const data=new Blob(['HIGHWAY GIS CONNECTION TEST '+nonce],{type:'text/plain'});
    let file;
    try{
      file=await put(parent,'GIS-connection-test-'+nonce+'.txt',data,{purpose:'connection-test',testId:nonce});
      const found=await list("'"+quote(parent)+"' in parents and "+marker('testId',nonce));
      if(!found.some(f=>f.id===file.id))throw new Error('업로드 파일 목록 확인 실패');
      const actual=await call(API+'files/'+encodeURIComponent(file.id)+'?alt=media').then(r=>r.text());
      if(actual!==await data.text())throw new Error('다운로드 내용 불일치');
      const removed=await trash(file.id);
      if(!removed.trashed)throw new Error('테스트 파일 휴지통 이동 실패');
      file=null;
      status('연결 성공 · 전용 폴더 생성/조회 · 업로드/읽기 검증 · 테스트 파일 휴지통 이동 완료');
    }finally{
      if(file?.id){try{await trash(file.id);}catch{status('테스트 파일 정리 실패. 전용 폴더의 GIS-connection-test 파일을 확인하세요.');}}
    }
  }
  function sdk(){
    if(root.google?.accounts?.oauth2)return Promise.resolve();
    if(!loading)loading=new Promise((resolve,reject)=>{
      const script=document.createElement('script');
      script.src='https://accounts.google.com/gsi/client';script.async=true;
      let timer=setTimeout(()=>fail(),20000);
      function fail(){clearTimeout(timer);script.remove();loading=null;reject(new Error('Google 로그인 SDK를 불러올 수 없습니다. 네트워크 또는 브라우저 차단을 확인하세요.'));}
      script.onload=()=>{clearTimeout(timer);if(root.google?.accounts?.oauth2)resolve();else fail();};script.onerror=fail;
      document.head.append(script);
    });
    return loading;
  }
  async function runTest(){
    if(active)return;
    active=true;update();
    try{await test();}catch(e){status(e.message||'연결 테스트 실패');}
    finally{active=false;update();}
  }
  function prepareClient(){
    if(client)return;
    client=root.google.accounts.oauth2.initTokenClient({
      client_id:CLIENT,scope:SCOPE,include_granted_scopes:false,
      callback:async response=>{
        active=false;
        if(response.error){disconnect();status('Google 승인 실패: '+response.error);return;}
        if(!root.google.accounts.oauth2.hasGrantedAllScopes(response,SCOPE)){disconnect();status('Drive 파일 권한을 허용해야 합니다.');return;}
        clearFieldSession();token=response.access_token;expires=Date.now()+Number(response.expires_in||3600)*1000;folderId='';
        status('승인 완료 · 전용 폴더 확인 중');update();
        try{await ensureFolder();status('Google Drive 연결 완료 · 현장기록 관리에서 보관함을 여세요.');}catch(e){status(e.message);}finally{update();}
      },
      error_callback:error=>{active=false;update();status('로그인 창: '+(error.type||'실패')+' · 다시 연결할 수 있습니다.');}
    });
  }
  // Private field archive. Only month + object purpose are searchable Drive metadata.
  // Photos and record payloads are authenticated AES-GCM envelopes. No stored passphrase/token.
  let vaultKey=null,vaultConfig=null,fieldBusy=false,epoch=0,fieldUI=null,layerCheck=null,accessCheck=null,fieldLayer=null,fieldMap=null,cancelPick=null;
  let records=[],draftGroups=[],indexCache=new Map(),photoURLs=[],near=null,limit=60,selectionToken=0;
  const encoder=new TextEncoder(),decoder=new TextDecoder(),AAD=encoder.encode('HIGHWAY-GIS-FIELD-1');
  const TYPES={inspection:'점검',fault:'장애·복구',other:'현장사진',entry:'진입로',parking:'정차 위치'};
  const STATES=['미확인','양호','확인 필요','조치 완료'];
  const today=()=>{const n=new Date();return new Date(n.getTime()-n.getTimezoneOffset()*60000).toISOString().slice(0,10);};
  const validDate=s=>{if(!/^\d{4}-\d{2}-\d{2}$/.test(s||''))return false;const d=new Date(s+'T00:00:00Z');return Number.isFinite(+d)&&d.toISOString().slice(0,10)===s;};
  const validPos=p=>p&&Number.isFinite(p.lat)&&Number.isFinite(p.lng)&&Math.abs(p.lat)<=90&&Math.abs(p.lng)<=180;
  const hex=b=>Array.from(new Uint8Array(b),x=>x.toString(16).padStart(2,'0')).join('');
  const b64=b=>btoa(String.fromCharCode(...new Uint8Array(b)));
  const unb64=s=>Uint8Array.from(atob(s),c=>c.charCodeAt(0));
  const gid=()=>crypto.randomUUID();
  const permanent=r=>r.kind==='entry'||r.kind==='parking';
  const monthOf=r=>permanent(r)?'ever':r.date.slice(0,7);
  const bytesOf=x=>x instanceof Blob?x.arrayBuffer():x;
  async function derive(pass,salt){
    const material=await crypto.subtle.importKey('raw',encoder.encode(pass),'PBKDF2',false,['deriveKey']);
    return crypto.subtle.deriveKey({name:'PBKDF2',hash:'SHA-256',salt,iterations:600000},material,{name:'AES-GCM',length:256},false,['encrypt','decrypt']);
  }
  async function seal(key,data){
    const iv=crypto.getRandomValues(new Uint8Array(12));
    const encrypted=await crypto.subtle.encrypt({name:'AES-GCM',iv,additionalData:AAD},key,await bytesOf(data));
    return new Blob([new Uint8Array([72,71,70,1]),iv,encrypted],{type:'application/octet-stream'});
  }
  async function unseal(key,data){
    const raw=new Uint8Array(await bytesOf(data));
    if(raw.length<32||raw[0]!==72||raw[1]!==71||raw[2]!==70||raw[3]!==1)throw Error('지원하지 않는 암호화 파일');
    return crypto.subtle.decrypt({name:'AES-GCM',iv:raw.slice(4,16),additionalData:AAD},key,raw.slice(16));
  }
  const media=id=>call(API+'files/'+encodeURIComponent(id)+'?alt=media').then(r=>r.arrayBuffer());
  const parentQuery=(parent,purpose)=>"'"+quote(parent)+"' in parents and "+marker('gisApp',TAG)+' and '+marker('purpose',purpose);
  async function readVault(){
    const parent=await ensureFolder(),found=await list(parentQuery(parent,'vault'));
    if(found.length>1)throw Error('보관함 설정이 중복되었습니다. 기존 파일을 보존하고 확인하세요.');
    if(!found.length)return null;
    const cfg=JSON.parse(decoder.decode(await media(found[0].id)));
    if(cfg.version!==1||cfg.iterations!==600000||unb64(cfg.salt).length!==16)throw Error('보관함 설정을 읽을 수 없습니다.');
    return cfg;
  }
  async function unlockVault(pass,again){
    if(!pass)throw Error('보관함 암호를 입력하세요.');
    let cfg=await readVault(),key;
    if(!cfg){
      if(pass.length<8)throw Error('새 암호는 8자 이상으로 설정하세요.');
      if(pass!==again)throw Error('암호 확인이 일치하지 않습니다.');
      const salt=crypto.getRandomValues(new Uint8Array(16));
      key=await derive(pass,salt);
      const check=await seal(key,encoder.encode('HIGHWAY-GIS-VAULT-1'));
      cfg={version:1,iterations:600000,salt:b64(salt),check:b64(await check.arrayBuffer())};
      // Recheck before creating a new vault. Never overwrite a pre-existing key.
      if(await readVault())throw Error('다른 기기에서 보관함이 만들어졌습니다. 다시 열어 주세요.');
      await put(await ensureFolder(),'field-vault-v1.json',new Blob([JSON.stringify(cfg)],{type:'application/json'}),{purpose:'vault'});
    }else{
      key=await derive(pass,unb64(cfg.salt));
      let plain;
      try{plain=decoder.decode(await unseal(key,unb64(cfg.check)));}
      catch{throw Error('보관함 암호가 틀리거나 설정 파일이 손상되었습니다.');}
      if(plain!=='HIGHWAY-GIS-VAULT-1')throw Error('보관함 검증 실패');
    }
    vaultConfig=cfg;vaultKey=key;
  }
  function distance(a,b){
    const rad=Math.PI/180,dp=(b.lat-a.lat)*rad,dl=(b.lng-a.lng)*rad;
    const x=Math.sin(dp/2)**2+Math.cos(a.lat*rad)*Math.cos(b.lat*rad)*Math.sin(dl/2)**2;
    return 6371000*2*Math.asin(Math.sqrt(Math.max(0,Math.min(1,x))));
  }
  // JPEG APP1 EXIF: bounds-checked TIFF parsing, original capture date and DMS GPS.
  function parseExif(buffer){
    try{
      const a=new Uint8Array(buffer),v=new DataView(a.buffer,a.byteOffset,a.byteLength);
      if(a.length<4||v.getUint16(0)!==0xffd8)return {};
      for(let p=2;p+4<=a.length;){
        if(a[p++]!==0xff)break;
        while(a[p]===0xff)p++;
        const m=a[p++];if(m===0xda||m===0xd9)break;if(m===1||(m>=0xd0&&m<=0xd7))continue;
        if(p+2>a.length)break;
        const n=v.getUint16(p);if(n<2||p+n>a.length)break;
        const start=p+2,end=p+n;p=end;
        if(m!==0xe1||end-start<14||String.fromCharCode(...a.slice(start,start+6))!=='Exif\0\0')continue;
        const t=start+6,le=v.getUint16(t)===0x4949;
        if(!le&&v.getUint16(t)!==0x4d4d)continue;
        const ok=(x,n)=>Number.isInteger(x)&&x>=t&&n>=0&&x+n<=end;
        const u16=x=>{if(!ok(x,2))throw Error();return v.getUint16(x,le);};
        const u32=x=>{if(!ok(x,4))throw Error();return v.getUint32(x,le);};
        if(u16(t+2)!==42)continue;
        function ifd(off){
          if(!off)return new Map();let q=t+off,count=u16(q);if(count>512||!ok(q+2,count*12))throw Error();
          const out=new Map();for(let i=0;i<count;i++){const z=q+2+i*12,tag=u16(z),type=u16(z+2),num=u32(z+4),size=({1:1,2:1,3:2,4:4,5:8,7:1,9:4,10:8})[type];if(!size||num>4096)continue;const len=size*num,at=len<=4?z+8:t+u32(z+8);if(ok(at,len))out.set(tag,{type,num,at,len});}return out;
        }
        const base=ifd(u32(t+4)),ptr=e=>e?.type===4&&e.num===1?u32(e.at):0;
        const ascii=e=>e?.type===2?decoder.decode(a.slice(e.at,e.at+e.len)).split('\0')[0].trim():'';
        let ex=new Map(),gps=new Map();try{ex=ifd(ptr(base.get(34665)));}catch{}try{gps=ifd(ptr(base.get(34853)));}catch{}
        const raw=ascii(ex.get(36867))||ascii(ex.get(36868))||ascii(base.get(306));
        const match=raw.match(/^(\d{4}):(\d\d):(\d\d) (\d\d:\d\d:\d\d)/);
        const result={};if(match&&validDate(match.slice(1,4).join('-'))){result.date=match.slice(1,4).join('-');result.time=match[4];result.dateSource='EXIF';}
        const dms=e=>{if(e?.type!==5||e.num!==3)return NaN;let r=[];for(let i=0;i<3;i++){let d=u32(e.at+i*8+4);if(!d)return NaN;r.push(u32(e.at+i*8)/d);}return r[1]>=60||r[2]>=60?NaN:r[0]+r[1]/60+r[2]/3600;};
        const ns=ascii(gps.get(1)),ew=ascii(gps.get(3));
        const pos={lat:dms(gps.get(2))*(ns==='S'?-1:1),lng:dms(gps.get(4))*(ew==='W'?-1:1)};
        if(/^[NS]$/.test(ns)&&/^[EW]$/.test(ew)&&validPos(pos))Object.assign(result,pos,{gpsSource:'EXIF'});
        return result;
      }
    }catch{}
    return {};
  }
  function nearest(p){
    if(!validPos(p))return null;
    let best=null;for(const m of root.HighwayApp?.navigationData?.manholes||[]){const a={lat:Number(m.lat),lng:Number(m.lng)};
      if(m.lat==null||m.lng==null||!validPos(a)||(!a.lat&&!a.lng))continue;
      const meters=distance(p,a);if(meters<=100&&(!best||meters<best.meters))best={name:String(m.name||m.id||'맨홀'),id:String(m.id||m.name||''),branch:String(m.branch_name||m.branch_code||''),meters:Math.round(meters)};
    }return best;
  }
  function groupPhotos(items){
    const out=[];
    for(const item of items){
      const p=item.meta,date=p.date;
      // No GPS = separate draft; never infer a facility/position from filename or timestamp.
      let g=validPos(p)?out.find(x=>x.date===date&&validPos(x)&&distance(p,x)<=30):null;
      if(!g){g={id:gid(),kind:'other',date,dateSource:p.dateSource,lat:validPos(p)?p.lat:null,lng:validPos(p)?p.lng:null,gpsSource:p.gpsSource||'미지정',status:'미확인',comment:'',region:'',facility:null,photos:[]};out.push(g);}
      g.photos.push(item);
    }return out;
  }
  async function scanPhoto(file){
    if(file.size>60*1024*1024)throw Error('60MB를 넘는 이미지');
    const meta=parseExif(await file.slice(0,1024*1024).arrayBuffer());
    if(!meta.date){const d=new Date(file.lastModified||Date.now());meta.date=Number.isFinite(+d)?new Date(+d-d.getTimezoneOffset()*60000).toISOString().slice(0,10):today();meta.dateSource='파일 수정일(추정)';}
    const hash=hex(await crypto.subtle.digest('SHA-256',await file.arrayBuffer()));
    return {file,meta,hash};
  }
  async function compressPhoto(file){
    let image,url;
    try{
      try{image=await createImageBitmap(file,{imageOrientation:'from-image'});}catch{
        url=URL.createObjectURL(file);image=await new Promise((res,rej)=>{const i=new Image();i.onload=()=>res(i);i.onerror=()=>rej(Error('지원하지 않는 이미지 형식: '+file.name));i.src=url;});
      }
      const w=image.width||image.naturalWidth,h=image.height||image.naturalHeight;
      if(!w||!h)throw Error('이미지 크기 오류');
      const c=document.createElement('canvas'),ctx=c.getContext('2d',{alpha:false});let scale=Math.min(1,1920/Math.max(w,h));
      const encode=q=>new Promise((res,rej)=>c.toBlob(b=>b?res(b):rej(Error('JPEG 변환 실패')),'image/jpeg',q));
      for(let attempt=0;attempt<12;attempt++){
        c.width=Math.max(1,Math.round(w*scale));c.height=Math.max(1,Math.round(h*scale));ctx.fillStyle='#fff';ctx.fillRect(0,0,c.width,c.height);ctx.drawImage(image,0,0,c.width,c.height);
        let low=.25,high=.88,best=null;
        for(let i=0;i<7;i++){const mid=(low+high)/2,b=await encode(mid);if(b.size<=102400){best=b;low=mid;}else high=mid;}
        if(best)return best;scale*=.76;
      }
      throw Error('100KB 이하 변환 실패: '+file.name);
    }finally{image?.close?.();if(url)URL.revokeObjectURL(url);}
  }
  async function parallel(items,workers,fn){
    const out=new Array(items.length);let i=0;await Promise.all(Array.from({length:Math.min(workers,items.length)},async()=>{for(;;){let j=i++;if(j>=items.length)return;out[j]=await fn(items[j],j);}}));return out;
  }
  function validateRecord(r){return r&&typeof r.id==='string'&&TYPES[r.kind]&&validDate(r.date)&&validPos(r)&&Array.isArray(r.photos)&&r.photos.every(p=>typeof p.id==='string'&&typeof p.hash==='string');}
  async function readIndexes(month){
    const parent=await ensureFolder(),key=vaultKey,generation=epoch;
    if(!key)throw Error('먼저 보관함을 열어 주세요.');
    const q=parentQuery(parent,'record-index')+(month==='all'?'':' and '+marker('month',month));
    const files=await list(q);
    const result=await parallel(files,4,async f=>{
      if(epoch!==generation)throw Error('연결이 변경되었습니다.');
      let shard=indexCache.get(f.id);if(!shard){const value=JSON.parse(decoder.decode(await unseal(key,await media(f.id))));if(value.version!==1||!Array.isArray(value.records)||!value.records.every(validateRecord))throw Error('기록 목록 파일 형식 오류');shard=value.records;indexCache.set(f.id,shard);}return shard;
    });
    return result.flat();
  }
  async function reloadRecords(){
    const range=fieldUI.range.checked?'all':fieldUI.month.value;
    if(range!=='all'&&!/^\d{4}-\d{2}$/.test(range))throw Error('조회할 월을 선택하세요.');
    const results=await readIndexes(range);
    if(range!=='all')results.push(...await readIndexes('ever'));
    const latest=new Map();for(const r of results){if(!latest.has(r.id)||(r.updatedAt||0)>(latest.get(r.id).updatedAt||0))latest.set(r.id,r);}
    records=[...latest.values()].sort((a,b)=>b.date.localeCompare(a.date));
    limit=60;renderList();renderFieldLayer();say(records.length+'건 조회 완료 · 사진은 열 때만 불러옵니다.');
  }
  function say(s){if(fieldUI)fieldUI.message.textContent=s;}
  function protectUI(){update();if(fieldUI){for(const b of fieldUI.box.querySelectorAll('[data-field-action],input,select,textarea'))b.disabled=fieldBusy;fieldUI.close.disabled=false;}}
  async function task(fn){if(fieldBusy)return;fieldBusy=true;protectUI();try{await fn();}catch(e){say(e.message||'작업 실패');}finally{fieldBusy=false;protectUI();}}
  function cleanupURLs(){for(const u of photoURLs)URL.revokeObjectURL(u);photoURLs=[];selectionToken++;}
  function clearFieldSession(){
    cancelPick?.();epoch++;vaultKey=null;vaultConfig=null;records=[];draftGroups=[];indexCache.clear();near=null;cleanupURLs();fieldLayer?.clearLayers();if(layerCheck)layerCheck.checked=false;if(accessCheck)accessCheck.checked=false;if(fieldUI){fieldUI.photosOn.checked=false;fieldUI.accessOn.checked=false;}
    if(fieldUI){fieldUI.box.hidden=true;fieldUI.detail.replaceChildren();fieldUI.list.replaceChildren();fieldUI.drafts.replaceChildren();fieldUI.pass.value='';fieldUI.again.value='';}
  }
  function fieldElement(tag,text,parent){const el=document.createElement(tag);if(text!=null)el.textContent=text;parent?.append(el);return el;}
  function fbutton(parent,label,fn,primary=false){
    const b=fieldElement('button',label,parent);b.type='button';b.className='fr-button'+(primary?' fr-primary':'');b.dataset.fieldAction='';b.onclick=fn;return b;
  }
  function fselect(parent,choices,selected,label){
    const s=fieldElement('select',null,parent);s.setAttribute('aria-label',label);for(const [v,t] of choices){const o=fieldElement('option',t,s);o.value=v;}s.value=selected;return s;
  }
  function finput(parent,type,label,value=''){const i=fieldElement('input',null,parent);i.type=type;i.value=value;i.setAttribute('aria-label',label);return i;}
  function label(parent,text,control){const l=fieldElement('label',text,parent);if(control)l.append(control);return l;}
  function filtered(){
    if(!fieldUI)return [];
    const t=fieldUI.search.value.trim().toLowerCase(),kind=fieldUI.kind.value,bounds=fieldUI.viewport.checked?root.HighwayApp?.map?.getBounds():null;
    return records.filter(r=>(!kind||r.kind===kind)&&(!near||distance(near,r)<=near.radius)&&(!bounds||bounds.contains([r.lat,r.lng]))&&(!t||[TYPES[r.kind],r.comment,r.status,r.region,r.facility?.name,r.date,...r.photos.map(p=>p.name)].some(x=>String(x||'').toLowerCase().includes(t))));
  }
  function renderList(){
    if(!fieldUI||!vaultKey)return;
    const rows=filtered();fieldUI.count.textContent=(near?'선택 위치 '+near.radius+'m 이내 · ':'')+rows.length+'건';fieldUI.list.replaceChildren();
    for(const r of rows.slice(0,limit)){
      const row=fieldElement('div',null,fieldUI.list);row.className='fr-record';
      const b=fbutton(row,(r.facility?.name?r.facility.name+' · ':'')+TYPES[r.kind]+' · '+r.date,()=>showRecord(r),true);b.style.width='100%';b.style.textAlign='left';
      fieldElement('small',[r.region,r.status,r.photos.length+'장',r.comment].filter(Boolean).join(' · '),row);
      fbutton(row,'지도 위치',()=>{root.HighwayApp?.map?.setView([r.lat,r.lng],Math.max(root.HighwayApp.map.getZoom(),16));fieldUI.box.hidden=true;});
    }
    if(!rows.length)fieldElement('p','조건에 맞는 기록이 없습니다.',fieldUI.list);
    if(rows.length>limit)fbutton(fieldUI.list,'더 보기',()=>{limit+=60;renderList();});
  }
  function renderFieldLayer(){
    const map=root.HighwayApp?.map,L=root.L;
    if(!map||!L)return;
    if(fieldMap!==map){fieldLayer?.remove();fieldLayer=L.layerGroup().addTo(map);fieldMap=map;map.on('moveend zoomend',()=>{renderFieldLayer();if(fieldUI?.viewport.checked)renderList();});}
    fieldLayer.clearLayers();if((!layerCheck?.checked&&!accessCheck?.checked)||!vaultKey)return;
    const bounds=map.getBounds().pad(.05),bins=new Map();
    for(const r of filtered()){
      if(permanent(r)?!accessCheck?.checked:!layerCheck?.checked)continue;
      if(!bounds.contains([r.lat,r.lng]))continue;
      const p=map.latLngToContainerPoint([r.lat,r.lng]),key=Math.floor(p.x/48)+':'+Math.floor(p.y/48);
      if(!bins.has(key))bins.set(key,[]);bins.get(key).push(r);
    }
    for(const group of bins.values()){
      const r=group[0],n=group.length,color=n>1?'#0369a1':r.kind==='parking'?'#15803d':r.kind==='entry'?'#7c3aed':'#0e7490';
      const symbol=n>1?String(n):r.kind==='parking'?'P':r.kind==='entry'?'진':'📷';
      const icon=L.divIcon({className:'fr-map-marker',html:'<span style="display:grid;place-items:center;width:29px;height:29px;border:2px solid white;border-radius:50%;background:'+color+';color:white;font-weight:bold;box-shadow:0 2px 5px #0007">'+symbol+'</span>',iconSize:[29,29],iconAnchor:[14,14]});
      L.marker([r.lat,r.lng],{icon,keyboard:true,title:n+'개 현장기록',zIndexOffset:400}).addTo(fieldLayer).on('click',()=>{if(n===1){fieldUI.box.hidden=false;showRecord(r);}else if(map.getZoom()<17){map.setView([r.lat,r.lng],map.getZoom()+2);}else{near={lat:r.lat,lng:r.lng,radius:Math.max(30,...group.map(x=>distance(r,x)))};fieldUI.box.hidden=false;renderList();}});
    }
  }
  async function showRecord(r){
    if(!vaultKey)return;
    cleanupURLs();fieldUI.detail.replaceChildren();const generation=selectionToken,key=vaultKey;
    fieldElement('strong',TYPES[r.kind]+' · '+r.date,fieldUI.detail);
    fieldElement('p',[r.facility?.name,r.region,r.status,r.comment,r.gpsSource,r.lat.toFixed(6)+', '+r.lng.toFixed(6)].filter(Boolean).join(' · '),fieldUI.detail);
    fbutton(fieldUI.detail,'지도에서 보기',()=>{const m=root.HighwayApp?.map;m?.setView([r.lat,r.lng],16);fieldUI.box.hidden=true;});
    const edit=fieldElement('details',null,fieldUI.detail);fieldElement('summary','상태·메모 수정',edit);
    const editState=fselect(edit,STATES.map(s=>[s,s]),r.status,'저장된 상태');
    const editRegion=finput(edit,'text','저장된 지역',r.region||'');
    const editComment=fieldElement('textarea',null,edit);editComment.setAttribute('aria-label','저장된 현장 메모');editComment.value=r.comment||'';
    fbutton(edit,'변경 저장',()=>void task(async()=>{const revised={...r,status:editState.value,region:editRegion.value,comment:editComment.value,updatedAt:Date.now()};await put(await ensureFolder(),gid()+'.hgi',await seal(vaultKey,encoder.encode(JSON.stringify({version:1,records:[revised]}))),{purpose:'record-index',month:monthOf(r),batch:gid()});await reloadRecords();await showRecord(revised);say('상태·메모 수정 완료');}),true);
    if(r.photos.length){
      const photoList=fieldElement('div',null,fieldUI.detail);
      for(const [i,p] of r.photos.entries()){
        const row=fieldElement('div',null,photoList);row.className='fr-photo';
        const b=fbutton(row,(i+1)+'. '+(p.name||'사진')+' ('+Math.round(p.size/1024)+'KB) 보기',async()=>{
          b.disabled=true;try{const buf=await unseal(key,await media(p.id));if(selectionToken!==generation||vaultKey!==key)return;const url=URL.createObjectURL(new Blob([buf],{type:'image/jpeg'}));photoURLs.push(url);const img=fieldElement('img',null,row);img.alt=p.name||'현장사진';img.src=url;b.remove();}catch(e){if(selectionToken===generation){say(e.message||'사진 조회 실패');b.disabled=false;}}
        });
      }
    }
    fieldUI.detail.scrollIntoView({block:'nearest'});
  }
  function pickPosition(g){
    const map=root.HighwayApp?.map;if(!map){say('지도가 아직 준비되지 않았습니다.');return;}
    cancelPick?.();const box=fieldUI.box;box.hidden=true;
    const bar=fieldElement('div','지도를 움직이고 기록할 위치를 클릭하세요. ',document.body);bar.className='fr-pick';
    const cancel=fbutton(bar,'취소',()=>finish(null));
    let done=false;
    function finish(p){if(done)return;done=true;cancelPick=null;map.off('click',click);bar.remove();box.hidden=false;if(p){g.lat=p.lat;g.lng=p.lng;g.gpsSource='직접 지정';g.facility=null;renderDrafts();} }
    function click(e){finish(e.latlng);}
    map.on('click',click);cancelPick=()=>finish(null);void cancel;
  }
  function renderDrafts(){
    const parent=fieldUI.drafts;parent.replaceChildren();
    if(!draftGroups.length){fieldElement('small','사진이나 위치 기록을 선택하면 여기에 표시됩니다.',parent);return;}
    fieldElement('strong','저장 전 확인 '+draftGroups.length+'건',parent);
    for(const g of draftGroups){
      const row=fieldElement('article',null,parent);row.className='fr-record';
      fieldElement('strong',(g.photos.length?g.photos.length+'장 · ':'')+g.date+' · '+(validPos(g)?g.gpsSource:'GPS 없음'),row);
      const date=finput(row,'date','촬영일',g.date);date.onchange=()=>{g.date=date.value;g.dateSource='직접 지정';};
      if(g.dateSource!=='EXIF')fieldElement('small','날짜: '+g.dateSource+' · 실제 날짜 확인',row);
      const kind=fselect(row,Object.entries(TYPES),g.kind,'기록 유형');kind.onchange=()=>{g.kind=kind.value;};
      const state=fselect(row,STATES.map(s=>[s,s]),g.status,'현장 상태');state.onchange=()=>g.status=state.value;
      const region=finput(row,'text','지역·노선',g.region);region.placeholder='지사 / 노선 / 이정 (선택)';region.oninput=()=>g.region=region.value;
      const note=fieldElement('textarea',null,row);note.placeholder='현장 상태·작업 메모';note.setAttribute('aria-label','현장 메모');note.value=g.comment;note.oninput=()=>g.comment=note.value;
      const coords=fieldElement('small',validPos(g)?g.lat.toFixed(6)+', '+g.lng.toFixed(6):'위치를 지정해야 저장할 수 있습니다.',row);
      fbutton(row,validPos(g)?'지도에서 위치 수정':'지도에서 위치 지정',()=>pickPosition(g));
      const m=nearest(g);if(m){const check=finput(null,'checkbox','인근 맨홀 연결');check.checked=g.facility?.id===m.id;check.onchange=()=>{g.facility=check.checked?m:null;if(check.checked&&!g.region){g.region=m.branch;region.value=g.region;}};label(row,'인근 맨홀 후보: '+m.name+' ('+m.meters+'m) · 확인 후 연결 ',check);}
      if(g.photos.length){const details=fieldElement('details',null,row);fieldElement('summary','파일명 '+g.photos.length+'장',details);for(const p of g.photos)fieldElement('small',p.file.name,details);}
      fbutton(row,'이 묶음 제외',()=>{draftGroups=draftGroups.filter(x=>x!==g);renderDrafts();});
      void coords;
    }
    if(fieldBusy)protectUI();
  }
  async function importFiles(files){
    const imageFiles=[...files].filter(f=>/^image\//.test(f.type)||/\.(jpe?g|png|webp|heic|heif|bmp)$/i.test(f.name));
    if(!imageFiles.length)throw Error('사진 파일을 선택하세요.');
    if(imageFiles.length>300)throw Error('한 번에 300장 이하로 선택하세요.');
    const scanned=[],seen=new Set(draftGroups.flatMap(g=>g.photos.map(p=>p.hash)));
    for(const [i,f] of imageFiles.entries()){
      say('GPS·촬영일 읽는 중 '+(i+1)+'/'+imageFiles.length);
      const p=await scanPhoto(f);if(!seen.has(p.hash)){seen.add(p.hash);scanned.push(p);}
    }
    draftGroups.push(...groupPhotos(scanned));renderDrafts();say(scanned.length+'장 분류 완료 · 같은 날짜 30m 근처끼리 묶음 · 저장 전 확인하세요.');
  }
  async function saveDrafts(){
    if(!vaultKey||!draftGroups.length)throw Error('저장할 기록이 없습니다.');
    if(draftGroups.some(g=>!validPos(g)||!validDate(g.date)))throw Error('모든 기록의 위치와 날짜를 확인하거나 제외하세요.');
    const parent=await ensureFolder(),key=vaultKey,byMonth=new Map();
    for(const g of draftGroups){const month=monthOf(g);if(!byMonth.has(month))byMonth.set(month,[]);byMonth.get(month).push(g);}
    let saved=0,skipped=0;
    for(const [month,groups] of byMonth){
      // Append-only monthly shards: no shared index overwrite between PC and mobile.
      const previous=await readIndexes(month),hashes=new Set(previous.flatMap(r=>r.photos.map(p=>p.hash)));
      const batch=gid(),made=[],items=[];let writingIndex=false;
      try{
        for(const g of groups){
          const photos=[];
          for(const p of g.photos){
            if(hashes.has(p.hash)){skipped++;continue;}
            say('사진 압축·암호화 저장 중 · '+(saved+photos.length+1)+'장/기록');
            const jpeg=await compressPhoto(p.file),cipher=await seal(key,jpeg);
            const file=await put(parent,gid()+'.hgf',cipher,{purpose:'photo',batch});
            made.push(file.id);hashes.add(p.hash);
            photos.push({id:file.id,hash:p.hash,name:p.file.name,size:jpeg.size,date:p.meta.date,time:p.meta.time||null,dateSource:p.meta.dateSource});
          }
          if(g.photos.length&&!photos.length)continue;
          items.push({id:g.id,kind:g.kind,date:g.date,dateSource:g.dateSource,lat:g.lat,lng:g.lng,gpsSource:g.gpsSource,status:g.status,comment:g.comment,region:g.region,facility:g.facility,photos,updatedAt:Date.now()});
        }
        if(items.length){
          writingIndex=true;
          await put(parent,gid()+'.hgi',await seal(key,encoder.encode(JSON.stringify({version:1,records:items}))),{purpose:'record-index',month,batch});
          saved+=items.length;
        }
        draftGroups=draftGroups.filter(x=>!groups.includes(x));renderDrafts();
      }catch(e){
        // If index creation is uncertain, keep the photos rather than risk breaking a committed record.
        if(!writingIndex){for(const id of made){try{await trash(id);}catch{}}}
        else{try{const found=await list(parentQuery(parent,'record-index')+' and '+marker('batch',batch));if(found.length){draftGroups=draftGroups.filter(x=>!groups.includes(x));renderDrafts();}}catch{}}
        throw Error('일부 저장 중단: '+e.message+(writingIndex?' · 기록 목록을 새로고침해 확인하세요.':' · 남은 묶음은 다시 저장할 수 있습니다.'));
      }
    }
    // Select the first saved month (or leave current period for permanent pins).
    const first=[...byMonth.keys()].find(m=>m!=='ever');if(first&&!fieldUI.range.checked)fieldUI.month.value=first;
    await reloadRecords();say(saved+'건 저장 완료 · 중복 사진 '+skipped+'장 제외 · 사진은 개별 암호화 저장됨');
  }
  function addPin(kind){
    const m=root.HighwayApp?.map,center=m?.getCenter();
    const g={id:gid(),kind,date:today(),dateSource:'직접 기록',lat:null,lng:null,gpsSource:'미지정',status:'미확인',comment:'',region:'',facility:null,photos:[]};
    draftGroups.push(g);renderDrafts();if(center){pickPosition(g);}
  }
  function installFieldUI(){
    if(fieldUI)return;
    const style=fieldElement('style',null,document.head);style.textContent=`
    #fr-box[hidden],#fr-unlock[hidden],#fr-content[hidden]{display:none!important}
    #fr-box{position:fixed;right:10px;top:64px;bottom:12px;width:min(480px,calc(100vw - 20px));z-index:100100;background:#0f172a;color:#f1f5f9;border:1px solid #475569;border-radius:12px;padding:12px;box-shadow:0 10px 36px #0008;overflow:auto;font:13px/1.5 system-ui,sans-serif}
    #fr-box *{box-sizing:border-box}#fr-box h2{font-size:16px;font-weight:800;margin:0}#fr-box p{margin:6px 0}
    #fr-box section{border-top:1px solid #334155;margin-top:12px;padding-top:12px}#fr-box input:not([type=checkbox]),#fr-box select,#fr-box textarea{display:block;width:100%;min-height:38px;border:1px solid #475569;border-radius:6px;background:#020617;color:#fff;padding:7px;font-size:13px;margin:4px 0}
    #fr-box input[type=checkbox]{margin:0 4px;vertical-align:middle}#fr-box label{display:block;margin:7px 0;color:#cbd5e1}
    .fr-button{border:1px solid #475569;background:#1e293b;color:#fff;border-radius:6px;padding:7px 10px;font-size:12px;min-height:36px;cursor:pointer;margin:3px 4px 3px 0}.fr-primary{background:#0369a1;border-color:#0284c7}.fr-button:disabled{opacity:.45;cursor:not-allowed}
    .fr-record{padding:10px;border:1px solid #334155;border-radius:8px;margin:7px 0;background:#111c2e}.fr-record small{display:block;color:#cbd5e1;overflow-wrap:anywhere}.fr-photo img{display:block;width:100%;height:auto;max-height:65vh;object-fit:contain;background:#020617;border-radius:6px;margin:5px 0}
    .fr-pick{position:fixed;top:64px;left:50%;transform:translateX(-50%);z-index:100200;background:#0f172a;color:white;border:1px solid #38bdf8;border-radius:9px;padding:8px;max-width:92vw}
    @media(max-width:767px){#fr-box{top:8px;bottom:62px;right:6px;width:calc(100vw - 12px)}}
    `;
    const box=fieldElement('aside',null,document.body);box.id='fr-box';box.hidden=true;box.setAttribute('aria-label','현장사진 및 위치 기록');
    const header=fieldElement('div',null,box);header.style.cssText='display:flex;align-items:center;justify-content:space-between;gap:6px';
    fieldElement('h2','현장사진 · 현장기록',header);const close=fbutton(header,'닫기',()=>{box.hidden=true;cleanupURLs();fieldUI.detail.replaceChildren();});delete close.dataset.fieldAction;
    const message=fieldElement('p','Drive 연결 후 보관함을 열어 주세요.',box);message.setAttribute('role','status');message.style.cssText='color:#7dd3fc;overflow-wrap:anywhere';
    const unlock=fieldElement('section',null,box);unlock.id='fr-unlock';
    const description=fieldElement('p','',unlock);const pass=finput(unlock,'password','보관함 암호');pass.placeholder='보관함 암호';pass.autocomplete='current-password';
    const again=finput(unlock,'password','새 암호 확인');again.placeholder='새 암호 확인';again.autocomplete='new-password';
    const unlockButton=fbutton(unlock,'보관함 열기',()=>void task(async()=>{const p=pass.value,a=again.value;pass.value='';again.value='';await unlockVault(p,a);unlock.hidden=true;content.hidden=false;await reloadRecords();}),true);
    const content=fieldElement('section',null,box);content.id='fr-content';content.hidden=true;
    const toolbar=fieldElement('div',null,content);fbutton(toolbar,'보관함 잠금',()=>{if(draftGroups.length&&!root.confirm('미저장 기록을 취소하고 잠글까요?'))return;clearFieldSession();void openRecords();});fbutton(toolbar,'새로고침',()=>void task(reloadRecords));
    const month=finput(content,'month','조회 월',today().slice(0,7));label(content,'조회 월',month);
    const range=finput(null,'checkbox','전체 기간');label(content,'전체 기간 (필요할 때만 조회) ',range);
    const search=finput(content,'search','지역·맨홀·메모 검색');search.placeholder='지역 / 노선 / 맨홀 / 메모 검색';
    const kind=fselect(content,[['','전체 유형'],...Object.entries(TYPES)],'','기록 유형 필터');
    const photosOn=finput(null,'checkbox','사진·현장기록 레이어');label(content,'사진·현장기록 레이어 ',photosOn);const accessOn=finput(null,'checkbox','진입·정차 위치 레이어');label(content,'진입·정차 위치 레이어 ',accessOn);photosOn.onchange=()=>{layerCheck.checked=photosOn.checked;renderFieldLayer();};accessOn.onchange=()=>{accessCheck.checked=accessOn.checked;renderFieldLayer();};
    const viewport=finput(null,'checkbox','현재 지도 범위만');label(content,'현재 지도 범위만 보기 ',viewport);
    fbutton(content,'주변 위치 필터 해제',()=>{near=null;renderList();renderFieldLayer();});
    const count=fieldElement('strong','0건',content),listEl=fieldElement('div',null,content),detail=fieldElement('section',null,content);
    listEl.style.cssText='max-height:32vh;overflow:auto';detail.style.cssText='overflow-wrap:anywhere';
    const add=fieldElement('section',null,content);fieldElement('strong','현장사진 일괄 등록',add);
    const file=finput(add,'file','사진 여러 장 선택');file.accept='image/*,.heic,.heif';file.multiple=true;file.onchange=()=>{const files=[...file.files];file.value='';void task(()=>importFiles(files));};
    const folder=finput(add,'file','사진 폴더 선택');folder.multiple=true;folder.setAttribute('webkitdirectory','');folder.onchange=()=>{const files=[...folder.files];folder.value='';void task(()=>importFiles(files));};
    fieldElement('small','GPS/EXIF 날짜 기준 자동 묶음. JPEG 100KB 이하로 변환하며 지도 위치와 날짜는 암호화된 목록에 보존합니다.',add);
    const pins=fieldElement('div',null,add);fbutton(pins,'사진 없는 현장기록 추가',()=>addPin('inspection'));fbutton(pins,'진입로 위치 추가',()=>addPin('entry'));fbutton(pins,'정차 위치 추가',()=>addPin('parking'));
    fbutton(pins,'선택한 시설 주변 기록',()=>{const s=root.HighwayApp?.selected?.item;if(s&&validPos({lat:Number(s.lat),lng:Number(s.lng)})){near={lat:Number(s.lat),lng:Number(s.lng),radius:100};renderList();renderFieldLayer();}else say('지도에서 시설물을 먼저 선택하세요.');});
    const drafts=fieldElement('div',null,add);fbutton(add,'확인한 기록 Drive에 저장',()=>void task(saveDrafts),true);
    fieldUI={box,close,message,unlock,description,pass,again,unlockButton,content,month,range,search,kind,viewport,photosOn,accessOn,count,list:listEl,detail,drafts};
    month.onchange=range.onchange=()=>void task(reloadRecords);search.oninput=kind.onchange=viewport.onchange=()=>{limit=60;renderList();renderFieldLayer();};renderDrafts();
  }
  async function openRecords(position=null){
    installFieldUI();fieldUI.box.hidden=false;if(position&&validPos(position))near={...position,radius:100};
    if(!connected()){say('먼저 레이어 메뉴의 Google Drive 연결을 완료하세요.');fieldUI.unlock.hidden=true;fieldUI.content.hidden=true;return;}
    if(vaultKey){fieldUI.unlock.hidden=true;fieldUI.content.hidden=false;renderList();renderFieldLayer();return;}
    fieldUI.content.hidden=true;fieldUI.unlock.hidden=false;
    await task(async()=>{vaultConfig=await readVault();const existing=!!vaultConfig;fieldUI.description.textContent=existing?'보관함 암호를 입력해 암호화 기록을 조회합니다.':'처음 한 번 보관함 암호를 설정하세요. 암호를 잊으면 기록을 복구할 수 없습니다. PC와 모바일에서 같은 암호를 사용하세요.';fieldUI.again.hidden=existing;fieldUI.again.style.display=existing?'none':'';fieldUI.unlockButton.textContent=existing?'보관함 열기':'암호 설정 및 보관함 만들기';say(existing?'보관함 확인 완료':'새 보관함 설정');});
  }

  function install(){
    const host=document.getElementById('tab-layers');
    if(!host||document.getElementById('gis-drive-panel'))return;
    const panel=document.createElement('section');panel.id='gis-drive-panel';
    panel.style.cssText='background:#0f172a;border:1px solid #334155;border-radius:10px;padding:12px;color:#e2e8f0;font-size:12px;display:grid;gap:8px';
    const heading=document.createElement('strong');heading.textContent='현장사진 · 현장기록';heading.style.cssText='font-size:13px;color:#f1f5f9';panel.append(heading);
    const indicator=document.createElement('div');indicator.setAttribute('role','status');indicator.textContent='Google Drive 미연결';indicator.style.cssText='line-height:1.5;overflow-wrap:anywhere;color:#94a3b8';panel.append(indicator);
    status=message=>{indicator.textContent=message;};
    const actions=document.createElement('div');actions.style.cssText='display:flex;gap:6px;flex-wrap:wrap';panel.append(actions);
    function button(label,handler,primary=false){
      const b=document.createElement('button');b.type='button';b.textContent=label;b.style.cssText='border:1px solid #475569;background:'+(primary?'#0369a1':'#1e293b')+';color:white;border-radius:6px;padding:8px 10px;font-size:12px;min-height:38px';b.onclick=handler;actions.append(b);return b;
    }
    const connect=button('Google Drive 연결 준비',async()=>{
      if(!client){
        connect.disabled=true;status('Google 로그인 준비 중...');
        try{await sdk();prepareClient();status('준비 완료. Google Drive 연결 버튼을 눌러 사진용 계정을 선택하세요.');}
        catch(e){status(e.message);}
        finally{update();}
        return;
      }
      if(draftGroups.length&&!root.confirm('계정을 다시 연결하면 미저장 기록이 취소됩니다. 계속할까요?'))return;
      active=true;update();status('Google 계정 승인 대기 중');
      try{client.requestAccessToken({prompt:'select_account'});}catch(e){active=false;update();status('로그인 창을 열지 못했습니다. 팝업 차단을 확인하세요.');}
    },true);
    const check=button('연결 재검증',()=>void runTest());
    const off=button('연결 해제',()=>{if(draftGroups.length&&!root.confirm('미저장 기록을 취소하고 연결을 해제할까요?'))return;disconnect();status('연결 해제됨 · Drive의 파일은 유지됩니다.');});
    const folder=button('Drive 전용 폴더 ↗',()=>{if(folderId)root.open('https://drive.google.com/drive/folders/'+encodeURIComponent(folderId),'_blank','noopener,noreferrer');});
    const manage=button('현장기록 관리',()=>void openRecords(),true);
    const row=document.createElement('label');row.style.cssText='display:flex;align-items:center;gap:7px;cursor:pointer';layerCheck=document.createElement('input');layerCheck.type='checkbox';layerCheck.setAttribute('aria-label','사진 및 현장기록 레이어');row.append(layerCheck,document.createTextNode('사진 · 현장기록 레이어'));panel.append(row);
    const second=row.cloneNode(false);accessCheck=document.createElement('input');accessCheck.type='checkbox';accessCheck.setAttribute('aria-label','진입 및 정차 위치 레이어');second.append(accessCheck,document.createTextNode('진입 · 정차 위치 레이어'));panel.append(second);
    for(const [checkbox,key] of [[layerCheck,'photosOn'],[accessCheck,'accessOn']])checkbox.onchange=()=>{if(checkbox.checked&&!vaultKey){checkbox.checked=false;void openRecords();}else{if(fieldUI)fieldUI[key].checked=checkbox.checked;renderFieldLayer();}};
    const note=document.createElement('p');note.textContent='사진용 계정만 연결하세요. 사진·위치 기록은 Drive에 암호화 저장됩니다. 미저장 입력은 페이지 종료 시 사라집니다.';note.style.cssText='font-size:11px;line-height:1.5;color:#94a3b8;margin:0';panel.append(note);
    update=()=>{connect.disabled=active||fieldBusy;connect.textContent=client?(connected()?'다른 계정 연결':'Google Drive 연결'):'Google Drive 연결 준비';check.disabled=active||fieldBusy||!connected();off.disabled=active||fieldBusy||!connected();folder.disabled=!folderId||active||fieldBusy;manage.disabled=active||fieldBusy||!connected();for(const b of actions.children)b.style.opacity=b.disabled?'.5':'1';};
    host.prepend(panel);update();
    const oldShow=root.showDetailDrawer;if(typeof oldShow==='function'){root.showDetailDrawer=function(type,item){const result=oldShow.apply(this,arguments);const pos={lat:Number(item?.lat),lng:Number(item?.lng)};const body=document.getElementById('drawer-body');if(body&&item?.lat!=null&&item?.lng!=null&&validPos(pos)){const b=document.createElement('button');b.type='button';b.textContent='주변 현장기록 (100m)';b.className='fr-button';b.style.cssText='background:#0e7490;color:white;padding:8px;border-radius:6px;width:100%;margin-top:6px';b.onclick=()=>void openRecords(pos);body.append(b);}return result;};}
    if(new URLSearchParams(location.search).get('drive')==='connect'){
      // Direct connection link: show the same panel above the map on desktop and mobile.
      const home=panel.parentNode;
      panel.style.cssText+=';position:fixed;z-index:100000;top:12%;left:50%;transform:translateX(-50%);width:min(92vw,440px);box-shadow:0 15px 60px #0009';
      document.body.append(panel);
      button('패널 닫기',()=>{panel.style.cssText='background:#0f172a;border:1px solid #334155;border-radius:10px;padding:12px;color:#e2e8f0;font-size:12px;display:grid;gap:8px';home.prepend(panel);});
      connect.click();
    }
  }
  root.HighwayFieldDrive=Object.freeze({version:'v0.2-field-records',connected,disconnect});
  if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',install,{once:true});else install();
})(globalThis);
