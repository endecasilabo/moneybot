// Network-first for same-origin GETs, cache as the offline fallback.
// /api/* is never cached: it is per-user BigQuery data behind IAP.
// ponytail: no size cap or LRU eviction. Ceiling is the handful of hashed bundles per release; the version bump clears old ones.
const CACHE = "moneybot-shell-v1";

self.addEventListener("install", () => self.skipWaiting());

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", (event) => {
  const url = new URL(event.request.url);
  if (event.request.method !== "GET" || url.origin !== self.location.origin || url.pathname.startsWith("/api/")) return;

  event.respondWith(
    fetch(event.request)
      .then((response) => {
        if (response.ok) caches.open(CACHE).then((cache) => cache.put(event.request, response.clone()));
        return response;
      })
      .catch(() =>
        caches.match(event.request).then(
          (hit) => hit || (event.request.mode === "navigate" ? caches.match("/") : Response.error())
        )
      )
  );
});
