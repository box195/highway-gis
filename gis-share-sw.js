/* GIS Web Share Target: explicit local photo handoff only. No cache, no network or credentials. */
'use strict';
const base = new URL(self.registration.scope);
const target = new URL('gis-share-target', base);
const receiver = new URL('index.html', base);
const MAX_FILES = 250, MAX_BYTES = 100 * 1024 * 1024, TTL = 90 * 1000;
const pending = new Map();

self.addEventListener('activate', event => event.waitUntil(self.clients.claim()));
function redirect(fragment) {
  const url = new URL(receiver.href);
  url.hash = fragment;
  return Response.redirect(url.href, 303);
}
function complete(id) {
  const item = pending.get(id);
  if (!item) return;
  pending.delete(id);
  clearTimeout(item.timer);
  item.finish();
}
function denied(reason) {
  return { response: redirect('gis-share-error=' + reason), lifetime: Promise.resolve() };
}
function validName(name) {
  return typeof name === 'string' && name.length > 0 && name.length <= 240 &&
    !/^[.\s]|[\\/<>:"|?*\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/.test(name) &&
    /\.(?:jpe?g|png|webp|heic|heif|gif|bmp|tiff?|avif)$/i.test(name);
}
async function validImage(file) {
  if (!(file instanceof Blob) || !validName(file.name) || !file.size || file.size > MAX_BYTES) return false;
  if (file.type && !/^(?:image\/(?:jpeg|jpg|png|webp|heic|heif|heic-sequence|heif-sequence|gif|bmp|x-ms-bmp|tiff|avif)|application\/octet-stream)$/i.test(file.type)) return false;
  const b = new Uint8Array(await file.slice(0, 32).arrayBuffer());
  const ext = file.name.split('.').pop().toLowerCase(), ascii = (i,n) => String.fromCharCode(...b.slice(i,i+n));
  switch (ext) {
    case 'jpg': case 'jpeg': return b[0] === 255 && b[1] === 216 && b[2] === 255;
    case 'png': return [137,80,78,71,13,10,26,10].every((v,i) => b[i] === v);
    case 'webp': return ascii(0,4) === 'RIFF' && ascii(8,4) === 'WEBP';
    case 'gif': return ['GIF87a','GIF89a'].includes(ascii(0,6));
    case 'bmp': return ascii(0,2) === 'BM';
    case 'tif': case 'tiff': return b[0]===73 && b[1]===73 && b[2]===42 && b[3]===0 || b[0]===77 && b[1]===77 && b[2]===0 && b[3]===42;
    case 'heic': case 'heif': case 'avif': {
      if (ascii(4,4) !== 'ftyp') return false;
      const allowed = ext === 'avif' ? /^(avif|avis)$/ : /^(heic|heix|hevc|hevx|heim|heis|hevm|hevs|mif1|msf1)$/;
      for (let i = 8; i + 4 <= b.length; i += 4) if (i !== 12 && allowed.test(ascii(i,4))) return true;
      return false;
    }
    default: return false;
  }
}
async function receive(request) {
  try {
    const u = new URL(request.url);
    const origin = request.headers.get('origin');
    const site = request.headers.get('sec-fetch-site');
    if (u.href !== target.href || request.mode !== 'navigate' || request.destination !== 'document' ||
        (origin && origin !== 'null' && origin !== base.origin) || site === 'cross-site' ||
        !/^multipart\/form-data\s*;/i.test(request.headers.get('content-type') || '')) return denied('invalid');
    if (pending.size) return denied('busy');
    const contentLength = Number(request.headers.get('content-length') || 0);
    if (contentLength > MAX_BYTES + 512 * 1024) return denied('size');
    const form = await request.formData();
    const files = form.getAll('photos');
    if (Array.from(form.keys()).some(k => k !== 'photos')) return denied('invalid');
    if (!files.length) return denied('empty');
    if (files.length > MAX_FILES || files.reduce((n,f)=>n + (f.size || 0),0)>MAX_BYTES) return denied('size');
    for (const file of files) if (!await validImage(file)) return denied('type');
    // Recheck after async parsing; never replace an unclaimed share.
    if (pending.size) return denied('busy');
    const id = Array.from(crypto.getRandomValues(new Uint8Array(16)), b=>b.toString(16).padStart(2,'0')).join('');
    let finish;
    const lifetime = new Promise(resolve => { finish = resolve; });
    const item = {files, finish, expires: Date.now()+TTL};
    item.timer = setTimeout(() => complete(id), TTL);
    pending.set(id,item);
    return {response: redirect('gis-share=' + id), lifetime};
  } catch (_) { return denied('failed'); }
}
self.addEventListener('fetch', event => {
  const u = new URL(event.request.url);
  if (u.origin !== target.origin || u.pathname !== target.pathname || event.request.method !== 'POST') return;
  const result = receive(event.request);
  event.respondWith(result.then(r=>r.response));
  // Retain the in-memory handoff only while the redirected GIS page claims it (at most 90 seconds).
  event.waitUntil(result.then(r=>r.lifetime));
});
self.addEventListener('message', event => {
  const source = event.source, port = event.ports && event.ports[0], msg = event.data;
  if (!source || source.type !== 'window' || !port || !msg || !/^[a-f0-9]{32}$/.test(msg.id || '')) return;
  const from = new URL(source.url);
  if (from.origin !== receiver.origin || from.pathname !== receiver.pathname) return;
  if (msg.type === 'GIS_SHARE_CANCEL') { complete(msg.id); port.postMessage({ok: true}); return; }
  if (msg.type !== 'GIS_SHARE_TAKE') return;
  const item = pending.get(msg.id);
  if (!item || item.expires <= Date.now()) { complete(msg.id); port.postMessage({ok: false}); return; }
  try { port.postMessage({ok: true, files: item.files}); }
  finally { complete(msg.id); }
});
