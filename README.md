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

## Přihlašování a správa členů (Firebase)
- Projekt: `jsdh-havirov-44d10`
- **Nového člena přidá správce přímo v aplikaci:** dlaždice **👥 Správa členů** (vidí ji jen role `admin`) → e-mail, jméno, role → *Přidat člena*.
  Účet se založí s náhodným heslem a člen dostane e-mail s odkazem, kde si nastaví vlastní heslo.
- Ve Správě členů lze také měnit roli, znovu poslat odkaz na heslo a odebrat přístup.
- Každý člen má ve **Firestore** dokument `users/{UID}`: `{ email, jmeno, role: "member" | "admin" }`. Bez něj ho aplikace nepustí.
- Pravidla Firestore jsou v souboru `firestore.rules` (člen čte jen svůj profil, správce spravuje všechny).
- Zapomenuté heslo: v aplikaci zadat e-mail → *Zapomenuté heslo*.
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
