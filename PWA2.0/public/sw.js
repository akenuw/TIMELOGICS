// Production build replaces the manifest and cache version together.
const VERSION='__BUILD_ID__';
const CACHE='timelogic-kiosk-'+VERSION;
const FILES=/*PRECACHE*/[];
self.addEventListener('install',event=>{
  if(!FILES.length)return;
  event.waitUntil((async()=>{
    const cache=await caches.open(CACHE);
    await cache.addAll(FILES.map(path=>new Request(path,{cache:'reload'})));
    // A new release waits for active windows to close. Never mix JS/model versions.
  })());
});
self.addEventListener('activate',event=>{
  if(!FILES.length)return;
  event.waitUntil((async()=>{
    for(const key of await caches.keys()){
      if((key.startsWith('timelogic-kiosk-') || key.startsWith('timelogic-station-cache-')) && key!==CACHE)
        await caches.delete(key);
    }
    await self.clients.claim();
  })());
});
self.addEventListener('fetch',event=>{
  const req=event.request,url=new URL(req.url);
  if(req.method!=='GET' || url.origin!==location.origin || url.pathname.startsWith('/api/'))return;
  const path=url.pathname==='/'?'/index.html':url.pathname;
  if(!FILES.includes(path))return;
  event.respondWith(caches.open(CACHE).then(async cache=>(await cache.match(path))||fetch(req)));
});
