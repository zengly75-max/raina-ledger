const CACHE_NAME = 'raina-ledger-v1.3.4';
const CORE_ASSETS = [
  './',
  './index.html',
  './manifest.json',
  './css/app.css',
  './js/db.js',
  './js/classifier.js',
  './js/parser.js',
  './js/refund.js',
  './js/app.js',
  './assets/icon.svg'
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(CORE_ASSETS))
  );
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(
        keys.filter((key) => key !== CACHE_NAME).map((key) => caches.delete(key))
      )
    )
  );
  self.clients.claim();
});

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  // 严格只响应同源本地静态资源请求，拒绝任何外部请求
  if (url.origin !== self.location.origin) {
    return;
  }

  // 5秒超时优先拉取最新代码（适配国内网络加载GitHub Pages，超时或断网再秒开本地缓存）
  event.respondWith(
    Promise.race([
      fetch(event.request, { cache: 'no-cache' }).then((response) => {
        if (response && response.status === 200 && response.type === 'basic') {
          const clone = response.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(event.request, clone));
        }
        return response;
      }),
      new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), 5000))
    ]).catch(() => caches.match(event.request, { ignoreSearch: true }))
  );
});
