/* Retired Web Share Target compatibility. No new registration, manifest, or file intake. */
(() => {
  'use strict';
  if (/HighwayGISAndroid\//i.test(navigator.userAgent)) return;
  const script = document.currentScript;
  if (!script?.src) return;
  const base = new URL('../', script.src);
  const workerURL = new URL('gis-share-sw.js', base);
  const receiver = new URL('index.html', base);
  const matchingWorker = worker => worker?.scriptURL === workerURL.href;
  const api = navigator.serviceWorker;
  const m = location.pathname === receiver.pathname && /^#gis-share=([a-f0-9]{32})$/.exec(location.hash);
  const e = location.pathname === receiver.pathname && /^#gis-share-error=([a-z]+)$/.exec(location.hash);
  document.querySelector('link[rel=manifest][data-gis-share]')?.remove();
  // Existing installed PWAs can still open the old share URL. Discard the old
  // in-memory handoff instead of claiming files, and show the verified inbox path.
  if (m || e) {
    history.replaceState(history.state,'',location.pathname+location.search);
    const notice=()=>{
      const bar=document.createElement('div');
      bar.setAttribute('role','alert');
      bar.style.cssText='position:fixed;inset:auto 12px 18px;z-index:100000;background:#152438;color:#fff;border:1px solid #94a3b8;padding:12px;border-radius:9px;font:14px/1.5 system-ui,sans-serif;';
      const label=document.createElement('span');
      label.textContent='웹 공유 업로드는 종료되었습니다. 삼성 내 파일에서 Google Drive → GIS_현장기록 → 원본접수로 사진을 복사해 주세요.';
      bar.append(label);
      const close=document.createElement('button');close.type='button';close.textContent='닫기';close.onclick=()=>bar.remove();bar.append(close);document.body.append(bar);
    };
    if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',notice,{once:true});else notice();
    if(m&&matchingWorker(api?.controller)){
      try{
        const channel=new MessageChannel();
        const timeout=setTimeout(()=>channel.port1.close(),3000);
        channel.port1.onmessage=()=>{clearTimeout(timeout);channel.port1.close();};
        api.controller.postMessage({type:'GIS_SHARE_CANCEL',id:m[1]},[channel.port2]);
      }catch(_){}
    }
  }
  // Do not install/register another worker. Update an existing matching registration
  // to the retired local POST handler so a previously installed app never uploads
  // the old share-target request body to a network endpoint.
  if(api)api.getRegistration(base.href).then(reg=>{
    if(reg&&[reg.active,reg.waiting,reg.installing].some(matchingWorker))return reg.update();
  }).catch(()=>{});
})();
