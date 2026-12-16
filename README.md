# JSDH Havířov – aplikace pro členy jednotky

Webová aplikace (PWA) pro členy JSDH Havířov. Běží na GitHub Pages:
**https://kontjas.github.io/jsdh-havirov/**

## Co umí
- Aktuální čas, datum a sloužící směna (A/B/C) + výhled na další dny
- **Vozidla** – parametry a rozložení vybavení po schránkách, vyhledávání bez ohledu na diakritiku, sdílený stav techniky
- **Služby**, **Mapové podklady**, **Mapa HZS**, **Port.all**
- **DZP & HK** – dokumentace zdolávání požárů a havarijní karty (PDF zobrazené přímo v aplikaci, fungují i offline)
- **KOPIS a kontakty** – volání jedním klepnutím
- Přihlášení členů přes Firebase, offline režim, instalace na plochu, upozornění na novou verzi

## Kde je obsah – a proč není v repozitáři
Repozitář obsahuje **jen kód**. Veškerý obsah je ve Firebase a dostane se k němu jen přihlášený člen:

| Co | Kde | Kdo čte | Kdo mění |
|---|---|---|---|
| Vozidla, vybavení, kontakty, odkazy, seznam karet | Firestore `obsah/aplikace` | člen | admin |
| PDF havarijních karet | Storage `havarijni-karty/` | člen | admin |
| Stav techniky | Firestore `vozidla/{id}` | člen | člen |

Po přihlášení si aplikace obsah i všechny karty uloží do telefonu, takže fungují i bez signálu. Po odhlášení se ze zařízení smažou.

**Do repozitáře nikdy nenahrávejte PDF karet ani soubor s obsahem.** Cokoli je v repozitáři, je veřejně na internetu.

## Úpravy obsahu (admin)
V aplikaci dlaždice **🗂️ Správa obsahu**:
- **Vozidla, vybavení, kontakty, odkazy:** *Stáhnout obsah (JSON)* → upravit v textovém editoru → *Nahrát obsah z JSON*. Změna se všem projeví hned.
- **Havarijní karty:** formulář *Přidat / upravit havarijní kartu* (název, kód, PDF). U existující karty jde nahrát nové PDF nebo ji smazat.

Úprava obsahu **nevyžaduje** změnu kódu ani zvýšení verze.

## Úpravy kódu
Po každé změně kódu zvyšte `VERZE` v **`service-worker.js`** (např. `2026-12-16-2`), jinak nainstalované aplikace zůstanou na staré verzi.

## Přihlašování a správa členů (Firebase)
- Projekt: `jsdh-havirov-44d10` (tarif Blaze kvůli Storage)
- **Nového člena přidá správce přímo v aplikaci:** dlaždice **👥 Správa členů** → e-mail, jméno, role → *Přidat člena*.
  Účet se založí s náhodným heslem a člen dostane e-mail s odkazem, kde si nastaví vlastní heslo.
- Každý člen má ve **Firestore** dokument `users/{UID}`: `{ email, jmeno, role: "member" | "admin" }`. Bez něj ho aplikace nepustí.
- Pravidla: `firestore.rules` (Firestore → Rules) a `storage.rules` (Storage → Rules).
- `cors.json` – povolení, aby aplikace mohla stahovat PDF ze Storage (nastavuje se jednou přes Cloud Shell).

## Soubory
| Soubor | Účel |
|---|---|
| `index.html` | struktura stránek |
| `styles.css` | vzhled (podporuje i tmavý režim) |
| `app.js` | logika, přihlášení, načítání obsahu z Firebase, zobrazení PDF |
| `data.js` | jen nastavení směn (nic citlivého) |
| `service-worker.js` | offline režim a aktualizace |
| `manifest.json` | nastavení instalace aplikace |
| `firestore.rules`, `storage.rules`, `cors.json` | nastavení Firebase |
