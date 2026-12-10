// =====================================================================
//  JSDH Havířov – service worker (offline režim + aktualizace)
//  Při každé změně aplikace zvyšte VERZE, uživatelům se nabídne aktualizace.
// =====================================================================
const VERZE = "2026-12-10-3";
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
  "./icon-maskable-512.png"
];

const PDF_FILES = [
  "./HK_BOCH1.pdf",
  "./HK_KBHA.pdf",
  "./HK_MHCP.pdf",
  "./HK_MKHA.pdf",
  "./HK_PRI.pdf",
  "./HK_ZSCT.pdf",
  "./HK_ZSHA.pdf",
  "./HK_ZSOR.pdf"
];

// Knihovny Firebase (přihlášení) – ukládáme, aby aplikace šla otevřít i offline
const RUNTIME_HOSTS = ["www.gstatic.com"];

self.addEventListener("install", event => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE_NAME);
    await cache.addAll(APP_FILES.map(u => new Request(u, { cache: "reload" })));
    await Promise.all(PDF_FILES.map(f =>
      cache.add(new Request(f, { cache: "reload" })).catch(() => console.warn("PDF nelze uložit:", f))
    ));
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

self.addEventListener("fetch", event => {
  const req = event.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);

  // Firebase knihovny: nejdřív mezipaměť (soubory jsou verzované, nemění se)
  if (RUNTIME_HOSTS.includes(url.hostname) && url.pathname.startsWith("/firebasejs/")) {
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
