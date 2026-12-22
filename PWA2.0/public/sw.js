// Production build replaces the manifest and cache version together.
const VERSION='__BUILD_ID__';
const CACHE='timelogic-kiosk-'+VERSION;
const FILES=/*PRECACHE*/[];
async function fetchClean(path){
  const res=await fetch(new Request(path,{cache:'reload'}));
  if(!res.ok)throw Error('Failed to precache '+path+' ('+res.status+')');
  if(!res.redirected)return res;
  // Strip redirect flag so navigation responses never fail in offline mode.
  return new Response(await res.arrayBuffer(),{status:res.status,statusText:res.statusText,headers:res.headers});
}
self.addEventListener('install',event=>{
  if(!FILES.length)return;
  event.waitUntil((async()=>{
    const cache=await caches.open(CACHE);
    await Promise.all(FILES.map(async path=>cache.put(path,await fetchClean(path))));
    await self.skipWaiting();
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
  if(req.mode==='navigate' && !/^\/(privacy|terms)/.test(url.pathname)){
    event.respondWith(caches.open(CACHE).then(async cache=>(await cache.match('/'))||fetch(req)));
    return;
  }
  const path=url.pathname==='/index.html'?'/':url.pathname;
  if(!FILES.includes(path))return;
  event.respondWith(caches.open(CACHE).then(async cache=>(await cache.match(path,{ignoreSearch:true}))||fetch(req)));
});
