/* Retired GIS Web Share Target. Never read, store, or forward photo request bodies. */
'use strict';
const base = new URL(self.registration.scope);
const target = new URL('gis-share-target', base);
const receiver = new URL('index.html', base);
self.addEventListener('install', event => event.waitUntil(self.skipWaiting()));
self.addEventListener('activate', event => event.waitUntil(self.clients.claim()));
self.addEventListener('fetch', event => {
  const u = new URL(event.request.url);
  if (u.origin !== target.origin || u.pathname !== target.pathname || event.request.method !== 'POST') return;
  const url=new URL(receiver.href);
  url.hash='gis-share-error=retired';
  event.respondWith(Response.redirect(url.href,303));
});
