// =====================================================================
//  JSDH Havířov – service worker (offline režim + aktualizace)
//  Při každé změně aplikace zvyšte VERZE, uživatelům se nabídne aktualizace.
//
//  Havarijní karty a obsah tu NEJSOU – stahuje je až přihlášený člen
//  z Firebase a ukládá si je do zařízení (viz app.js).
// =====================================================================
const VERZE = "2026-12-16-11";
const CACHE_NAME = "jsdh-havirov-" + VERZE;
const RUNTIME_CACHE = "jsdh-havirov-runtime";

const APP_FILES = [
  "./",
  "./index.html",
  "./styles.css",
  "./app.js",
  "./data.js",
  "./manifest.json",
  "./icon.png",
  "./icon-192.png",
  "./icon-512.png",
  "./icon-maskable-512.png",
  "./dychaci-pristroj.svg"
];

// Knihovny Firebase (přihlášení) a PDF.js (zobrazení karet) – verzované soubory,
// ukládáme je, aby aplikace šla otevřít i offline
const RUNTIME_LIBS = [
  { host: "www.gstatic.com", path: "/firebasejs/" },
  { host: "cdn.jsdelivr.net", path: "/npm/pdfjs-dist@" }
];

self.addEventListener("install", event => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE_NAME);
    await cache.addAll(APP_FILES.map(u => new Request(u, { cache: "reload" })));
  })());
});

self.addEventListener("message", event => {
  if (event.data === "SKIP_WAITING") self.skipWaiting();
});

self.addEventListener("activate", event => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(keys
      .filter(k => k.startsWith("jsdh-havirov-") && k !== CACHE_NAME && k !== RUNTIME_CACHE)
      .map(k => caches.delete(k)));
    await self.clients.claim();
  })());
});

// ---- Oznámení (Firebase Cloud Messaging posílá jen data, zobrazíme je sami)
self.addEventListener("push", event => {
  let p = {};
  try { p = event.data ? event.data.json() : {}; } catch { p = {}; }
  const d = p.data || {};
  const n = p.notification || {};
  const title = d.title || n.title || "JSDH Havířov";
  event.waitUntil(self.registration.showNotification(title, {
    body: d.body || n.body || "",
    icon: "./icon-192.png",
    badge: "./icon-192.png",
    tag: d.tag || undefined,
    renotify: !!d.tag && d.renotify === "1",
    data: { url: d.url || "./" }
  }));
});

self.addEventListener("notificationclick", event => {
  event.notification.close();
  const url = new URL((event.notification.data && event.notification.data.url) || "./", self.registration.scope).href;
  event.waitUntil((async () => {
    const okna = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    const okno = okna.find(c => c.url.startsWith(self.registration.scope));
    if (okno) {
      okno.postMessage({ typ: "otevrit", url });
      return okno.focus();
    }
    return self.clients.openWindow(url);
  })());
});

self.addEventListener("fetch", event => {
  const req = event.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);

  // Knihovny: nejdřív mezipaměť (soubory jsou verzované, nemění se)
  if (RUNTIME_LIBS.some(l => url.hostname === l.host && url.pathname.startsWith(l.path))) {
    event.respondWith((async () => {
      const cache = await caches.open(RUNTIME_CACHE);
      const hit = await cache.match(req);
      if (hit) return hit;
      const res = await fetch(req);
      if (res.ok) cache.put(req, res.clone());
      return res;
    })());
    return;
  }

  // Ostatní cizí weby (mapy, Port.all, Google…) jdou přímo na internet
  if (url.origin !== self.location.origin) return;

  // Stránka aplikace: nejdřív internet, offline uložená verze
  if (req.mode === "navigate") {
    event.respondWith((async () => {
      try {
        return await fetch(req);
      } catch {
        const cache = await caches.open(CACHE_NAME);
        return (await cache.match("./index.html")) || (await cache.match("./"));
      }
    })());
    return;
  }

  // Soubory aplikace a PDF: z mezipaměti, jinak z internetu (a uložit)
  event.respondWith((async () => {
    const cache = await caches.open(CACHE_NAME);
    const hit = await cache.match(req, { ignoreSearch: true });
    if (hit) return hit;
    try {
      const res = await fetch(req);
      if (res.ok) cache.put(req, res.clone());
      return res;
    } catch {
      return new Response("Obsah není dostupný offline.", {
        status: 503,
        headers: { "Content-Type": "text/plain; charset=utf-8" }
      });
    }
  })());
});
