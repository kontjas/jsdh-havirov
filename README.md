# JSDH Havířov – aplikace pro členy jednotky

Webová aplikace (PWA) pro členy JSDH Havířov. Běží na GitHub Pages:
**https://kontjas.github.io/jsdh-havirov/**

## Co umí
- Aktuální čas, datum a sloužící směna (A/B/C) + výhled na další dny
- **Vozidla** – CAS 20 (HKA 701), DA 12 (HKA 700), VEA Yeti (HKA 702): parametry a rozložení vybavení po schránkách, vyhledávání bez ohledu na diakritiku
- **Služby** – rozpis v Google Tabulkách
- **Mapové podklady** a **Mapa HZS** (Terinos)
- **DZP & HK** – dokumentace zdolávání požárů a havarijní karty (PDF, fungují i offline)
- **KOPIS a kontakty** – volání jedním klepnutím
- **Port.all**
- Přihlášení členů přes Firebase, offline režim, instalace na plochu, upozornění na novou verzi

## Instalace do telefonu
- **iPhone (Safari):** Sdílet → Přidat na plochu
- **Android (Chrome):** ⋮ → Instalovat aplikaci

## Úpravy obsahu
Všechen obsah je v **`data.js`** (vozidla, vybavení, havarijní karty, kontakty, odkazy, nastavení směn).

Po každé změně zvyšte `VERZE` v **`service-worker.js`** (např. `2026-12-10-2`), jinak nainstalované aplikace zůstanou na staré verzi.

Novou havarijní kartu přidáte tak, že nahrajete PDF do repozitáře, doplníte ji do `HAVARIJNI_KARTY` v `data.js` a do `PDF_FILES` v `service-worker.js`.

## Přihlašování (Firebase)
- Projekt: `jsdh-havirov-44d10`
- Členy zakládá správce ve Firebase Console → **Authentication → Users → Add user** (e-mail + heslo).
- Každý člen musí mít ve **Firestore** dokument `users/{UID}` (UID z Authentication), např. `{ "role": "clen", "jmeno": "…" }`. Bez něj ho aplikace nepustí.
- Doporučená pravidla Firestore (člen čte jen svůj profil):
  ```
  rules_version = '2';
  service cloud.firestore {
    match /databases/{database}/documents {
      match /users/{uid} {
        allow read: if request.auth != null && request.auth.uid == uid;
      }
    }
  }
  ```
- Přihlášení lze vypnout v `data.js`: `vyzadovatPrihlaseni: false`.

> ⚠️ Přihlášení chrání aplikaci, ale **ne samotné soubory v repozitáři**. Repozitář je veřejný, takže PDF i `data.js` může stáhnout kdokoli, kdo zná adresu.

## Soubory
| Soubor | Účel |
|---|---|
| `index.html` | struktura stránek |
| `styles.css` | vzhled (podporuje i tmavý režim) |
| `app.js` | logika, přihlášení, navigace |
| `data.js` | **obsah – upravujte tady** |
| `service-worker.js` | offline režim a aktualizace |
| `manifest.json` | nastavení instalace aplikace |
| `HK_*.pdf` | havarijní karty |
