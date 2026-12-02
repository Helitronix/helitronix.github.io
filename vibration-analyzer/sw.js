// Keeps the bench page on the phone, so it opens and runs at the field with no internet: every file it needs is
// stored when the page is first opened online, and served from there afterwards.
//
// VERSION changes with each publish (tools/bench/publish-page.sh writes the commit into it). The browser checks this
// file whenever the page opens online; a new version stores a fresh copy of every file and drops the old one, and the
// page says to reopen it. Only works on https or localhost: the Mac and Windows apps open the page as a file and
// don't use this.
const VERSION = '39e9ed4';
const CACHE = 'bench-' + VERSION;
const FILES = [
  './', 'index.html', 'manifest.webmanifest', 'icon.svg', 'icon-192.png', 'icon-512.png',
  'protocol.js', 'cp210x.js', 'demo.js', 'waterfall-gl.js', 'waterfall.js', 'recorder.js', 'track.js', 'balancer.js',
];

self.addEventListener('install', e => {
  e.waitUntil((async () => {
    const c = await caches.open(CACHE);
    await c.addAll(FILES.map(f => new Request(f, { cache: 'reload' }))); // past the HTTP cache: this version's files
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', e => {
  e.waitUntil((async () => {
    for (const k of await caches.keys()) if (k.startsWith('bench-') && k !== CACHE) await caches.delete(k);
    await self.clients.claim();
  })());
});

// From the stored copy; anything not stored (nothing the page needs) from the network.
self.addEventListener('fetch', e => {
  if (e.request.method !== 'GET') return;
  e.respondWith((async () => {
    const hit = await caches.match(e.request, { cacheName: CACHE, ignoreSearch: true });
    return hit || fetch(e.request);
  })());
});
