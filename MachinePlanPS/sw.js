var CACHE_NAME = 'ps-harvester-pwa-v18';

// Critical files: if any of these fail, reject install so existing cache remains intact
var CRITICAL_ASSETS = [
  './index.html',
  './manifest.json',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './assets/app.css',
  './assets/outdoor.css',
  './assets/daily.css',
  './assets/daily.js',
  './assets/outplan.css',
  './assets/outplan.js'
];

// Secondary assets: cached individually; failures warn but do not block install
var OPTIONAL_ASSETS = [
  './',
  './icon.svg',
  './icons/icon-maskable-512.png',
  './icons/apple-touch-icon-180.png',
  './icons/favicon-32.png',
  './icons/icon-monochrome-512.png',
  './assets/fonts/Sarabun-400-thai.woff2',
  './assets/fonts/Sarabun-400-latin.woff2',
  './assets/fonts/Sarabun-600-thai.woff2',
  './assets/fonts/Sarabun-600-latin.woff2',
  './assets/fonts/Sarabun-700-thai.woff2',
  './assets/fonts/Sarabun-700-latin.woff2',
  './assets/fonts/Sarabun-800-thai.woff2',
  './assets/fonts/Sarabun-800-latin.woff2',
  './vendor/leaflet/leaflet.css',
  './vendor/leaflet/leaflet.js',
  './data/plans_target.js',
  './data/plans_all.js',
  './data/plans_group_summary.js',
  './data/tons_by_cutter.json',
  './data/cutter_id_map.json',
  './data/plot_fees.json',
  './data/outplan_snapshot.json'
];

function cacheSingle(cache, assetUrl) {
  return fetch(new Request(assetUrl, { cache: 'reload' })).then(function (resp) {
    if (!resp || !resp.ok) {
      throw new Error('HTTP ' + (resp ? resp.status : 'ERR') + ' for ' + assetUrl);
    }
    return cache.put(assetUrl, resp);
  });
}

self.addEventListener('install', function (event) {
  event.waitUntil(
    caches.open(CACHE_NAME).then(function (cache) {
      return Promise.all(
        CRITICAL_ASSETS.map(function (assetUrl) {
          return cacheSingle(cache, assetUrl);
        })
      ).then(function () {
        return Promise.all(
          OPTIONAL_ASSETS.map(function (assetUrl) {
            return cacheSingle(cache, assetUrl).catch(function (err) {
              console.warn('[SW v18] Optional asset skipped:', assetUrl, err && err.message ? err.message : err);
            });
          })
        );
      });
    }).then(function () {
      return self.skipWaiting();
    })
  );
});

self.addEventListener('activate', function (event) {
  event.waitUntil(
    caches.keys().then(function (keys) {
      return Promise.all(
        keys.filter(function (k) { return k !== CACHE_NAME; }).map(function (k) {
          return caches.delete(k);
        })
      );
    }).then(function () {
      return self.clients.claim();
    })
  );
});

self.addEventListener('fetch', function (event) {
  if (event.request.method !== 'GET') return;

  var url = new URL(event.request.url);
  if (url.pathname.indexOf('/.netlify/functions/') === 0) return;
  if (url.origin !== location.origin) return;

  // Network-First for HTML navigation with offline fallback to ./index.html
  if (event.request.mode === 'navigate' || url.pathname === '/' || url.pathname.slice(-11) === '/index.html') {
    event.respondWith(
      fetch(event.request).then(function (resp) {
        if (resp && resp.ok) {
          var clone = resp.clone();
          caches.open(CACHE_NAME).then(function (cache) {
            cache.put('./index.html', clone);
          });
        }
        return resp;
      }).catch(function () {
        return caches.match(event.request).then(function (r) {
          return r || caches.match('./index.html');
        });
      })
    );
    return;
  }

  // Network-First for data/ files (plans_all.js, plans_target.js, plot_fees.json, etc.) so stale caches never hide farmer names/fees
  var hasBust = url.searchParams && (url.searchParams.has('_t') || url.searchParams.has('v'));
  var cacheKey = hasBust ? (url.origin + url.pathname) : event.request;
  if (url.pathname.indexOf('/data/') !== -1) {
    event.respondWith(
      fetch(event.request).then(function (resp) {
        if (resp && resp.ok) {
          var clone = resp.clone();
          caches.open(CACHE_NAME).then(function (cache) {
            cache.put(cacheKey, clone);
          });
        }
        return resp;
      }).catch(function () {
        return caches.match(cacheKey, { ignoreSearch: true });
      })
    );
    return;
  }

  // Stale-While-Revalidate for local static assets
  event.respondWith(
    caches.match(cacheKey, { ignoreSearch: hasBust }).then(function (cached) {
      var networkFetch = fetch(event.request).then(function (resp) {
        if (resp && resp.ok) {
          var clone = resp.clone();
          caches.open(CACHE_NAME).then(function (cache) {
            cache.put(cacheKey, clone);
          });
        }
        return resp;
      }).catch(function () {
        return cached;
      });
      return cached || networkFetch;
    })
  );
});
