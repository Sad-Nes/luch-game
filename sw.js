// «Луч» offline cache, version 35. Network first (so a new version shows at once), the cache when offline.
const C = 'luch-35', FILES = ["./", "index.html", "engine.js", "light.js", "levels.js", "engine-worker.js", "manifest.webmanifest", "icon-192.png", "icon-512.png", "apple-touch-icon.png", "fonts/fonts.css", "fonts/cormorant-garamond-cyrillic-500-italic.woff2", "fonts/cormorant-garamond-latin-500-italic.woff2", "fonts/jetbrains-mono-cyrillic-400-normal.woff2", "fonts/jetbrains-mono-cyrillic-700-normal.woff2", "fonts/jetbrains-mono-latin-400-normal.woff2", "fonts/jetbrains-mono-latin-700-normal.woff2", "fonts/oswald-cyrillic-500-normal.woff2", "fonts/oswald-cyrillic-700-normal.woff2", "fonts/oswald-latin-500-normal.woff2", "fonts/oswald-latin-700-normal.woff2"];
self.addEventListener('install', e => { e.waitUntil(caches.open(C).then(c => c.addAll(FILES.map(f => new Request(f, { cache: 'reload' })))).then(() => self.skipWaiting())); });
self.addEventListener('activate', e => { e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k !== C).map(k => caches.delete(k)))).then(() => self.clients.claim())); });
self.addEventListener('fetch', e => {
  if (e.request.method !== 'GET' || new URL(e.request.url).origin !== location.origin) return;
  e.respondWith(fetch(e.request, { cache: 'no-cache' }).then(r => { if (r.ok) { const k = r.clone(); caches.open(C).then(c => c.put(e.request, k)); } return r; })
    .catch(() => caches.match(e.request, { ignoreSearch: true }).then(r => r || caches.match('index.html'))));
});
