// OpenTicker service worker: makes the app installable and shows an offline page when
// there's no connection. It never caches API calls (prices, alerts, accounts): those
// always go to the server. Built files under /assets/ have hashed names, so they're safe
// to keep; the page itself is always fetched fresh, so updates show up immediately.

const CACHE = 'openticker-v1';
const SHELL = ['/offline.html', '/icons/icon-192.png', '/favicon.svg'];

self.addEventListener('install', (event) => {
    event.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (event) => {
    event.waitUntil(
        caches
            .keys()
            .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
            .then(() => self.clients.claim()),
    );
});

self.addEventListener('fetch', (event) => {
    const req = event.request;
    if (req.method !== 'GET') return;
    const url = new URL(req.url);
    if (url.origin !== self.location.origin || url.pathname.startsWith('/api/')) return;

    if (req.mode === 'navigate') {
        // The page: always from the network; the offline page when there is none.
        event.respondWith(fetch(req).catch(() => caches.match('/offline.html')));
        return;
    }
    if (url.pathname.startsWith('/assets/')) {
        // Hashed build files never change: cache first, keep what we fetch.
        event.respondWith(
            caches.match(req).then(
                (hit) =>
                    hit ||
                    fetch(req).then((res) => {
                        if (res.ok) {
                            const copy = res.clone();
                            caches.open(CACHE).then((c) => c.put(req, copy));
                        }
                        return res;
                    }),
            ),
        );
    }
});
