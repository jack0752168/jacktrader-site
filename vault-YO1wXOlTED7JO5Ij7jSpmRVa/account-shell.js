// Only the original, static HTML is eligible. No viewer URL, fragment,
// decrypted data, API response, POST or other page enters this cache.
'use strict';
const folder = new URL('./', self.location.href);
const cacheName = 'account-ui-' + folder.pathname + '20261230b';
const digest = '1d8f4aa4a25609b23b1eb176f60e152fb62ec73f128eb439f16c1bfd203c27e7';
const key = folder.href;
const owned = 'account-ui-' + folder.pathname;
const fingerprint = async bytes => Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',bytes)),
  b=>b.toString(16).padStart(2,'0')).join('');

self.addEventListener('install', event => event.waitUntil((async () => {
  if (folder.pathname==='/' || self.registration.scope!==key) throw Error('Invalid shell scope');
  const page=await fetch(key,{cache:'no-store',credentials:'omit',redirect:'error'});
  if (page.status!==200 || !(page.headers.get('content-type') || '').includes('text/html')
      || await fingerprint(await page.clone().arrayBuffer()) !== digest) throw Error('Incomplete shell');
  await (await caches.open(cacheName)).put(key,page);
  await self.skipWaiting();
})()));
self.addEventListener('activate', event => event.waitUntil((async () => {
  for (const name of await caches.keys()) {
    if (name.startsWith(owned) && /^[a-z0-9]+$/.test(name.slice(owned.length)) && name!==cacheName) await caches.delete(name);
  }
  await self.clients.claim();
})()));
self.addEventListener('fetch',event=>{
  const request=event.request;
  if (request.method!=='GET' || request.mode!=='navigate') return;
  const url=new URL(request.url);
  if (url.origin!==folder.origin || ![folder.pathname,folder.pathname+'index.html'].includes(url.pathname)) return;
  event.respondWith((async()=>{
    const cached=await caches.match(key,{cacheName}).catch(()=>null);
    if(!cached) return fetch(request);
    // Live assets are still fetched separately. Never proxy a balance request.
    let timer;
    try{
      const online=(async()=>{
        const r=await fetch(request);
        if(r.status===408 || r.status>=500) return cached;
        if(!r.ok || r.redirected || !(r.headers.get('content-type')||'').includes('text/html')) return r;
        const text=await r.clone().text();
        return text.includes('id="freshnessBanner"') && text.trimEnd().endsWith('</html>') ? r : cached;
      })();
      return await Promise.race([online,new Promise(resolve=>{timer=setTimeout(()=>resolve(cached),3500)})]);
    } catch {return cached;}
    finally {clearTimeout(timer);}
  })());
});
