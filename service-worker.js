
const CACHE_NAME = "jsdh-havirov-v1";

const APP_FILES = [
  "./",
  "./index.html",
  "./manifest.json",
  "./icon.png",
  "./icon-192.png",
  "./icon-512.png"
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

// INSTALACE
self.addEventListener("install", event => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open(CACHE_NAME);

      // Základní soubory aplikace musí být dostupné.
      await cache.addAll(APP_FILES);

      // PDF dokumenty ukládáme samostatně.
      await Promise.all(
        PDF_FILES.map(async file => {
          try {
            await cache.add(file);
          } catch (error) {
            console.warn("PDF se nepodařilo uložit:", file);
          }
        })
      );

      await self.skipWaiting();
    })()
  );
});

// AKTIVACE A MAZÁNÍ STARÝCH VERZÍ
self.addEventListener("activate", event => {
  event.waitUntil(
    (async () => {
      const keys = await caches.keys();

      await Promise.all(
        keys
          .filter(key =>
            key.startsWith("jsdh-havirov-") &&
            key !== CACHE_NAME
          )
          .map(key => caches.delete(key))
      );

      await self.clients.claim();
    })()
  );
});

// NAČÍTÁNÍ A OFFLINE REŽIM
self.addEventListener("fetch", event => {
  const request = event.request;

  if (request.method !== "GET") return;

  const url = new URL(request.url);

  // Externí stránky, Google Maps a další služby
  // necháváme načítat přímo z internetu.
  if (url.origin !== self.location.origin) return;

  // Navigace: nejdříve internet, při výpadku offline verze.
  if (request.mode === "navigate") {
    event.respondWith(
      (async () => {
        try {
          const response = await fetch(request);

          if (response.ok) {
            const cache = await caches.open(CACHE_NAME);
            await cache.put("./index.html", response.clone());
          }

          return response;
        } catch (error) {
          const cache = await caches.open(CACHE_NAME);

          return (
            await cache.match(request) ||
            await cache.match("./index.html")
          );
        }
      })()
    );

    return;
  }

  // Ostatní soubory: nejdříve mezipaměť.
  event.respondWith(
    (async () => {
      const cache = await caches.open(CACHE_NAME);
      const cached = await cache.match(request);

      if (cached) return cached;

      try {
        const response = await fetch(request);

        if (response.ok) {
          await cache.put(request, response.clone());
        }

        return response;
      } catch (error) {
        return new Response("Obsah není dostupný offline.", {
          status: 503,
          headers: {
            "Content-Type": "text/plain; charset=utf-8"
          }
        });
      }
    })()
  );
});
