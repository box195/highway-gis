/* GIS Web Share Target bridge. Files stay local until existing explicit Drive upload. */
(() => {
  'use strict';
  if (!('serviceWorker' in navigator) || /HighwayGISAndroid\//i.test(navigator.userAgent)) return;
  const script = document.currentScript;
  if (!script || !script.src) return;
  const base = new URL('../', script.src);
  const workerURL = new URL('gis-share-sw.js', base);
  const workerAPI = navigator.serviceWorker;
  const receiverPath = new URL('index.html', base).pathname;
  const messages = {
    empty: '공유된 사진 파일을 받지 못했습니다. 크롬을 업데이트하고 다시 공유해 주세요.',
    invalid: '올바른 GIS 사진 공유 요청이 아닙니다.',
    size: '한 번에 최대 250장, 합계 100MB까지 공유해 주세요.',
    type: '지원되는 실제 이미지 파일만 공유해 주세요.',
    busy: '이전 공유가 아직 대기 중입니다. 잠시 뒤 다시 공유해 주세요.',
    failed: '사진 공유를 받지 못했습니다. 다시 공유해 주세요.'
  };
  const domReady = () => document.readyState === 'loading' ? new Promise(resolve=>document.addEventListener('DOMContentLoaded',resolve,{once:true})) : Promise.resolve();
  async function notice(message) {
    await domReady();
    const bar = document.createElement('div');
    bar.setAttribute('role','alert');
    bar.style.cssText='position:fixed;inset:auto 12px 18px;z-index:100000;background:#152438;color:#fff;border:1px solid #94a3b8;padding:12px;border-radius:9px;font:14px/1.5 system-ui,sans-serif;box-shadow:0 4px 18px #0006;';
    const label = document.createElement('span'); label.textContent = message; bar.append(label);
    const close = document.createElement('button'); close.type = 'button'; close.textContent = '닫기';
    close.style.cssText='display:block;margin-top:8px;background:#334155;color:white;padding:6px 12px;border-radius:6px;';
    close.onclick=()=>bar.remove(); bar.append(close); document.body.append(bar);
  }
  async function request(worker, type, id) {
    return new Promise(resolve=>{
      const ch = new MessageChannel();
      let done = false;
      const settle = result => { if (done) return; done=true; clearTimeout(timer); ch.port1.close(); resolve(result); };
      const timer = setTimeout(()=>settle(null),8000);
      ch.port1.onmessage = e => settle(e.data);
      try { worker.postMessage({type,id},[ch.port2]); } catch (_) { settle(null); }
    });
  }
  async function receiveShare(id) {
    // Start claiming immediately, without waiting for unrelated map scripts or APIs.
    const reg = await workerAPI.getRegistration(base.href);
    const worker = workerAPI.controller || reg?.active;
    if (!worker || worker.scriptURL !== workerURL.href) return notice('사진 공유를 받지 못했습니다. GIS 웹앱을 다시 열고 공유해 주세요.');
    let result = await request(worker,'GIS_SHARE_TAKE',id);
    if (!result?.ok || !Array.isArray(result.files) || !result.files.length) {
      if (!result) void request(worker,'GIS_SHARE_CANCEL',id);
      return notice('공유 사진 대기 시간이 끝났거나 전달되지 않았습니다. 다시 공유해 주세요.');
    }
    let files = result.files;
    result=null;
    await domReady();
    try {
      if (typeof window.HighwayDrivePhotos?.queueSharedFiles !== 'function') {
        await notice('GIS 사진 기능을 불러오지 못했습니다. 페이지를 새로 열고 다시 공유해 주세요.'); return;
      }
      if (!await window.HighwayDrivePhotos.queueSharedFiles(files)) {
        await notice('현재 선택한 사진 또는 업로드가 있어 공유 사진을 추가하지 않았습니다. 기존 작업을 마친 뒤 다시 공유해 주세요.');
      }
    } catch (_) { await notice('사진을 선택 목록에 표시하지 못했습니다. 다시 공유해 주세요.'); }
    finally { files=[]; }
  }
  const m = location.pathname === receiverPath && /^#gis-share=([a-f0-9]{32})$/.exec(location.hash);
  const e = location.pathname === receiverPath && /^#gis-share-error=([a-z]+)$/.exec(location.hash);
  if (m || e) {
    history.replaceState(history.state,'',location.pathname+location.search);
    if (m) void receiveShare(m[1]).catch(()=>notice(messages.failed));
    else void notice(messages[e[1]] || messages.failed);
  }
  // Advertise an installable/share-enabled manifest only after this worker controls the page.
  // Normal browser visits still work with no worker. Never claim readiness if interception is unavailable.
  const exposeManifest = () => {
    const existing = document.querySelector('link[rel=manifest][data-gis-share]');
    if (workerAPI.controller?.scriptURL !== workerURL.href) {
      if(existing){existing.remove();window.dispatchEvent(new Event('gis-share-ready'));}
      return;
    }
    if(document.querySelector('link[rel=manifest]')) return;
    const link = document.createElement('link');
    link.setAttribute('data-gis-share','1');
    link.rel = 'manifest'; link.href = new URL('gis-share.webmanifest',base).href;
    document.head.append(link);
    window.dispatchEvent(new Event('gis-share-ready'));
  };
  workerAPI.addEventListener('controllerchange', exposeManifest);
  workerAPI.register(workerURL.href,{scope:base.pathname,updateViaCache:'none'}).then(exposeManifest).catch(()=>{});
})();
