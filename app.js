// =====================================================================
//  JSDH Havířov – logika aplikace
//  Obsah (vozidla, karty, odkazy, kontakty) je ve Firebase
//  (Firestore: obsah/aplikace, Storage: havarijni-karty/) a načte se
//  až po přihlášení člena. V kódu ani v repozitáři není.
// =====================================================================

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

const MEMBER_KEY = "jsdh_member";
const OBSAH_KEY = "jsdh_obsah";
const HK_CACHE = "jsdh-soukrome-hk";       // stažené PDF (jen v zařízení přihlášeného člena)
const HK_PATH = "havarijni-karty/";        // složka ve Firebase Storage
const PDFJS = "https://cdn.jsdelivr.net/npm/pdfjs-dist@4.10.38/build";

const state = {
  user: null,          // { uid, email, role }
  authReady: false,
  installEvent: null
};

// ---------------------------------------------------------------------
// Pomocné funkce
// ---------------------------------------------------------------------
function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

function foldChar(ch) {
  return ch.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase();
}

function fold(text) {
  return [...String(text)].map(foldChar).join("");
}

// Zvýrazní výskyty hledaného textu (bez ohledu na diakritiku a velikost písmen)
function highlight(text, query) {
  const q = fold(query.trim());
  if (!q) return escapeHtml(text);

  const chars = [...String(text)];
  let folded = "";
  const map = []; // index ve "folded" -> index v původním textu
  chars.forEach((ch, i) => {
    const f = foldChar(ch);
    for (let k = 0; k < f.length; k++) map.push(i);
    folded += f;
  });

  let out = "";
  let last = 0;
  let pos = folded.indexOf(q);
  while (pos !== -1) {
    const start = map[pos];
    const end = map[pos + q.length - 1] + 1;
    if (start >= last) {
      out += escapeHtml(chars.slice(last, start).join(""));
      out += "<mark>" + escapeHtml(chars.slice(start, end).join("")) + "</mark>";
      last = end;
    }
    pos = folded.indexOf(q, pos + q.length);
  }
  out += escapeHtml(chars.slice(last).join(""));
  return out;
}

function toast(msg, ms = 2600) {
  const t = $("#toast");
  t.textContent = msg;
  t.hidden = false;
  clearTimeout(toast._t);
  toast._t = setTimeout(() => (t.hidden = true), ms);
}

function openExternal(url) {
  if (!url) { toast("Odkaz zatím není nastaven."); return; }
  window.open(url, "_blank", "noopener");
}

// ---------------------------------------------------------------------
// Obsah aplikace (Firestore dokument obsah/aplikace)
// ---------------------------------------------------------------------
function normalizeObsah(d) {
  d = d || {};
  const arr = x => (Array.isArray(x) ? x : []);
  return {
    odkazy: d.odkazy && typeof d.odkazy === "object" ? d.odkazy : {},
    kontakty: arr(d.kontakty),
    havarijniKarty: arr(d.havarijniKarty).filter(k => k && k.soubor),
    vozidla: arr(d.vozidla).filter(v => v && v.id).map(v => ({
      ...v,
      // Firestore neumí pole v poli → parametry ukládáme jako { ikona, text }
      parametry: arr(v.parametry).map(p => (Array.isArray(p) ? { ikona: p[0] || "", text: p[1] || "" } : p)),
      sekce: arr(v.sekce).map(s => ({ nazev: s.nazev || "", veci: arr(s.veci) }))
    })),
    zmeneno: d.zmeneno && d.zmeneno.toMillis ? d.zmeneno.toMillis() : (typeof d.zmeneno === "number" ? d.zmeneno : null),
    zmenil: d.zmenil || ""
  };
}

function loadCachedObsah() {
  try {
    const c = JSON.parse(localStorage.getItem(OBSAH_KEY));
    return c ? { data: normalizeObsah(c), ok: true } : { data: normalizeObsah(), ok: false };
  } catch { return { data: normalizeObsah(), ok: false }; }
}

const cachedObsah = loadCachedObsah();
let obsah = cachedObsah.data;
let obsahNacten = cachedObsah.ok;  // máme obsah (z Firebase nebo z mezipaměti)?
let obsahUnsub = null;

function subscribeObsah() {
  if (obsahUnsub || !state.user || !fb) return;
  const { fsMod, db } = fb;
  obsahUnsub = fsMod.onSnapshot(fsMod.doc(db, "obsah", "aplikace"), snap => {
    obsah = normalizeObsah(snap.exists() ? snap.data() : null);
    obsahNacten = true;
    localStorage.setItem(OBSAH_KEY, JSON.stringify(obsah));
    renderObsah();
    prefetchHK();
  }, err => {
    console.warn("Obsah nelze načíst:", err);
    if (!obsahNacten) { obsahNacten = true; renderObsah(); }
  });
}

function unsubscribeObsah() {
  if (obsahUnsub) { obsahUnsub(); obsahUnsub = null; }
  obsah = normalizeObsah();
  obsahNacten = false;
  hkStav = {};
  localStorage.removeItem(OBSAH_KEY);
  if ("caches" in window) caches.delete(HK_CACHE).catch(() => {});
}

// Překreslí vše, co závisí na obsahu (bez resetu rozepsaného hledání)
function renderObsah() {
  renderVehicleList();
  renderFleet();
  renderContacts();
  $("#hkCount").textContent = `${obsah.havarijniKarty.length} karet`;
  const active = ($(".view.active") || {}).dataset?.view;
  if (active === "hk") renderHK($("#hkSearch").value);
  if (active === "vozidlo" && currentVehicle) {
    const v = obsah.vozidla.find(x => x.id === currentVehicle.id);
    if (v && !currentVehicle.nazev) renderVehicle(v.id); // dorazil obsah, na který se čekalo
    else if (v) { currentVehicle = v; renderVehicleParams(); renderSections($("#vehicleSearch").value); }
  }
  if (active === "obsah") renderObsahAdmin();
  if (active) fillFrames(active);
}

// ---------------------------------------------------------------------
// Havarijní karty – PDF z Firebase Storage, uložené v zařízení pro offline
// ---------------------------------------------------------------------
let hkStav = {}; // soubor -> "ok" | "stahuji" | "chyba"
let hkPrefetching = false;
let hkZnovu = false;     // během stahování přišel nový obsah → projít znovu

function hkKey(k) {
  return new URL(`./hk/${encodeURIComponent(k.soubor)}?v=${k.verze || 0}`, location.href).href;
}

async function hkFromCache(k) {
  if (!("caches" in window)) return null;
  const c = await caches.open(HK_CACHE);
  const r = await c.match(hkKey(k));
  return r ? r.blob() : null;
}

async function hkDownload(k) {
  if (!fb) throw new Error("offline");
  const { stMod, storage } = fb;
  const blob = await stMod.getBlob(stMod.ref(storage, HK_PATH + k.soubor));
  if ("caches" in window) {
    const c = await caches.open(HK_CACHE);
    await c.put(hkKey(k), new Response(blob, { headers: { "Content-Type": "application/pdf" } }));
  }
  hkStav[k.soubor] = "ok";
  return blob;
}

// Po přihlášení stáhne všechny karty, aby fungovaly i bez signálu
async function prefetchHK() {
  if (!state.user || !("caches" in window)) return;
  if (hkPrefetching) { hkZnovu = true; return; }
  hkPrefetching = true;
  try {
    const c = await caches.open(HK_CACHE);
    // staré verze mazat jen se spojením s Firebase (ať offline nepřijdeme o karty)
    if (fb && obsahUnsub) {
      const wanted = new Set(obsah.havarijniKarty.map(hkKey));
      for (const req of await c.keys()) if (!wanted.has(req.url)) await c.delete(req);
    }
    for (const k of obsah.havarijniKarty) {
      if (!state.user) break; // mezitím odhlášen
      if (await c.match(hkKey(k))) { hkStav[k.soubor] = "ok"; continue; }
      if (!navigator.onLine || !fb) continue;
      try { hkStav[k.soubor] = "stahuji"; await hkDownload(k); }
      catch (err) { hkStav[k.soubor] = "chyba"; console.warn("Kartu nelze stáhnout:", k.soubor, err); }
    }
    // knihovna pro zobrazení PDF – ať je v mezipaměti i offline
    if (navigator.onLine) await loadPdfjs().catch(() => {});
  } finally {
    hkPrefetching = false;
    if (hkZnovu) { hkZnovu = false; prefetchHK(); }
    const active = ($(".view.active") || {}).dataset?.view;
    if (active === "hk") renderHK($("#hkSearch").value);
    if (active === "obsah") renderObsahAdmin();
  }
}

let pdfjs = null;
async function loadPdfjs() {
  if (!pdfjs) {
    const mod = await import(`${PDFJS}/pdf.min.mjs`);
    mod.GlobalWorkerOptions.workerSrc = `${PDFJS}/pdf.worker.min.mjs`;
    pdfjs = mod;
  }
  return pdfjs;
}

let pdfBlobUrl = null;
let pdfRenderId = 0;

async function renderKarta(soubor) {
  const renderId = ++pdfRenderId;
  const pages = $("#pdfPages");
  const msg = $("#pdfMsg");
  pages.innerHTML = `<div class="center-box"><div class="spinner"></div><p>Načítání karty…</p></div>`;
  msg.hidden = true;
  $("#btnPdfOpen").hidden = true;
  if (pdfBlobUrl) { URL.revokeObjectURL(pdfBlobUrl); pdfBlobUrl = null; }

  const k = obsah.havarijniKarty.find(x => x.soubor === soubor);
  if (!k) {
    pages.innerHTML = "";
    msg.hidden = false;
    msg.textContent = obsahNacten ? "Karta nenalezena." : "Načítání…";
    return;
  }
  setTitle(k.nazev);

  try {
    let blob = await hkFromCache(k);
    if (!blob) {
      if (!navigator.onLine || !fb) throw Object.assign(new Error(), { code: "offline" });
      blob = await hkDownload(k);
    }
    if (renderId !== pdfRenderId) return;
    pdfBlobUrl = URL.createObjectURL(blob);
    $("#btnPdfOpen").hidden = false;

    const lib = await loadPdfjs();
    const doc = await lib.getDocument({ data: new Uint8Array(await blob.arrayBuffer()) }).promise;
    if (renderId !== pdfRenderId) return;
    pages.innerHTML = "";
    const width = Math.min(pages.clientWidth || 800, 1100);
    const ratio = Math.min(window.devicePixelRatio || 1, 2);
    for (let i = 1; i <= doc.numPages; i++) {
      const page = await doc.getPage(i);
      if (renderId !== pdfRenderId) return;
      const base = page.getViewport({ scale: 1 });
      const vp = page.getViewport({ scale: (width / base.width) * ratio });
      const canvas = document.createElement("canvas");
      canvas.width = vp.width;
      canvas.height = vp.height;
      canvas.setAttribute("aria-label", `Strana ${i}`);
      pages.appendChild(canvas);
      await page.render({ canvasContext: canvas.getContext("2d"), viewport: vp }).promise;
    }
  } catch (err) {
    console.error(err);
    if (renderId !== pdfRenderId) return;
    pages.innerHTML = "";
    msg.hidden = false;
    msg.textContent = err.code === "offline"
      ? "Karta není uložená v tomto zařízení a jste offline. Otevřete ji, až budete mít signál."
      : err.code === "storage/unauthorized"
      ? "Nemáte oprávnění zobrazit tuto kartu."
      : err.code === "storage/object-not-found"
        ? "Soubor karty zatím není nahraný. Kontaktujte správce."
        : "Kartu se nepodařilo zobrazit. " + (err.message || "");
    // když selže jen zobrazení, ale PDF máme, nabídneme otevření
    $("#btnPdfOpen").hidden = !pdfBlobUrl;
  }
}

// ---------------------------------------------------------------------
// Čas a směny
// ---------------------------------------------------------------------
function shiftFor(date) {
  const { poradi, referencniDen, hodinaStridani } = NASTAVENI.smeny;
  const d = new Date(date.getTime() - hodinaStridani * 3600 * 1000);
  const [ry, rm, rd] = referencniDen.split("-").map(Number);
  const dayUtc = Date.UTC(d.getFullYear(), d.getMonth(), d.getDate());
  const refUtc = Date.UTC(ry, rm - 1, rd);
  const diff = Math.round((dayUtc - refUtc) / 86400000);
  const n = poradi.length;
  return poradi[((diff % n) + n) % n];
}

function updateClock() {
  const now = new Date();
  $("#infoTime").textContent = now.toLocaleTimeString("cs-CZ");
  $("#infoDate").textContent = now.toLocaleDateString("cs-CZ", { weekday: "long", day: "numeric", month: "long", year: "numeric" });
  $("#infoShift").textContent = "Směna " + shiftFor(now);

  const next = [];
  for (let i = 1; i <= 3; i++) {
    const d = new Date(now.getTime() + i * 86400000);
    next.push(`${d.toLocaleDateString("cs-CZ", { weekday: "short", day: "numeric", month: "numeric" })}: ${shiftFor(d)}`);
  }
  $("#infoNext").textContent = "Další dny – " + next.join(" · ");
}

// ---------------------------------------------------------------------
// Vozidla
// ---------------------------------------------------------------------
// ---------- Stav techniky (sdílený přes Firestore, kolekce "vozidla") ----------
const STAVY = {
  pohotovost: "V POHOTOVOSTI",
  omezeni: "OMEZENÍ PROVOZU",
  mimo: "MIMO PROVOZ"
};
const STATUS_KEY = "jsdh_stav_techniky";
let statuses = loadCachedStatuses();
let statusUnsub = null;

function loadCachedStatuses() {
  try { return JSON.parse(localStorage.getItem(STATUS_KEY)) || {}; } catch { return {}; }
}

// Zobrazit stav lze i offline (z poslední uložené verze), měnit jen online s Firebase
function statusesEnabled() {
  return !!state.user;
}

function formatWhen(ms) {
  if (!ms) return "";
  return new Date(ms).toLocaleString("cs-CZ", { day: "numeric", month: "numeric", hour: "2-digit", minute: "2-digit" });
}

function subscribeStatuses() {
  if (statusUnsub || !statusesEnabled() || !fb) return;
  const { fsMod, db } = fb;
  statusUnsub = fsMod.onSnapshot(fsMod.collection(db, "vozidla"), snap => {
    const next = {};
    snap.forEach(d => {
      const x = d.data();
      next[d.id] = {
        stav: x.stav,
        poznamka: x.poznamka || "",
        zmenil: x.zmenilJmeno || x.zmenil || "",
        zmeneno: x.zmeneno && x.zmeneno.toMillis ? x.zmeneno.toMillis() : null
      };
    });
    statuses = next;
    localStorage.setItem(STATUS_KEY, JSON.stringify(statuses));
    renderStatuses();
  }, err => console.warn("Stav techniky nelze načíst:", err));
}

function unsubscribeStatuses() {
  if (statusUnsub) { statusUnsub(); statusUnsub = null; }
  statuses = {};
  localStorage.removeItem(STATUS_KEY);
}

function renderStatuses() {
  renderVehicleList();
  renderFleet();
  // nepřepisovat rozepsanou změnu stavu
  if (currentVehicle && $("#statusForm").hidden) renderStatusCard();
}

function statusHtml(id, withNote) {
  const s = statuses[id];
  if (!s || !STAVY[s.stav]) return `<span class="row-status"><span class="dot"></span>Stav neuveden</span>`;
  const note = withNote && s.poznamka ? ` <em>– ${escapeHtml(s.poznamka.split("\n")[0].slice(0, 60))}</em>` : "";
  return `<span class="row-status"><span class="dot dot-${s.stav}"></span>${STAVY[s.stav]}${note}</span>`;
}

function renderFleet() {
  const el = $("#fleetStatus");
  if (!statusesEnabled() || !obsah.vozidla.length) { el.hidden = true; return; }
  el.hidden = false;
  el.innerHTML = obsah.vozidla.map(v => {
    const s = statuses[v.id];
    const cls = s && STAVY[s.stav] ? `dot-${s.stav}` : "";
    const title = s && STAVY[s.stav] ? STAVY[s.stav] : "Stav neuveden";
    return `<span class="fleet-item" title="${escapeHtml(title)}"><span class="dot ${cls}"></span>${escapeHtml(v.oznaceni)}</span>`;
  }).join("");
}

function renderStatusCard() {
  const card = $("#statusCard");
  const v = currentVehicle;
  if (!v || !statusesEnabled()) { card.hidden = true; return; }
  card.hidden = false;
  const s = statuses[v.id];
  const stav = s && STAVY[s.stav] ? s.stav : null;
  card.className = "status-card" + (stav ? " st-" + stav : "");
  $("#statusDot").className = "dot" + (stav ? " dot-" + stav : "");
  $("#statusLabel").textContent = stav ? STAVY[stav] : "Stav neuveden";
  $("#statusNote").textContent = stav && stav !== "pohotovost" ? (s.poznamka || "") : "";
  $("#statusMeta").textContent = s && s.zmeneno ? `Změnil ${s.zmenil} · ${formatWhen(s.zmeneno)}` : "";
  $("#btnStatusEdit").hidden = !fb;
  $(".status-view").hidden = false;
  $("#statusForm").hidden = true;
}

function updateStatusNoteField() {
  const val = ($("#statusForm").querySelector("input[name=stav]:checked") || {}).value;
  $("#statusNoteWrap").hidden = !(val === "omezeni" || val === "mimo");
  $("#statusNoteTitle").textContent = val === "omezeni" ? "Co je s vozidlem? (povinné)" : "Důvod (nepovinné)";
}

function openStatusEditor() {
  const s = statuses[currentVehicle.id] || {};
  $$("#statusForm input[name=stav]").forEach(r => (r.checked = r.value === s.stav));
  $("#statusNoteInput").value = s.stav && s.stav !== "pohotovost" ? (s.poznamka || "") : "";
  $("#statusError").textContent = "";
  updateStatusNoteField();
  $(".status-view").hidden = true;
  $("#statusForm").hidden = false;
}

async function saveStatus(e) {
  e.preventDefault();
  if (blokNahled()) return;
  const checked = $("#statusForm").querySelector("input[name=stav]:checked");
  const err = $("#statusError");
  err.textContent = "";
  if (!checked) { err.textContent = "Vyberte stav vozidla."; return; }
  const stav = checked.value;
  const poznamka = stav === "pohotovost" ? "" : $("#statusNoteInput").value.trim();
  if (stav === "omezeni" && !poznamka) { err.textContent = "U omezení provozu napište, co je s vozidlem."; return; }

  const btn = $("#btnStatusSave");
  btn.disabled = true;
  btn.textContent = "Ukládám…";
  try {
    const { fsMod, db } = fb;
    await fsMod.setDoc(fsMod.doc(db, "vozidla", currentVehicle.id), {
      stav, poznamka,
      zmenil: fb.auth.currentUser.email,
      zmenilJmeno: state.user.jmeno || state.user.email,
      zmeneno: fsMod.serverTimestamp()
    });
    toast(`Stav ${currentVehicle.oznaceni}: ${STAVY[stav]}`);
    renderStatusCard();
  } catch (ex) {
    console.error(ex);
    err.textContent = ex.code === "permission-denied"
      ? "Nemáte oprávnění měnit stav techniky."
      : "Uložení se nezdařilo: " + (ex.code || ex.message);
  } finally {
    btn.disabled = false;
    btn.textContent = "Uložit stav";
  }
}

function renderVehicleList() {
  const showStatus = statusesEnabled();
  emptyState("#vehicleListEmpty", obsah.vozidla.length, "Seznam vozidel zatím není nahraný. Správce ho doplní ve Správě obsahu.");
  $("#vehicleList").innerHTML = obsah.vozidla.map(v => {
    const count = v.sekce.reduce((a, s) => a + s.veci.length, 0);
    return `
      <a class="row" href="#vozidlo/${encodeURIComponent(v.id)}">
        <span class="row-ico">${escapeHtml(v.ikona || "🚒")}</span>
        <span>${escapeHtml(v.nazev)}<small>${escapeHtml(v.oznaceni)}${count ? ` · ${count} položek` : " · vybavení se doplňuje"}</small>${showStatus ? statusHtml(v.id, true) : ""}</span>
        <span class="row-arrow">›</span>
      </a>`;
  }).join("");
}

let currentVehicle = null;

function renderVehicle(id) {
  const v = obsah.vozidla.find(x => x.id === id);
  if (!v) {
    if (obsahNacten) { location.hash = "#vozidla"; return; }
    currentVehicle = { id, nazev: "", oznaceni: "", parametry: [], sekce: [] }; // dorazí s obsahem
    $("#vehicleSections").innerHTML = `<div class="center-box"><div class="spinner"></div></div>`;
    return;
  }
  currentVehicle = v;
  setTitle(`${v.nazev} – ${v.oznaceni}`);
  renderStatusCard();
  renderVehicleParams();

  const search = $("#vehicleSearch");
  search.value = "";
  const hasItems = v.sekce.length > 0;
  search.parentElement.hidden = !hasItems;
  $(".sections-actions").hidden = !hasItems;
  $("#vehicleEmpty").hidden = hasItems;
  $("#vehicleEmpty").textContent = "Seznam vybavení tohoto vozidla zatím není doplněn.";

  renderSections("");
}

function renderVehicleParams() {
  $("#vehicleParams").innerHTML = currentVehicle.parametry
    .map(p => `<div><b>${escapeHtml(p.ikona || "")}</b>${escapeHtml(p.text || "")}</div>`).join("");
}

function emptyState(sel, count, text) {
  const el = $(sel);
  el.hidden = count > 0;
  el.textContent = obsahNacten ? text : "Načítání obsahu…";
}

function renderSections(query) {
  const v = currentVehicle;
  if (!v) return;
  const q = fold(query.trim());
  let total = 0;

  const html = v.sekce.map((s, i) => {
    const sectionMatch = q && fold(s.nazev).includes(q);
    const items = q && !sectionMatch ? s.veci.filter(x => fold(x).includes(q)) : s.veci;
    if (q && !items.length) return "";
    total += items.length;
    return `
      <div class="section${q ? " open" : ""}" data-i="${i}">
        <button class="section-header" type="button">
          <span class="chev">›</span>
          <span>${highlight(s.nazev, query)}</span>
          <span class="count">${items.length}</span>
        </button>
        <div class="section-content">
          ${items.map(x => `<div class="item">${highlight(x, query)}</div>`).join("")}
        </div>
      </div>`;
  }).join("");

  $("#vehicleSections").innerHTML = html;
  if (v.sekce.length) {
    $("#vehicleEmpty").hidden = !(q && total === 0);
    $("#vehicleEmpty").textContent = "Nic nenalezeno.";
  }
}

// ---------------------------------------------------------------------
// Havarijní karty a kontakty
// ---------------------------------------------------------------------
function renderHK(query = "") {
  const q = fold(query.trim());
  const list = obsah.havarijniKarty.filter(k => !q || fold(k.nazev + " " + k.kod).includes(q));
  const ikona = k => ({ stahuji: "⏳", chyba: "⚠️" }[hkStav[k.soubor]] || "📄");
  $("#hkList").innerHTML = list.map(k => `
    <a class="row" href="#karta/${encodeURIComponent(k.soubor)}">
      <span class="row-ico">${ikona(k)}</span>
      <span>${highlight(k.nazev, query)}<small>${highlight("HK " + k.kod, query)}${hkStav[k.soubor] === "ok" ? " · uloženo offline" : ""}</small></span>
      <span class="row-arrow">›</span>
    </a>`).join("");
  if (!obsah.havarijniKarty.length) emptyState("#hkEmpty", 0, "Havarijní karty zatím nejsou nahrané.");
  else { $("#hkEmpty").hidden = list.length > 0; $("#hkEmpty").textContent = "Nic nenalezeno."; }
}

function renderContacts() {
  emptyState("#contactEmpty", obsah.kontakty.length, "Kontakty zatím nejsou nahrané.");
  $("#contactList").innerHTML = obsah.kontakty.map(k => `
    <a class="row" href="tel:${escapeHtml(String(k.tel).replace(/[^0-9+]/g, ""))}">
      <span class="row-ico">📞</span>
      <span>${escapeHtml(k.nazev)}<small>${escapeHtml(k.popis ? k.popis + " · " : "")}${escapeHtml(k.tel)}</small></span>
      <span class="badge">Volat</span>
    </a>`).join("");
}

// ---------------------------------------------------------------------
// Navigace (hash routing – funguje i tlačítko Zpět na Androidu)
// ---------------------------------------------------------------------
const ROUTES = {
  home:      { title: "JSDH Havířov",     parent: null },
  vozidla:   { title: "Vozidla",          parent: "" },
  vozidlo:   { title: "Vozidlo",          parent: "#vozidla" },
  mapa:      { title: "Mapové podklady",  parent: "" },
  dzp:       { title: "DZP & HK",         parent: "" },
  hk:        { title: "Havarijní karty",  parent: "#dzp" },
  karta:     { title: "Havarijní karta",  parent: "#hk" },
  kontakty:  { title: "KOPIS a kontakty", parent: "" },
  portall:   { title: "Port.all",         parent: "" },
  instalace: { title: "Instalace",        parent: "" },
  prodychani: { title: "Použití DP",      parent: "" },
  "prodychani-prehled": { title: "Přehled použití DP", parent: "#prodychani", prodychani: true },
  pop:        { title: "POP",             parent: "", popPrehled: true },
  "pop-novy": { title: "Zapsat POP",      parent: "#pop" },
  pohotovost: { title: "Pohotovost",      parent: "" },
  "pohotovost-den": { title: "Pohotovost", parent: "#pohotovost" },
  hodiny:     { title: "Hodiny pohotovosti", parent: "#pohotovost" },
  udaje:      { title: "Moje údaje",      parent: "" },
  "udaje-clenu": { title: "Údaje členů",  parent: "", udajeVse: true },
  clenove:  { title: "Správa členů",     parent: "", admin: true },
  obsah:     { title: "Správa obsahu",    parent: "", admin: true }
};

function setTitle(t) { $("#title").textContent = t; }

// iframe načítat až při prvním otevření (a až když známe odkaz)
function fillFrames(name) {
  $$(`.view[data-view="${name}"] iframe[data-src-key]`).forEach(f => {
    const url = obsah.odkazy[f.dataset.srcKey];
    if (url && f.getAttribute("src") !== url) f.src = url;
  });
}

function showView(name) {
  $$(".view").forEach(v => v.classList.toggle("active", v.dataset.view === name));
  fillFrames(name);
}

function route() {
  // odkaz z e-mailu: nastavení nového hesla
  if (akceOdkaz && akceOdkaz.mode === "resetPassword" && location.search.includes("oobCode")) {
    $("#btnBack").hidden = true;
    $("#btnLogout").hidden = true;
    $("#topLogo").hidden = false;
    setTitle("Nové heslo");
    showView("heslo");
    prepHeslo();
    return;
  }
  if (!state.authReady) { showView("loading"); return; }
  if (!state.user) {
    $("#btnBack").hidden = true;
    $("#topLogo").hidden = false;
    setTitle("JSDH Havířov");
    showView("login");
    return;
  }

  const [name, arg] = location.hash.replace(/^#/, "").split("/");
  let key = ROUTES[name] ? name : "home";
  if (ROUTES[key].admin && !isAdmin()) key = "home";
  if (ROUTES[key].prodychani && !canSeeProdychani()) key = "prodychani";
  if (ROUTES[key].popPrehled && !canSeePop()) key = "pop-novy";
  if (ROUTES[key].udajeVse && !canSeePop()) key = "home";
  $("#tileAdmin").hidden = !isAdmin();
  $("#tileObsah").hidden = !isAdmin();
  $("#tileUdaje").hidden = !canSeePop();
  const r = routeInfo(key, arg);

  $("#btnBack").hidden = r.parent === null;
  $("#topLogo").hidden = r.parent !== null;
  $("#btnLogout").hidden = !(state.user && key === "home");
  setTitle(r.title);

  if (key !== "karta") { pdfRenderId++; $("#pdfPages").innerHTML = ""; }
  if (key === "vozidlo") renderVehicle(decodeURIComponent(arg || ""));
  if (key === "hk") { $("#hkSearch").value = ""; renderHK(""); }
  if (key === "karta") renderKarta(decodeURIComponent(arg || ""));
  if (key === "instalace") updateInstallView();
  if (key === "prodychani") prepPdForm();
  if (key === "prodychani-prehled") { subscribePd(); renderPd(); }
  else unsubscribePd();
  if (key === "pop") { subscribePop(); subscribeAdresar(); renderPop(); }
  else unsubscribePop();
  if (key === "pop-novy") prepPopForm();
  if (key === "pohotovost") renderHotMesic();
  if (key !== "pohotovost-den") hotVyber = null;
  if (key === "hodiny") prepHodiny();
  if (key === "clenove") loadMembers();
  if (key === "obsah") renderObsahAdmin();
  if (key === "udaje") prepUdaje(arg);
  if (key === "udaje-clenu") prepUdajeClenu();
  if (key !== "udaje" && key !== "udaje-clenu") zapomenUdaje();

  showView(key);
  if (key === "pohotovost-den") { subscribeAdresar(); renderHotDen(); }
  window.scrollTo(0, 0);
}

// člen bez přístupu k historii POP se ze zápisu vrací domů
function routeInfo(key, arg) {
  const r = ROUTES[key];
  if (r && key === "udaje" && arg && arg !== mojeUid()) return { ...r, title: "Údaje člena", parent: "#udaje-clenu" };
  return r && key === "pop-novy" && !canSeePop() ? { ...r, parent: "" } : r;
}

function goBack() {
  const [name, arg] = location.hash.replace(/^#/, "").split("/");
  const r = routeInfo(name, arg);
  if (!r || r.parent === null) return;
  location.hash = r.parent || "#";
}

// ---------------------------------------------------------------------
// Přihlášení (Firebase)
// ---------------------------------------------------------------------
const FIREBASE_VER = "11.10.0";
const firebaseConfig = {
  apiKey: "AIzaSyBttx_hZ_ggiILqzd7m9VkUbXkQsovPlNk",
  authDomain: "jsdh-havirov-44d10.firebaseapp.com",
  projectId: "jsdh-havirov-44d10",
  storageBucket: "jsdh-havirov-44d10.firebasestorage.app",
  messagingSenderId: "13527957591",
  appId: "1:13527957591:web:584149fbc397f642c2e312"
};

let fb = null; // { auth, db, api }

function cachedMember() {
  try { return JSON.parse(localStorage.getItem(MEMBER_KEY)); } catch { return null; }
}

function setUser(u) {
  if (!u && nahled) stopNahled(null);
  state.user = u;
  if (u) localStorage.setItem(MEMBER_KEY, JSON.stringify(u));
  else localStorage.removeItem(MEMBER_KEY);
  setUserInfo();
  if (u) { subscribeStatuses(); subscribeObsah(); prefetchHK(); subscribeAdresar(); flushPdFronta(); flushPopFronta(); obnovOznameni(); subscribeHot(); }
  else { unsubscribeStatuses(); unsubscribeObsah(); unsubscribePd(); unsubscribePop(); unsubscribeHot(); unsubscribeAdresar(); zapomenUdaje(); }
  renderObsah();
}

function setUserInfo() {
  renderNotifCard();
  const u = ucet();
  if (!u) { $("#userInfo").textContent = ""; return; }
  const f = funkceNazvy(funkceOf(u));
  $("#userInfo").textContent = `Přihlášen: ${u.jmeno || u.email}${f.length ? " · " + f.join(", ") : ""}`;
}

const AUTH_ERRORS = {
  "auth/invalid-credential": "Nesprávný e-mail nebo heslo.",
  "auth/invalid-login-credentials": "Nesprávný e-mail nebo heslo.",
  "auth/wrong-password": "Nesprávný e-mail nebo heslo.",
  "auth/user-not-found": "Nesprávný e-mail nebo heslo.",
  "auth/invalid-email": "Neplatný e-mail.",
  "auth/user-disabled": "Účet je zablokovaný.",
  "auth/too-many-requests": "Příliš mnoho pokusů. Zkuste to později.",
  "auth/network-request-failed": "Chybí připojení k internetu.",
  "auth/missing-password": "Zadejte heslo."
};

async function initAuth() {
  try {
    const base = `https://www.gstatic.com/firebasejs/${FIREBASE_VER}`;
    const [appMod, authMod, fsMod, stMod] = await Promise.all([
      import(`${base}/firebase-app.js`),
      import(`${base}/firebase-auth.js`),
      import(`${base}/firebase-firestore.js`),
      import(`${base}/firebase-storage.js`)
    ]);
    const app = appMod.initializeApp(firebaseConfig);
    const auth = authMod.getAuth(app);
    auth.languageCode = "cs";
    const db = fsMod.getFirestore(app);
    const storage = stMod.getStorage(app);
    fb = { app, auth, db, storage, appMod, authMod, fsMod, stMod };

    authMod.onAuthStateChanged(auth, async user => {
      if (!user) {
        setUser(null);
        state.authReady = true;
        route();
        return;
      }
      try {
        const ref = fsMod.doc(db, "users", user.uid);
        let snap = await fsMod.getDoc(ref);
        if (!snap.exists()) {
          // Nemá profil – zkusíme pozvánku od správce a profil si založíme
          const created = await acceptInvite(user);
          if (created) snap = await fsMod.getDoc(ref);
        }
        if (!snap.exists()) {
          await authMod.signOut(auth);
          showLoginError("Tento účet nemá přístup do aplikace. Kontaktujte správce.");
          return;
        }
        const data = snap.data();
        setUser({
          uid: user.uid, email: user.email, role: data.role || null, jmeno: data.jmeno || "",
          funkce: Array.isArray(data.funkce) ? data.funkce : []
        });
      } catch (err) {
        // Offline: použijeme dříve ověřený profil
        const c = cachedMember();
        if (c && c.uid === user.uid) {
          setUser(c);
        } else {
          console.error(err);
          await authMod.signOut(auth).catch(() => {});
          showLoginError("Nepodařilo se ověřit oprávnění. Zkontrolujte připojení.");
          return;
        }
      }
      state.authReady = true;
      route();
    });
  } catch (err) {
    // Firebase se nenačetl (typicky offline bez uložené verze)
    console.error("Firebase nedostupný:", err);
    const c = cachedMember();
    if (c) setUser(c);
    state.authReady = true;
    route();
    if (!c) showLoginError("Přihlášení není dostupné offline. Připojte se k internetu.");
  }
}

// Pozvánka = dokument pozvanky/{email}, který založil správce.
// Při prvním přihlášení si z ní člen vytvoří vlastní profil v users.
async function acceptInvite(user) {
  const { fsMod, db } = fb;
  const email = (user.email || "").toLowerCase();
  if (!email) return false;
  try {
    const inv = await fsMod.getDoc(fsMod.doc(db, "pozvanky", email));
    if (!inv.exists()) return false;
    const d = inv.data();
    await fsMod.setDoc(fsMod.doc(db, "users", user.uid), {
      email,
      jmeno: d.jmeno || "",
      role: d.role,
      funkce: Array.isArray(d.funkce) ? d.funkce : [],
      vytvoreno: fsMod.serverTimestamp(),
      vytvoril: d.vytvoril || "pozvánka"
    });
    return true;
  } catch (err) {
    console.error("Pozvánku nelze přijmout:", err);
    return false;
  }
}

function showLoginError(msg) {
  state.authReady = true;
  route();
  $("#loginError").textContent = msg;
}

async function onLogin(e) {
  e.preventDefault();
  const email = $("#loginEmail").value.trim();
  const pass = $("#loginPassword").value;
  const btn = $("#loginSubmit");
  $("#loginError").textContent = "";
  if (!email || !pass) { $("#loginError").textContent = "Vyplňte e-mail i heslo."; return; }
  if (!fb) { $("#loginError").textContent = "Přihlášení není dostupné. Zkontrolujte připojení."; return; }

  btn.disabled = true;
  btn.textContent = "Přihlašuji…";
  try {
    await fb.authMod.signInWithEmailAndPassword(fb.auth, email, pass);
    $("#loginPassword").value = "";
  } catch (err) {
    $("#loginError").textContent = AUTH_ERRORS[err.code] || "Přihlášení se nezdařilo.";
  } finally {
    btn.disabled = false;
    btn.textContent = "Přihlásit";
  }
}

async function onResetPassword() {
  const email = $("#loginEmail").value.trim();
  if (!email) { $("#loginError").textContent = "Nejdřív vyplňte e-mail."; return; }
  if (!fb) return;
  try {
    await fb.authMod.sendPasswordResetEmail(fb.auth, email);
    toast("Pokud účet existuje, přišel vám e-mail s odkazem na nové heslo. Nevidíte ho? Podívejte se i do složky Spam.", 6000);
  } catch (err) {
    $("#loginError").textContent = AUTH_ERRORS[err.code] || "Odeslání se nezdařilo.";
  }
}

// ---- Nastavení nového hesla přímo v aplikaci (odkaz z e-mailu)
const akceOdkaz = (() => {
  const p = new URLSearchParams(location.search);
  return p.get("oobCode") ? { mode: p.get("mode"), kod: p.get("oobCode") } : null;
})();
let hesloStav = null; // null → ještě neověřeno, "overuji", "ok", "chyba"

function hesloKonec() {
  history.replaceState(null, "", location.pathname + location.hash);
}

async function prepHeslo() {
  if (hesloStav || !fb) return;
  hesloStav = "overuji";
  const info = $("#hesloInfo");
  try {
    const email = await fb.authMod.verifyPasswordResetCode(fb.auth, akceOdkaz.kod);
    hesloStav = "ok";
    $("#hesloEmail").value = email;
    info.innerHTML = `Účet: <strong>${escapeHtml(email)}</strong><br>Zvolte si nové heslo (alespoň 8 znaků).`;
    $("#hesloForm").hidden = false;
    $("#hesloNove").focus();
  } catch (err) {
    hesloStav = "chyba";
    console.warn(err);
    info.textContent = err.code === "auth/network-request-failed"
      ? "Chybí připojení k internetu. Otevřete odkaz znovu, až budete online."
      : "Odkaz už neplatí (vypršel nebo byl použit). Na přihlašovací obrazovce zadejte e-mail a klikněte na „Zapomenuté heslo“ – přijde nový.";
    $("#btnHesloZpet").hidden = false;
  }
}

async function onHesloSubmit(e) {
  e.preventDefault();
  const err = $("#hesloError");
  const nove = $("#hesloNove").value;
  err.textContent = "";
  if (nove.length < 8) { err.textContent = "Heslo musí mít alespoň 8 znaků."; return; }
  if (nove !== $("#hesloZnovu").value) { err.textContent = "Hesla se neshodují."; return; }
  const btn = $("#hesloSubmit");
  btn.disabled = true;
  btn.textContent = "Ukládám…";
  try {
    await fb.authMod.confirmPasswordReset(fb.auth, akceOdkaz.kod, nove);
  } catch (ex) {
    console.warn(ex);
    err.textContent = ex.code === "auth/weak-password" ? "Heslo je příliš slabé, zvolte delší."
      : ex.code === "auth/network-request-failed" ? "Chybí připojení k internetu."
      : "Heslo se nepodařilo uložit – odkaz už možná neplatí. Požádejte o nový.";
    btn.disabled = false;
    btn.textContent = "Uložit heslo a přihlásit";
    return;
  }
  // heslo uloženo → rovnou přihlásit
  const email = $("#hesloEmail").value;
  hesloStav = null;
  hesloKonec();
  $("#hesloForm").reset();
  location.hash = "#";
  route();
  try {
    if (fb.auth.currentUser) { setUser(null); await fb.authMod.signOut(fb.auth); }
    await fb.authMod.signInWithEmailAndPassword(fb.auth, email, nove);
    toast("✅ Heslo nastaveno, jste přihlášen.", 4000);
  } catch (ex) {
    console.warn(ex);
    $("#loginEmail").value = email;
    toast("✅ Heslo nastaveno. Přihlaste se novým heslem.", 4000);
    route();
  }
}

// ---------------------------------------------------------------------
// Oznámení na telefon (Firebase Cloud Messaging)
//   změna stavu techniky → všichni, kdo mají oznámení zapnutá
//   zápis použití DP → technici chemické služby
// ---------------------------------------------------------------------
const VAPID_KEY = "BPTwj6UZAImT7Kxhbd64GswQKG72jl3xZFi0pDwpcsIdbFcMbaz3ICLVI0tQ8VZAGGCOZmZxrOhysmj-9RCXLNE";
const NOTIF_KEY = "jsdh_oznameni"; // { uid, token }
let notifPrace = false;
let notifObnoveno = false;

function notifUlozene() {
  try { return JSON.parse(localStorage.getItem(NOTIF_KEY)) || null; } catch { return null; }
}
function jeIos() {
  return /iphone|ipad|ipod/i.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
}
function jeNainstalovana() {
  return window.matchMedia("(display-mode: standalone)").matches || navigator.standalone === true;
}
function notifPodpora() {
  return "Notification" in window && "serviceWorker" in navigator && "PushManager" in window;
}

async function messagingMod() {
  return import(`https://www.gstatic.com/firebasejs/${FIREBASE_VER}/firebase-messaging.js`);
}

function notifCo() {
  const u = state.user;
  const dp = u && funkceOf(u).includes("technik-chemicke");
  return dp ? "Změny stavu techniky a nové zápisy použití DP." : "Změny stavu techniky.";
}

function renderNotifCard() {
  const card = $("#notifCard");
  if (!card) return;
  if (!state.user || nahled) { card.hidden = true; return; }
  const btn = $("#btnNotif");
  const text = $("#notifText");
  const ulozene = notifUlozene();
  card.hidden = false;
  card.classList.remove("is-on");
  btn.hidden = false;
  btn.disabled = notifPrace;
  if (!notifPodpora()) {
    if (jeIos() && !jeNainstalovana()) {
      text.textContent = "Na iPhonu nejdřív přidejte aplikaci na plochu, pak tu oznámení zapnete.";
      btn.textContent = "Jak na to";
      btn.dataset.akce = "instalace";
    } else {
      card.hidden = true;
    }
    return;
  }
  if (Notification.permission === "denied") {
    $("#notifIco").textContent = "🔕";
    $("#notifTitle").textContent = "Oznámení na telefon";
    text.textContent = "Oznámení jsou zakázaná. Povolte je v nastavení telefonu nebo prohlížeče pro tuto aplikaci.";
    btn.hidden = true;
    return;
  }
  if (Notification.permission === "granted" && ulozene && ulozene.uid === state.user.uid) {
    card.classList.add("is-on");
    $("#notifIco").textContent = "🔔";
    $("#notifTitle").textContent = "Oznámení zapnutá";
    text.textContent = notifCo();
    btn.textContent = "Vypnout";
    btn.dataset.akce = "vypnout";
    return;
  }
  $("#notifIco").textContent = "🔕";
  $("#notifTitle").textContent = "Oznámení na telefon";
  text.textContent = notifCo();
  btn.textContent = notifPrace ? "Zapínám…" : "Zapnout";
  btn.dataset.akce = "zapnout";
}

async function ulozToken() {
  const reg = await navigator.serviceWorker.ready;
  const m = await messagingMod();
  if (!(await m.isSupported())) throw new Error("nepodporováno");
  const token = await m.getToken(m.getMessaging(fb.app), { vapidKey: VAPID_KEY, serviceWorkerRegistration: reg });
  if (!token) throw new Error("žádný token");
  const { fsMod, db } = fb;
  const stare = notifUlozene();
  if (stare && stare.token !== token) await fsMod.deleteDoc(fsMod.doc(db, "tokeny", stare.token)).catch(() => {});
  await fsMod.setDoc(fsMod.doc(db, "tokeny", token), {
    uid: state.user.uid,
    zarizeni: navigator.userAgent.slice(0, 300),
    aktualizovano: fsMod.serverTimestamp()
  });
  localStorage.setItem(NOTIF_KEY, JSON.stringify({ uid: state.user.uid, token }));
}

async function onNotifBtn() {
  const akce = $("#btnNotif").dataset.akce;
  if (akce === "instalace") { location.hash = "#instalace"; return; }
  if (blokNahled()) return;
  if (!fb || !navigator.onLine) { toast("Oznámení lze nastavit jen s připojením k internetu."); return; }
  notifPrace = true;
  renderNotifCard();
  try {
    if (akce === "vypnout") {
      await vypniOznameni();
      toast("Oznámení vypnuta.");
    } else {
      const p = await Notification.requestPermission();
      if (p !== "granted") { toast("Bez povolení oznámení to nepůjde.", 4000); return; }
      await ulozToken();
      toast("🔔 Oznámení zapnutá.");
    }
  } catch (ex) {
    console.error("Oznámení:", ex);
    toast("Oznámení se nepodařilo nastavit: " + (ex.code || ex.message), 5000);
  } finally {
    notifPrace = false;
    renderNotifCard();
  }
}

async function vypniOznameni() {
  const ulozene = notifUlozene();
  localStorage.removeItem(NOTIF_KEY);
  if (!ulozene || !fb) return;
  await fb.fsMod.deleteDoc(fb.fsMod.doc(fb.db, "tokeny", ulozene.token)).catch(() => {});
  try {
    const m = await messagingMod();
    await m.deleteToken(m.getMessaging(fb.app));
  } catch { /* nevadí */ }
}

// Po přihlášení tiše obnovit token (může se časem změnit)
async function obnovOznameni() {
  if (notifObnoveno || !fb || !state.user || nahled || !navigator.onLine) return;
  if (!notifPodpora() || Notification.permission !== "granted") return;
  const ulozene = notifUlozene();
  if (!ulozene || ulozene.uid !== state.user.uid) return; // na tomto zařízení zapnul někdo jiný
  notifObnoveno = true;
  try { await ulozToken(); } catch (ex) { console.warn("Token oznámení nelze obnovit:", ex); }
  renderNotifCard();
}

async function onLogout() {
  if (!confirm("Opravdu se odhlásit?")) return;
  await vypniOznameni(); // odhlášený telefon už oznámení dostávat nemá
  notifObnoveno = false;
  setUser(null);
  if (fb) await fb.authMod.signOut(fb.auth).catch(() => {});
  location.hash = "#";
  route();
}

// ---------------------------------------------------------------------
// Použití DP – zápis použití dýchací techniky
//   zapisuje každý člen, přehled vidí jen PD_PREHLED funkce
// ---------------------------------------------------------------------
const PD_POCTY = { lahev: 18, maska: 10, nosic: 6 };
const PD_PREHLED = ["technik-chemicke", "velitel-jednotky"];
const PD_TYPY = { zasah: "Zásah", vycvik: "Výcvik" };
const PD_FRONTA_KEY = "jsdh_prodychani_fronta";
const ADRESAR_KEY = "jsdh_adresar";
let pdZaznamy = [];
let pdNacteno = false;
let pdUnsub = null;
let pdFiltr = "nevyrizene";
let pdOdesilani = false;

// ---- Adresář: jména registrovaných členů (bez e-mailů a rolí), čte každý člen
let adresar = loadCachedAdresar();
let adresarUnsub = null;

function loadCachedAdresar() {
  try { return JSON.parse(localStorage.getItem(ADRESAR_KEY)) || []; } catch { return []; }
}

function subscribeAdresar() {
  if (adresarUnsub || !fb || !state.user) return;
  const { fsMod, db } = fb;
  adresarUnsub = fsMod.onSnapshot(fsMod.doc(db, "adresar", "clenove"), snap => {
    const d = snap.exists() ? snap.data() : null;
    adresar = d && Array.isArray(d.seznam) ? d.seznam.filter(x => x && x.jmeno) : [];
    localStorage.setItem(ADRESAR_KEY, JSON.stringify(adresar));
    if (currentRouteKey() === "prodychani") renderPdClenove();
    if (currentRouteKey() === "prodychani-prehled") renderPd();
    if (currentRouteKey() === "pop-novy") renderPopClenove();
    if (currentRouteKey() === "pop") renderPop();
    if (currentRouteKey() === "pohotovost-den" && hotVyber) renderHotDen();
    if (currentRouteKey() === "hodiny") renderHodiny();
    if (currentRouteKey() === "udaje-clenu") renderUdajeClenu();
  }, err => console.warn("Adresář nelze načíst:", err));
}

function unsubscribeAdresar() {
  if (adresarUnsub) { adresarUnsub(); adresarUnsub = null; }
  adresar = [];
  localStorage.removeItem(ADRESAR_KEY);
}

function jmenoClena(m) {
  return (m.jmeno || "").trim() || (m.email || "").split("@")[0];
}

// Správce: po načtení členů přepíše adresář, pokud se liší
async function syncAdresar() {
  if (!isAdmin()) return;
  const seznam = members
    .filter(m => !m.pending)
    .map(m => ({ id: m.uid, jmeno: jmenoClena(m) }))
    .filter(x => x.jmeno)
    .sort((a, b) => a.jmeno.localeCompare(b.jmeno, "cs"));
  if (JSON.stringify(seznam) === JSON.stringify(adresar)) return;
  try {
    const { fsMod, db } = fb;
    await fsMod.setDoc(fsMod.doc(db, "adresar", "clenove"), { seznam, zmeneno: fsMod.serverTimestamp() });
  } catch (ex) {
    console.warn("Adresář se nepodařilo uložit:", ex);
  }
}

function currentRouteKey() {
  return location.hash.replace(/^#/, "").split("/")[0];
}

function canSeeProdychani() {
  const u = ucet();
  return !!(u && funkceOf(u).some(f => PD_PREHLED.includes(f)));
}

function localDateTimeValue(d = new Date()) {
  const p = n => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
}

function pdSelect(co, nazev, max) {
  let h = `<option value="">–</option>`;
  for (let i = 1; i <= max; i++) h += `<option value="${i}">${i}</option>`;
  return `<label class="pd-sel">${nazev}<select data-pd="${co}">${h}</select></label>`;
}

// Vykreslí seznam členů; zachová zaškrtnutí a vybraná čísla
function renderPdClenove() {
  const box = $("#pdClenove");
  if (!box) return;
  const stav = {};
  $$(".pd-clen", box).forEach(r => {
    stav[r.dataset.id] = {
      on: $("input[type=checkbox]", r).checked,
      lahev: $("[data-pd=lahev]", r).value, maska: $("[data-pd=maska]", r).value, nosic: $("[data-pd=nosic]", r).value
    };
  });
  if (!adresar.length) {
    box.innerHTML = `<p class="muted small">Seznam členů se načítá… (bez připojení se zobrazí až po prvním načtení)</p>`;
    return;
  }
  box.innerHTML = adresar.map(c => {
    const id = escapeHtml(c.id);
    return `
    <div class="pd-clen" data-id="${id}">
      <label class="funkce-opt"><input type="checkbox" value="${id}">${escapeHtml(c.jmeno)}${c.id === state.user.uid ? ` <span class="muted small">(vy)</span>` : ""}</label>
      <div class="pd-clen-cisla" hidden>
        ${pdSelect("lahev", "Láhev", PD_POCTY.lahev)}
        ${pdSelect("maska", "Maska", PD_POCTY.maska)}
        ${pdSelect("nosic", "Nosič", PD_POCTY.nosic)}
      </div>
    </div>`;
  }).join("");
  $$(".pd-clen", box).forEach(r => {
    const s = stav[r.dataset.id];
    if (!s) return;
    $("input[type=checkbox]", r).checked = s.on;
    $(".pd-clen-cisla", r).hidden = !s.on;
    ["lahev", "maska", "nosic"].forEach(k => { $(`[data-pd=${k}]`, r).value = s[k]; });
  });
}

function prepPdForm() {
  $("#btnPdPrehled").hidden = !canSeeProdychani();
  if (!$("#pdCas").value) $("#pdCas").value = localDateTimeValue();
  $("#pdError").textContent = "";
  subscribeAdresar();
  renderPdClenove();
  renderPdFronta();
}

function pdFronta() {
  try { return JSON.parse(localStorage.getItem(PD_FRONTA_KEY)) || []; } catch { return []; }
}
function setPdFronta(f) {
  if (f.length) localStorage.setItem(PD_FRONTA_KEY, JSON.stringify(f));
  else localStorage.removeItem(PD_FRONTA_KEY);
  renderPdFronta();
}
function renderPdFronta() {
  const n = state.user ? pdFronta().filter(z => z.zapsalUid === state.user.uid).length : 0;
  const el = $("#pdFronta");
  el.hidden = !n;
  el.textContent = n ? `⏳ Neodeslané zápisy: ${n}. Odešlou se samy, jakmile bude připojení.` : "";
}

function withTimeout(promise, ms) {
  return Promise.race([promise, new Promise((_, rej) => setTimeout(() => rej(Object.assign(new Error("timeout"), { code: "timeout" })), ms))]);
}

// Odešle jeden zápis. Id je dané předem, takže opakované odeslání nevytvoří duplicitu.
async function odesliPd(z) {
  const { fsMod, db } = fb;
  const ref = fsMod.doc(db, "prodychani", z.id);
  const existuje = await withTimeout(fsMod.getDoc(ref).then(s => s.exists()).catch(() => false), 8000).catch(() => false);
  if (existuje) return;
  await withTimeout(fsMod.setDoc(ref, {
    typ: z.typ,
    kdo: z.kdo, kdoId: z.kdoId,
    cas: fsMod.Timestamp.fromMillis(z.cas),
    lahev: z.lahev, maska: z.maska, nosic: z.nosic,
    poznamka: z.poznamka,
    zapsal: fb.auth.currentUser.email,
    zapsalUid: z.zapsalUid,
    zapsalJmeno: z.zapsalJmeno,
    zapsano: fsMod.serverTimestamp(),
    vyrizeno: false
  }), 15000);
}

async function flushPdFronta() {
  if (pdOdesilani || !fb || !state.user || !navigator.onLine || !fb.auth.currentUser) { renderPdFronta(); return; }
  pdOdesilani = true;
  try {
    for (const z of pdFronta().filter(x => x.zapsalUid === state.user.uid)) {
      try {
        await odesliPd(z);
        setPdFronta(pdFronta().filter(x => x.id !== z.id));
      } catch (ex) {
        console.warn("Zápis použití DP zatím nelze odeslat:", ex);
        if (ex.code === "permission-denied" || ex.code === "invalid-argument") {
          setPdFronta(pdFronta().filter(x => x.id !== z.id)); // neplatný zápis by blokoval frontu
          toast("Jeden zápis použití DP byl odmítnut: " + ex.code, 4000);
        } else break;
      }
    }
  } finally {
    pdOdesilani = false;
    renderPdFronta();
  }
}

function noveId() {
  return (crypto.randomUUID ? crypto.randomUUID() : Date.now() + "-" + Math.random().toString(36).slice(2)).replace(/[^A-Za-z0-9-]/g, "");
}

async function onPdSubmit(e) {
  e.preventDefault();
  if (blokNahled()) return;
  const err = $("#pdError");
  err.textContent = "";
  const typEl = $("#pdForm input[name=pdTyp]:checked");
  const casText = $("#pdCas").value;
  const cas = casText ? new Date(casText).getTime() : NaN;
  const vybrani = $$("#pdClenove .pd-clen").filter(r => $("input[type=checkbox]", r).checked);

  if (!typEl) { err.textContent = "Vyberte Zásah nebo Výcvik."; return; }
  if (!Number.isFinite(cas)) { err.textContent = "Vyplňte datum a čas."; return; }
  if (cas > Date.now() + 10 * 60 * 1000) { err.textContent = "Datum a čas nesmí být v budoucnosti."; return; }
  if (!vybrani.length) { err.textContent = "Zaklikněte, kdo dýchal."; return; }

  const lidi = [];
  for (const r of vybrani) {
    const c = adresar.find(x => x.id === r.dataset.id);
    const n = k => Number($(`[data-pd=${k}]`, r).value) || null;
    const x = { kdo: c ? c.jmeno : "", kdoId: r.dataset.id, lahev: n("lahev"), maska: n("maska"), nosic: n("nosic") };
    if (!x.lahev || !x.maska || !x.nosic) { err.textContent = `${x.kdo}: vyberte láhev, masku i nosič.`; return; }
    lidi.push(x);
  }
  for (const k of ["lahev", "maska", "nosic"]) {
    const cisla = lidi.map(x => x[k]);
    const dup = cisla.find((v, i) => cisla.indexOf(v) !== i);
    if (dup) { err.textContent = `${{ lahev: "Láhev", maska: "Maska", nosic: "Nosič" }[k]} ${dup} je vybraná u více lidí.`; return; }
  }
  if (!fb || !fb.auth.currentUser) { err.textContent = "Zapisovat lze až po přihlášení."; return; }

  const spolecne = {
    typ: typEl.value, cas,
    poznamka: $("#pdPoznamka").value.trim(),
    zapsalUid: state.user.uid,
    zapsalJmeno: state.user.jmeno || state.user.email
  };
  const nove = lidi.map(x => ({ id: noveId(), ...spolecne, ...x }));
  setPdFronta([...pdFronta(), ...nove]);

  // vyčistit formulář
  $$("#pdForm input[type=radio], #pdClenove input[type=checkbox]").forEach(i => { i.checked = false; });
  $$("#pdClenove select").forEach(s => { s.value = ""; });
  $$("#pdClenove .pd-clen-cisla").forEach(d => { d.hidden = true; });
  $("#pdPoznamka").value = "";
  $("#pdCas").value = localDateTimeValue();

  const btn = $("#pdSubmit");
  btn.disabled = true;
  await flushPdFronta();
  btn.disabled = false;
  const ceka = nove.filter(z => pdFronta().some(x => x.id === z.id)).length;
  const kdo = lidi.map(x => x.kdo).join(", ");
  toast(ceka
    ? `📥 Uloženo v telefonu (${kdo}), odešle se po připojení.`
    : `✅ ${PD_TYPY[spolecne.typ]} zapsán: ${kdo}`, 4000);
}

function onPdClenChange(e) {
  const cb = e.target.closest(".pd-clen input[type=checkbox]");
  if (!cb) return;
  const r = cb.closest(".pd-clen");
  $(".pd-clen-cisla", r).hidden = !cb.checked;
}

function pdFromDoc(d) {
  const x = d.data();
  const ms = t => (t && t.toMillis ? t.toMillis() : null);
  return {
    id: d.id, typ: x.typ || "", kdo: x.kdo || "", cas: ms(x.cas),
    lahev: x.lahev, maska: x.maska, nosic: x.nosic, poznamka: x.poznamka || "",
    zapsalJmeno: x.zapsalJmeno || x.zapsal || "", zapsano: ms(x.zapsano),
    vyrizeno: !!x.vyrizeno, vyrizenoKdo: x.vyrizenoKdo || "", vyrizenoKdy: ms(x.vyrizenoKdy)
  };
}

function subscribePd() {
  if (pdUnsub || !fb || !canSeeProdychani()) return;
  const { fsMod, db } = fb;
  const q = fsMod.query(fsMod.collection(db, "prodychani"), fsMod.orderBy("cas", "desc"), fsMod.limit(2000));
  pdUnsub = fsMod.onSnapshot(q, snap => {
    pdZaznamy = snap.docs.map(pdFromDoc);
    pdNacteno = true;
    renderPd();
  }, err => {
    console.warn("Použití DP nelze načíst:", err);
    pdNacteno = true;
    pdZaznamy = [];
    renderPd(err.code === "permission-denied" ? "Nemáte oprávnění zobrazit zápisy." : "Zápisy se nepodařilo načíst (připojení?).");
  });
}

function unsubscribePd() {
  if (pdUnsub) { pdUnsub(); pdUnsub = null; }
  pdZaznamy = [];
  pdNacteno = false;
}

function fmtDatumCas(ms) {
  if (!ms) return "–";
  return new Date(ms).toLocaleString("cs-CZ", { day: "numeric", month: "numeric", year: "numeric", hour: "2-digit", minute: "2-digit" });
}

function renderPd(chyba) {
  if (!$("#pdList")) return;
  $$("[data-pd-filtr]").forEach(b => b.classList.toggle("is-active", b.dataset.pdFiltr === pdFiltr));
  if (!pdNacteno) {
    $("#pdSouhrn").innerHTML = "";
    $("#pdList").innerHTML = `<div class="center-box"><div class="spinner"></div></div>`;
    $("#pdEmpty").hidden = true;
    return;
  }

  const nevyr = pdZaznamy.filter(z => !z.vyrizeno);
  const cisla = key => [...new Set(nevyr.map(z => z[key]))].sort((a, b) => a - b);
  const radek = (nazev, key) => {
    const c = cisla(key);
    return `<div class="pd-souhrn-row"><span>${nazev}</span><strong>${c.length ? c.join(", ") : "–"}</strong></div>`;
  };
  $("#pdSouhrn").innerHTML = `
    <h3>K vyřízení <span class="muted">(${nevyr.length} ${nevyr.length === 1 ? "zápis" : nevyr.length >= 2 && nevyr.length <= 4 ? "zápisy" : "zápisů"})</span></h3>
    ${radek("Láhve", "lahev")}${radek("Masky", "maska")}${radek("Nosiče", "nosic")}`;

  const q = fold($("#pdSearch").value.trim());
  if (pdFiltr === "clenove") { renderPdClenoveSouhrn(q, chyba); return; }
  const zdroj = pdFiltr === "vse" ? pdZaznamy
    : pdFiltr === "vyrizene" ? pdZaznamy.filter(z => z.vyrizeno)
    : nevyr;
  const list = zdroj.filter(z => {
    if (!q) return true;
    return fold(`${PD_TYPY[z.typ] || ""} ${z.kdo} ${z.poznamka} ${z.zapsalJmeno} lahev ${z.lahev} maska ${z.maska} nosic ${z.nosic}`).includes(q);
  });

  $("#pdEmpty").hidden = list.length > 0;
  $("#pdEmpty").textContent = chyba || (q ? "Nic nenalezeno."
    : pdFiltr === "vse" ? "Zatím žádné zápisy."
    : pdFiltr === "vyrizene" ? "Zatím nic vyřízeno."
    : "Vše je vyřízeno. 👍");
  $("#pdList").innerHTML = list.map(z => `
    <div class="member pd-zaznam${z.vyrizeno ? " pd-vyrizeno" : ""}" data-pd-id="${escapeHtml(z.id)}">
      <div class="pd-head">
        <div>
          <div class="member-name">${escapeHtml(z.kdo)}</div>
          <div class="member-email">${z.typ === "zasah" ? "🚒" : "🎯"} ${escapeHtml(PD_TYPY[z.typ] || "")} · ${fmtDatumCas(z.cas)}</div>
        </div>
        ${z.vyrizeno ? `<span class="pd-stav-ok">✔ Vyřízeno</span>` : ""}
      </div>
      <div class="pd-cisla">
        <span><small>Láhev</small>${z.lahev}</span>
        <span><small>Maska</small>${z.maska}</span>
        <span><small>Nosič</small>${z.nosic}</span>
      </div>
      ${z.poznamka ? `<p class="pd-poznamka">📝 ${escapeHtml(z.poznamka)}</p>` : ""}
      <p class="muted small pd-meta">Zapsal ${escapeHtml(z.zapsalJmeno)}${z.vyrizeno ? ` · vyřídil ${escapeHtml(z.vyrizenoKdo)} ${fmtDatumCas(z.vyrizenoKdy)}` : ""}</p>
      <div class="member-actions">
        ${z.vyrizeno
          ? `<button class="btn" data-pd-act="vratit" type="button">↩️ Vrátit mezi nevyřízené</button>`
          : `<button class="btn btn-ok" data-pd-act="vyridit" type="button">✔ Vyřízeno</button>`}
        <button class="btn btn-danger" data-pd-act="smazat" type="button">Smazat</button>
      </div>
    </div>`).join("");
}

// Přehled členů: kdy kdo naposledy použil DP; déle než 3 měsíce (nebo nikdy) = červeně
function renderPdClenoveSouhrn(q, chyba) {
  const hranice = new Date();
  hranice.setMonth(hranice.getMonth() - 3);
  const den = 24 * 60 * 60 * 1000;

  const lide = adresar.map(c => {
    const jm = fold(c.jmeno);
    const jeho = pdZaznamy.filter(z => z.cas && (z.kdoId ? z.kdoId === c.id : fold(z.kdo) === jm));
    const posl = jeho.reduce((a, z) => (!a || z.cas > a.cas ? z : a), null);
    return { ...c, posl, pocet: jeho.length, stare: !posl || posl.cas < hranice.getTime() };
  });
  // nikdy → nejdéle bez použití → nedávno
  lide.sort((a, b) => (a.posl ? a.posl.cas : -Infinity) - (b.posl ? b.posl.cas : -Infinity) || a.jmeno.localeCompare(b.jmeno, "cs"));

  const list = lide.filter(c => !q || fold(c.jmeno).includes(q));
  const pocetStarych = lide.filter(c => c.stare).length;

  $("#pdEmpty").hidden = list.length > 0;
  $("#pdEmpty").textContent = chyba || (q ? "Nic nenalezeno." : "Seznam členů se načítá…");
  $("#pdList").innerHTML = (q ? "" : `
    <p class="pd-clenove-info ${pocetStarych ? "pd-stare-text" : "muted"}">${pocetStarych
      ? `⚠️ ${pocetStarych} z ${lide.length} členů nepoužili DP déle než 3 měsíce.`
      : `✅ Všichni členové použili DP v posledních 3 měsících.`}</p>`) +
    list.map(c => {
      const dni = c.posl ? Math.floor((Date.now() - c.posl.cas) / den) : null;
      return `
      <div class="member pd-clen-souhrn${c.stare ? " pd-stare" : ""}">
        <div class="pd-head">
          <div>
            <div class="member-name">${escapeHtml(c.jmeno)}</div>
            <div class="member-email">${c.posl
              ? `Naposledy ${fmtDatumCas(c.posl.cas)} · ${escapeHtml(PD_TYPY[c.posl.typ] || "")} · ${dni === 0 ? "dnes" : dni === 1 ? "včera" : `před ${dni} dny`}`
              : "Zatím nepoužil"}</div>
          </div>
          <span class="pd-pocet" title="Počet zápisů">${c.pocet}×</span>
        </div>
      </div>`;
    }).join("");
}

async function onPdAction(e) {
  const el = e.target.closest("[data-pd-act]");
  if (!el) return;
  if (blokNahled()) return;
  const z = pdZaznamy.find(x => x.id === el.closest("[data-pd-id]").dataset.pdId);
  if (!z) return;
  const { fsMod, db } = fb;
  const ref = fsMod.doc(db, "prodychani", z.id);
  el.disabled = true;
  try {
    if (el.dataset.pdAct === "vyridit") {
      await fsMod.updateDoc(ref, { vyrizeno: true, vyrizenoKdo: state.user.jmeno || state.user.email, vyrizenoKdy: fsMod.serverTimestamp() });
      toast("✔ Přesunuto do Vyřízených.");
    } else if (el.dataset.pdAct === "vratit") {
      await fsMod.updateDoc(ref, { vyrizeno: false, vyrizenoKdo: fsMod.deleteField(), vyrizenoKdy: fsMod.deleteField() });
    } else if (el.dataset.pdAct === "smazat") {
      if (!confirm(`Smazat zápis: ${z.kdo}, ${PD_TYPY[z.typ] || ""} ${fmtDatumCas(z.cas)}, láhev ${z.lahev}? Nejde to vrátit.`)) { el.disabled = false; return; }
      await fsMod.deleteDoc(ref);
      toast("Zápis smazán.");
    }
  } catch (ex) {
    console.error(ex);
    toast("Akce se nezdařila: " + (ex.code || ex.message), 4000);
    el.disabled = false;
  }
}

function exportPdCsv() {
  const q = v => `"${String(v ?? "").replace(/"/g, '""')}"`;
  const rows = [["Datum a čas", "Typ", "Kdo dýchal", "Láhev", "Maska", "Nosič", "Poznámka", "Zapsal", "Vyřízeno", "Vyřídil", "Vyřízeno kdy"]];
  pdZaznamy.forEach(z => rows.push([fmtDatumCas(z.cas), PD_TYPY[z.typ] || "", z.kdo, z.lahev, z.maska, z.nosic, z.poznamka, z.zapsalJmeno, z.vyrizeno ? "ano" : "ne", z.vyrizenoKdo, z.vyrizenoKdy ? fmtDatumCas(z.vyrizenoKdy) : ""]));
  const csv = "﻿" + rows.map(r => r.map(q).join(";")).join("\r\n");
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([csv], { type: "text/csv;charset=utf-8" }));
  a.download = `pouziti-dp-${localDateTimeValue().slice(0, 10)}.csv`;
  document.body.appendChild(a);
  a.click();
  setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
}

// ---------------------------------------------------------------------
// POP – pravidelná odborná příprava: účast, historie, docházka
//   zapisuje každý člen, historii vidí a mazat smí jen správce
//   a velitel jednotky
// ---------------------------------------------------------------------
const POP_FRONTA_KEY = "jsdh_pop_fronta";
let popZaznamy = [];
let popNacteno = false;
let popUnsub = null;
let popTab = "historie";
let popRok = null;
let popOdesilani = false;

// historii POP vidí (a mazat smí) jen správce a velitel jednotky
function canSeePop() {
  const u = ucet();
  return !!(u && (u.role === "admin" || funkceOf(u).includes("velitel-jednotky")));
}
function popMuzeMazat() { return canSeePop(); }

function popFronta() {
  try { return JSON.parse(localStorage.getItem(POP_FRONTA_KEY)) || []; } catch { return []; }
}
function setPopFronta(f) {
  if (f.length) localStorage.setItem(POP_FRONTA_KEY, JSON.stringify(f));
  else localStorage.removeItem(POP_FRONTA_KEY);
  renderPopFronta();
}
function renderPopFronta() {
  const el = $("#popFronta");
  if (!el) return;
  const n = state.user ? popFronta().filter(z => z.zapsalUid === state.user.uid).length : 0;
  el.hidden = !n;
  el.textContent = n ? `⏳ Neodeslané zápisy POP: ${n}. Odešlou se samy, jakmile bude připojení.` : "";
}

async function odesliPop(z) {
  const { fsMod, db } = fb;
  const ref = fsMod.doc(db, "pop", z.id);
  const existuje = await withTimeout(fsMod.getDoc(ref).then(s => s.exists()).catch(() => false), 8000).catch(() => false);
  if (existuje) return;
  await withTimeout(fsMod.setDoc(ref, {
    datum: fsMod.Timestamp.fromMillis(z.datum),
    tema: z.tema,
    popis: z.popis,
    delka: z.delka,
    ucast: z.ucast,
    zapsal: fb.auth.currentUser.email,
    zapsalUid: z.zapsalUid,
    zapsalJmeno: z.zapsalJmeno,
    zapsano: fsMod.serverTimestamp()
  }), 15000);
}

async function flushPopFronta() {
  if (popOdesilani || !fb || !state.user || !navigator.onLine || !fb.auth.currentUser) { renderPopFronta(); return; }
  popOdesilani = true;
  try {
    for (const z of popFronta().filter(x => x.zapsalUid === state.user.uid)) {
      try {
        await odesliPop(z);
        setPopFronta(popFronta().filter(x => x.id !== z.id));
      } catch (ex) {
        console.warn("Zápis POP zatím nelze odeslat:", ex);
        if (ex.code === "permission-denied" || ex.code === "invalid-argument") {
          setPopFronta(popFronta().filter(x => x.id !== z.id));
          toast("Jeden zápis POP byl odmítnut: " + ex.code, 4000);
        } else break;
      }
    }
  } finally {
    popOdesilani = false;
    renderPopFronta();
  }
}

// ---- Formulář
function renderPopClenove() {
  const box = $("#popClenove");
  if (!box) return;
  const zaskrt = new Set($$("input:checked", box).map(i => i.value));
  if (!adresar.length) {
    box.innerHTML = `<p class="muted small">Seznam členů se načítá…</p>`;
  } else {
    box.innerHTML = adresar.map(c => `
      <label class="funkce-opt"><input type="checkbox" value="${escapeHtml(c.id)}"${zaskrt.has(c.id) ? " checked" : ""}>${escapeHtml(c.jmeno)}${c.id === state.user.uid ? ` <span class="muted small">(vy)</span>` : ""}</label>`).join("");
  }
  updatePopPocet();
}

function updatePopPocet() {
  const n = $$("#popClenove input:checked").length;
  $("#popPocet").textContent = adresar.length ? `(${n} z ${adresar.length})` : "";
  $("#btnPopVsichni").textContent = n && n === adresar.length ? "Zrušit výběr" : "Označit všechny";
}

function prepPopForm() {
  if (!$("#popDatum").value) $("#popDatum").value = localDateTimeValue();
  $("#popError").textContent = "";
  subscribeAdresar();
  renderPopClenove();
}

async function onPopSubmit(e) {
  e.preventDefault();
  if (blokNahled()) return;
  const err = $("#popError");
  err.textContent = "";
  const datumText = $("#popDatum").value;
  const datum = datumText ? new Date(datumText).getTime() : NaN;
  const tema = $("#popTema").value.trim();
  const popis = $("#popPopis").value.trim();
  const delkaText = $("#popDelka").value.trim().replace(",", ".");
  const delka = delkaText ? Number(delkaText) : 0;
  const ids = $$("#popClenove input:checked").map(i => i.value);

  if (!Number.isFinite(datum)) { err.textContent = "Vyplňte datum a čas."; return; }
  if (datum > Date.now() + 24 * 60 * 60 * 1000) { err.textContent = "Datum nesmí být v budoucnosti."; return; }
  if (!tema) { err.textContent = "Napište téma POP."; return; }
  if (!Number.isFinite(delka) || delka < 0 || delka > 24) { err.textContent = "Délka musí být 0–24 hodin."; return; }
  if (!ids.length) { err.textContent = "Zaklikněte, kdo byl přítomen."; return; }
  if (!fb || !fb.auth.currentUser) { err.textContent = "Zapisovat lze až po přihlášení."; return; }

  const ucast = ids.map(id => ({ id, jmeno: (adresar.find(c => c.id === id) || {}).jmeno || "" })).filter(x => x.jmeno);
  const z = {
    id: noveId(), datum, tema, popis, delka: Math.round(delka * 2) / 2, ucast,
    zapsalUid: state.user.uid, zapsalJmeno: state.user.jmeno || state.user.email
  };
  setPopFronta([...popFronta(), z]);

  $("#popForm").reset();
  $("#popDatum").value = "";
  const btn = $("#popSubmit");
  btn.disabled = true;
  await flushPopFronta();
  btn.disabled = false;
  const ceka = popFronta().some(x => x.id === z.id);
  toast(ceka ? `📥 POP uložen v telefonu, odešle se po připojení.` : `✅ Účast odeslána: ${tema} · přítomno ${ucast.length}`, 4000);
  location.hash = canSeePop() ? "#pop" : "#";
}

// ---- Načtení a zobrazení
function popFromDoc(d) {
  const x = d.data();
  const ms = t => (t && t.toMillis ? t.toMillis() : null);
  return {
    id: d.id, datum: ms(x.datum), tema: x.tema || "", popis: x.popis || "", delka: Number(x.delka) || 0,
    ucast: Array.isArray(x.ucast) ? x.ucast.filter(u => u && u.jmeno) : [],
    zapsalUid: x.zapsalUid || "", zapsalJmeno: x.zapsalJmeno || x.zapsal || "", zapsano: ms(x.zapsano)
  };
}

function subscribePop() {
  if (popUnsub || !fb || !state.user) return;
  const { fsMod, db } = fb;
  const q = fsMod.query(fsMod.collection(db, "pop"), fsMod.orderBy("datum", "desc"), fsMod.limit(2000));
  popUnsub = fsMod.onSnapshot(q, snap => {
    popZaznamy = snap.docs.map(popFromDoc);
    popNacteno = true;
    renderPop();
  }, err => {
    console.warn("POP nelze načíst:", err);
    popNacteno = true;
    popZaznamy = [];
    renderPop(err.code === "permission-denied" ? "Nemáte oprávnění zobrazit POP." : "Záznamy se nepodařilo načíst (připojení?).");
  });
}

function unsubscribePop() {
  if (popUnsub) { popUnsub(); popUnsub = null; }
  popZaznamy = [];
  popNacteno = false;
}

const MESICE = ["leden", "únor", "březen", "duben", "květen", "červen", "červenec", "srpen", "září", "říjen", "listopad", "prosinec"];
const DNY = ["ne", "po", "út", "st", "čt", "pá", "so"];

function popRoky() {
  const r = new Set(popZaznamy.filter(z => z.datum).map(z => new Date(z.datum).getFullYear()));
  r.add(new Date().getFullYear());
  return [...r].sort((a, b) => b - a);
}

function renderPopRokSelect() {
  const roky = popRoky();
  if (!popRok || !roky.includes(popRok)) popRok = roky[0];
  const sel = $("#popRok");
  const html = roky.map(r => `<option value="${r}"${r === popRok ? " selected" : ""}>${r}</option>`).join("");
  if (sel.innerHTML !== html) sel.innerHTML = html;
  sel.value = String(popRok);
}

function hodiny(h) {
  if (!h) return "";
  const t = String(h).replace(".", ",");
  return `${t} h`;
}

function renderPop(chyba) {
  if (!$("#popList")) return;
  renderPopFronta();
  $$("[data-pop-tab]").forEach(b => b.classList.toggle("is-active", b.dataset.popTab === popTab));
  if (!popNacteno) {
    $("#popList").innerHTML = `<div class="center-box"><div class="spinner"></div></div>`;
    $("#popEmpty").hidden = true;
    return;
  }
  renderPopRokSelect();
  const rokove = popZaznamy.filter(z => z.datum && new Date(z.datum).getFullYear() === popRok);
  const q = fold($("#popSearch").value.trim());
  if (popTab === "dochazka") { renderPopDochazka(rokove, q, chyba); return; }

  const list = rokove.filter(z => !q || fold(`${z.tema} ${z.popis} ${z.zapsalJmeno} ${z.ucast.map(u => u.jmeno).join(" ")}`).includes(q));
  $("#popEmpty").hidden = list.length > 0;
  $("#popEmpty").textContent = chyba || (q ? "Nic nenalezeno." : `V roce ${popRok} zatím žádná POP.`);

  // seskupit po měsících
  const skupiny = [];
  for (const z of list) {
    const d = new Date(z.datum);
    const klic = d.getMonth();
    let s = skupiny[skupiny.length - 1];
    if (!s || s.klic !== klic) { s = { klic, nazev: `${MESICE[klic]} ${d.getFullYear()}`, polozky: [] }; skupiny.push(s); }
    s.polozky.push(z);
  }

  const celkem = adresar.length;
  $("#popList").innerHTML = skupiny.map(s => {
    const hod = s.polozky.reduce((a, z) => a + z.delka, 0);
    return `
    <div class="pop-mesic">
      <h3 class="pop-mesic-nazev">${s.nazev}<span class="muted"> · ${s.polozky.length} POP${hod ? ` · ${hodiny(hod)}` : ""}</span></h3>
      <div class="list">
        ${s.polozky.map(z => {
          const d = new Date(z.datum);
          const cas = d.toLocaleTimeString("cs-CZ", { hour: "2-digit", minute: "2-digit" });
          return `
          <div class="member pop-zaznam" data-pop-id="${escapeHtml(z.id)}">
            <div class="pop-head">
              <div class="pop-datum">
                <span class="pop-den">${d.getDate()}.</span>
                <span class="pop-mes">${d.getMonth() + 1}. · ${DNY[d.getDay()]}</span>
              </div>
              <div class="pop-hlavni">
                <div class="member-name">${escapeHtml(z.tema)}</div>
                <div class="member-email">${cas}${z.delka ? ` · ${hodiny(z.delka)}` : ""} · 👥 ${z.ucast.length}${celkem ? ` z ${celkem}` : ""}</div>
              </div>
            </div>
            ${z.popis ? `<p class="pop-popis">${escapeHtml(z.popis)}</p>` : ""}
            <div class="pop-ucast">${z.ucast.map(u => `<span class="funkce-badge">${escapeHtml(u.jmeno)}</span>`).join("")}</div>
            <p class="muted small pd-meta">Účast odeslal ${escapeHtml(z.zapsalJmeno)}${z.zapsano ? ` · ${fmtDatumCas(z.zapsano)}` : ""}</p>
            ${popMuzeMazat(z) ? `<div class="member-actions"><button class="btn btn-danger" data-pop-act="smazat" type="button">Smazat</button></div>` : ""}
          </div>`;
        }).join("")}
      </div>
    </div>`;
  }).join("");
}

function renderPopDochazka(rokove, q, chyba) {
  const pocetPop = rokove.length;
  const lide = adresar.map(c => {
    const jm = fold(c.jmeno);
    const byl = rokove.filter(z => z.ucast.some(u => (u.id ? u.id === c.id : fold(u.jmeno) === jm)));
    const posl = byl[0] || null; // rokove jsou seřazené od nejnovějších
    return { ...c, pocet: byl.length, hod: byl.reduce((a, z) => a + z.delka, 0), posl };
  }).sort((a, b) => b.pocet - a.pocet || a.jmeno.localeCompare(b.jmeno, "cs"));
  const list = lide.filter(c => !q || fold(c.jmeno).includes(q));

  $("#popEmpty").hidden = list.length > 0;
  $("#popEmpty").textContent = chyba || (q ? "Nic nenalezeno." : "Seznam členů se načítá…");
  $("#popList").innerHTML = `
    <p class="pd-clenove-info muted">Rok ${popRok}: ${pocetPop} POP celkem${rokove.reduce((a, z) => a + z.delka, 0) ? ` · ${hodiny(rokove.reduce((a, z) => a + z.delka, 0))}` : ""}</p>
    <div class="list">
    ${list.map(c => {
      const pct = pocetPop ? Math.round(c.pocet / pocetPop * 100) : 0;
      const nizka = pocetPop > 0 && pct < 50;
      return `
      <div class="member pop-dochazka${nizka ? " pd-stare" : ""}">
        <div class="pd-head">
          <div>
            <div class="member-name">${escapeHtml(c.jmeno)}</div>
            <div class="member-email">${c.posl ? `Naposledy ${new Date(c.posl.datum).toLocaleDateString("cs-CZ")} · ${escapeHtml(c.posl.tema)}` : "Letos zatím na žádné POP"}${c.hod ? ` · ${hodiny(c.hod)}` : ""}</div>
          </div>
          <span class="pop-pct">${c.pocet}/${pocetPop}<small>${pct} %</small></span>
        </div>
        <div class="pop-bar"><span style="width:${pct}%"></span></div>
      </div>`;
    }).join("")}
    </div>`;
}

async function onPopAction(e) {
  const el = e.target.closest("[data-pop-act]");
  if (!el) return;
  if (blokNahled()) return;
  const z = popZaznamy.find(x => x.id === el.closest("[data-pop-id]").dataset.popId);
  if (!z || !popMuzeMazat(z)) return;
  if (!confirm(`Smazat POP „${z.tema}“ z ${new Date(z.datum).toLocaleDateString("cs-CZ")}? Nejde to vrátit.`)) return;
  el.disabled = true;
  try {
    await fb.fsMod.deleteDoc(fb.fsMod.doc(fb.db, "pop", z.id));
    toast("Záznam POP smazán.");
  } catch (ex) {
    console.error(ex);
    toast("Smazání se nezdařilo: " + (ex.code || ex.message), 4000);
    el.disabled = false;
  }
}

// Export do Excelu: tabulka POP × členové (✓ = přítomen) + souhrn
function exportPopCsv() {
  const rokove = popZaznamy.filter(z => z.datum && new Date(z.datum).getFullYear() === popRok)
    .sort((a, b) => a.datum - b.datum);
  // členové: aktuální seznam + kdo byl na POP a už v seznamu není
  const lide = adresar.map(c => ({ id: c.id, jmeno: c.jmeno }));
  rokove.forEach(z => z.ucast.forEach(u => {
    if (!lide.some(c => (u.id && c.id === u.id) || c.jmeno === u.jmeno)) lide.push({ id: u.id, jmeno: u.jmeno });
  }));
  const byl = (z, c) => z.ucast.some(u => (u.id && u.id === c.id) || u.jmeno === c.jmeno);

  const q = v => `"${String(v ?? "").replace(/"/g, '""')}"`;
  const rows = [["Datum", "Čas", "Téma", "Co se dělalo", "Délka (h)", "Počet přítomných", "Účast odeslal", ...lide.map(c => c.jmeno)]];
  rokove.forEach(z => {
    const d = new Date(z.datum);
    rows.push([
      d.toLocaleDateString("cs-CZ"), d.toLocaleTimeString("cs-CZ", { hour: "2-digit", minute: "2-digit" }),
      z.tema, z.popis, z.delka ? String(z.delka).replace(".", ",") : "", z.ucast.length, z.zapsalJmeno,
      ...lide.map(c => (byl(z, c) ? "✓" : ""))
    ]);
  });
  rows.push([]);
  rows.push(["Souhrn", "", "", "", "", "", "Počet POP", ...lide.map(c => rokove.filter(z => byl(z, c)).length)]);
  rows.push(["", "", "", "", "", "", "Účast %", ...lide.map(c => rokove.length ? Math.round(rokove.filter(z => byl(z, c)).length / rokove.length * 100) + " %" : "")]);

  const csv = "﻿" + rows.map(r => r.map(q).join(";")).join("\r\n");
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([csv], { type: "text/csv;charset=utf-8" }));
  a.download = `pop-${popRok}.csv`;
  document.body.appendChild(a);
  a.click();
  setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
}

// ---------------------------------------------------------------------
// Pohotovost (hotovost) – zápis po celých hodinách, zobrazení jako v Excelu:
//   den = časová osa (funkce pod sebou, 24 hodin vedle sebe), měsíc = pruhy.
//   CAS 20 vždy (6 míst), DA jen ve dny, které aktivuje správce / velitel
//   jednotky (4 místa). POP bloky označuje správce / velitel jednotky.
//   Člen se zapisuje a odepisuje sám jen do 23:59 předchozího dne,
//   pak je den zamčený a mění ho jen správce a velitel jednotky.
// ---------------------------------------------------------------------
const HOT_VOZY = [["cas", "CAS 20"], ["da", "DA"]];
const HOT_POZICE = [
  ["strojnik", "Strojník"], ["velitel", "Velitel"],
  ["hasic1", "Hasič 1"], ["hasic2", "Hasič 2"], ["hasic3", "Hasič 3"], ["hasic4", "Hasič 4"]
];
const HOT_DOPREDU = 28; // dní dopředu
let hotZapisy = [];
let hotDA = {};
let hotPop = {};          // datum → [{od, do}]
let hotNacteno = false;
let hotUnsubs = [];
let hotMesic = 0;         // posun měsíce od aktuálního (-2 … +1)
let hotVyber = null;      // co je otevřené v detailu dne
let hodinyRok = new Date().getFullYear();
let hodinyMesic = new Date().getMonth();
let hodinyData = null;

const pad2 = n => String(n).padStart(2, "0");
const dStr = d => `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
const dZ = s => { const [y, m, d] = s.split("-").map(Number); return new Date(y, m - 1, d); };
const dPlus = (d, n) => new Date(d.getFullYear(), d.getMonth(), d.getDate() + n);
const dnes = () => dStr(new Date());
const DNY_PLNE = ["neděle", "pondělí", "úterý", "středa", "čtvrtek", "pátek", "sobota"];

function canRidit() { return canSeePop(); } // správce nebo velitel jednotky
function pozVozu(v) { return v === "da" ? HOT_POZICE.slice(0, 4) : HOT_POZICE; }
function vozNazev(v) { return (HOT_VOZY.find(x => x[0] === v) || [v, v])[1]; }
function pozNazev(p) { return (HOT_POZICE.find(x => x[0] === p) || [p, p])[1]; }
function casText(z) { return `${z.od}–${z.do} h`; }
function prijmeni(j) { const c = String(j || "").trim().split(/\s+/); return c[c.length - 1] || j; }
function hotDenDatum() {
  const [, arg] = location.hash.replace(/^#/, "").split("/");
  return /^\d{4}-\d{2}-\d{2}$/.test(arg || "") ? arg : dnes();
}

function smiPozici(u, pozice) {
  const f = funkceOf(u);
  if (pozice === "velitel") return f.includes("velitel-druzstva") || f.includes("velitel-jednotky");
  if (pozice === "strojnik") return f.includes("strojnik");
  return true;
}

// Den je pro běžného člena otevřený do 23:59 předchozího dne
function denOtevreny(datum) {
  return datum >= dStr(dPlus(new Date(), 1)) && datum <= dStr(dPlus(new Date(), HOT_DOPREDU));
}

// ---- Načítání
function subscribeHot() {
  if (hotUnsubs.length || !fb || !state.user) return;
  const { fsMod, db } = fb;
  const t = new Date();
  const od = dStr(new Date(t.getFullYear(), t.getMonth() - 2, 1));
  const chyba = co => err => { console.warn(co, err); hotNacteno = true; renderHotVse(); };
  hotUnsubs.push(fsMod.onSnapshot(
    fsMod.query(fsMod.collection(db, "pohotovost"), fsMod.where("datum", ">=", od)),
    snap => { hotZapisy = snap.docs.map(d => ({ id: d.id, ...d.data() })); hotNacteno = true; renderHotVse(); },
    chyba("Pohotovost nelze načíst:")));
  hotUnsubs.push(fsMod.onSnapshot(fsMod.collection(db, "pohotovostDA"), snap => {
    hotDA = {};
    snap.docs.forEach(d => { if (d.data().aktivni) hotDA[d.id] = true; });
    renderHotVse();
  }, chyba("Aktivace DA nelze načíst:")));
  hotUnsubs.push(fsMod.onSnapshot(fsMod.collection(db, "pohotovostPop"), snap => {
    hotPop = {};
    snap.docs.forEach(d => { const b = d.data().bloky; if (Array.isArray(b) && b.length) hotPop[d.id] = b; });
    renderHotVse();
  }, chyba("POP bloky nelze načíst:")));
}

function unsubscribeHot() {
  hotUnsubs.forEach(u => u());
  hotUnsubs = []; hotZapisy = []; hotDA = {}; hotPop = {}; hotNacteno = false; hodinyData = null;
}

function renderHotVse() {
  renderHotCard();
  const k = currentRouteKey();
  if (k === "pohotovost") renderHotMesic();
  if (k === "pohotovost-den") renderHotDen();
}

// ---- Obsazení
function zapisyDne(datum, vuz) {
  return hotZapisy.filter(z => z.datum === datum && (!vuz || z.vuz === vuz)).sort((a, b) => a.od - b.od);
}
function popV(bloky, h) { return (bloky || []).some(b => b.od <= h && h < b.do); }

function stavVHodine(zapisy, h, bloky) {
  if (popV(bloky, h)) return { pop: true };
  const ted = zapisy.filter(z => z.od <= h && h < z.do);
  const V = ted.some(z => z.pozice === "velitel");
  const S = ted.some(z => z.pozice === "strojnik");
  const H = new Set(ted.filter(z => z.pozice.startsWith("hasic")).map(z => z.pozice)).size;
  return { V, S, H, n: ted.length };
}

function stavInfo(s) {
  if (s.pop) return { cls: "pop", text: "POP", rank: 0 };
  if (!s.n) return { cls: "nic", text: "nikdo", rank: 0 };
  if (!s.S) return { cls: "ko", text: "bez strojníka", rank: 1 };
  if (!s.V) return { cls: "ko", text: "bez velitele", rank: 1 };
  if (s.H < 2) return { cls: "wa", text: `1+${1 + s.H}`, rank: 2 + s.H };
  return { cls: "ok", text: `1+${1 + s.H}`, rank: 4 + s.H };
}

function hodinyStavu(datum, vuz) {
  const z = zapisyDne(datum, vuz);
  return Array.from({ length: 24 }, (_, h) => stavInfo(stavVHodine(z, h, hotPop[datum])));
}

// nejlepší obsazení během dne (+ v kolik hodin)
function stavDne(datum, vuz) {
  let best = { cls: "nic", text: "nikdo", rank: 0 }, hodiny = [];
  hodinyStavu(datum, vuz).forEach((s, h) => {
    if (s.rank > best.rank) { best = s; hodiny = [h]; }
    else if (s.rank === best.rank && s.rank > 0) hodiny.push(h);
  });
  const rozsah = hodiny.length ? `${hodiny[0]}–${hodiny[hodiny.length - 1] + 1} h` : "";
  return { ...best, rozsah };
}

function pruhHtml(datum, vuz, tedH = -1) {
  return `<div class="hot-pruh">${hodinyStavu(datum, vuz)
    .map((s, h) => `<i class="s-${s.cls}${h === tedH ? " is-ted" : ""}"></i>`).join("")}</div>`;
}

// ---- Hlavní obrazovka: aktuální obsazení
function renderHotCard() {
  const card = $("#hotCard");
  if (!card) return;
  if (!state.user || !hotNacteno) { card.hidden = true; return; }
  card.hidden = false;
  const datum = dnes();
  const h = new Date().getHours();
  const vozy = HOT_VOZY.filter(([v]) => v === "cas" || hotDA[datum]);
  const zs = stavDne(dStr(dPlus(new Date(), 1)), "cas");
  card.href = `#pohotovost-den/${datum}`;
  card.innerHTML = vozy.map(([v, nazev]) => {
    const z = zapisyDne(datum, v);
    const s = stavInfo(stavVHodine(z, h, hotPop[datum]));
    return `
      <div class="hot-vuz">
        <div class="hot-vuz-hlava"><strong>${nazev} teď</strong><span class="hot-pill hot-${s.cls}">${s.text}</span></div>
        ${pozVozu(v).map(([p, pn]) => {
          const lide = z.filter(x => x.pozice === p && x.od <= h && h < x.do);
          return `<div class="hot-radek"><span class="muted">${pn}</span><span>${lide.length
            ? lide.map(x => `<strong>${escapeHtml(x.jmeno)}</strong> <span class="muted">do ${x.do}:00</span>`).join(", ")
            : `<span class="hot-volno">volno</span>`}</span></div>`;
        }).join("")}
        ${pruhHtml(datum, v, h)}
        <div class="hot-pruh-osa"><span>0</span><span>6</span><span>12</span><span>18</span><span>24</span></div>
      </div>`;
  }).join("") + `
    <div class="hot-zitra"><span class="hot-pill hot-${zs.cls}">Zítra ${zs.cls === "nic" ? "nikdo" : zs.text}</span><span class="hot-odkaz">Pohotovost ›</span></div>`;
}

// ---- Měsíc: pro každý den pruh 24 hodin (CAS 20)
function renderHotMesic() {
  if (!$("#hotMesic")) return;
  const t = new Date();
  const prvni = new Date(t.getFullYear(), t.getMonth() + hotMesic, 1);
  const pocet = new Date(prvni.getFullYear(), prvni.getMonth() + 1, 0).getDate();
  $("#hotMesicNazev").textContent = `${MESICE[prvni.getMonth()].replace(/^./, c => c.toUpperCase())} ${prvni.getFullYear()}`;
  $("#btnHotPred").disabled = hotMesic <= -2;
  $("#btnHotDal").disabled = hotMesic >= 1;
  if (!hotNacteno) { $("#hotMesic").innerHTML = `<div class="center-box"><div class="spinner"></div></div>`; return; }
  const dnesS = dnes();
  const zitra = dStr(dPlus(t, 1));
  $("#hotMesic").innerHTML = `
    <div class="hot-mden hot-mden-osa"><span></span><div class="hot-pruh-osa"><span>0</span><span>6</span><span>12</span><span>18</span><span>24</span></div><span></span></div>` +
    Array.from({ length: pocet }, (_, i) => {
      const d = new Date(prvni.getFullYear(), prvni.getMonth(), i + 1);
      const datum = dStr(d);
      const ja = zapisyDne(datum).some(x => x.uid === mojeUid());
      const vik = d.getDay() === 0 || d.getDay() === 6;
      return `
      <a class="hot-mden${datum === dnesS ? " is-dnes" : ""}${vik ? " is-vikend" : ""}" href="#pohotovost-den/${datum}">
        <span class="hot-mden-nazev">${DNY[d.getDay()]} ${d.getDate()}.</span>
        ${pruhHtml(datum, "cas", datum === dnesS ? t.getHours() : -1)}
        <span class="hot-mden-zn">${ja ? "👤" : ""}${hotDA[datum] ? `<b class="hot-da-zn">DA</b>` : ""}${datum < zitra ? "🔒" : ""}</span>
      </a>`;
    }).join("");
}

// ---- Detail dne: časová osa
function osaHtml(datum, v) {
  const z = zapisyDne(datum, v);
  const bloky = hotPop[datum] || [];
  const tick = `<span></span>` + Array.from({ length: 24 }, (_, h) =>
    `<span class="hot-osa-tick${h % 6 === 0 ? " h6" : ""}">${h % 3 === 0 ? h : ""}</span>`).join("");
  const radky = pozVozu(v).map(([p, pn]) => {
    const vlastnik = Array.from({ length: 24 }, (_, h) => {
      const bi = bloky.findIndex(b => b.od <= h && h < b.do);
      if (bi >= 0) return "pop" + bi;
      const x = z.find(x => x.pozice === p && x.od <= h && h < x.do);
      return x ? "z" + x.id : "";
    });
    let html = `<span class="hot-osa-lb">${pn}</span>`;
    for (let h = 0; h < 24;) {
      const k = vlastnik[h];
      let e = h + 1;
      while (k && e < 24 && vlastnik[e] === k) e++;
      if (!k) {
        html += `<button type="button" class="hot-prazdne${h % 6 === 0 ? " h6" : ""}" data-hot-act="prazdne" data-vuz="${v}" data-pozice="${p}" data-h="${h}" aria-label="${pn} ${h}:00 volno"></button>`;
      } else if (k.startsWith("pop")) {
        html += `<button type="button" class="hot-bar is-pop" style="grid-column:span ${e - h}" data-hot-act="pop-detail" data-i="${k.slice(3)}">POP</button>`;
      } else {
        const x = z.find(x => "z" + x.id === k);
        const moje = x.uid === mojeUid();
        html += `<button type="button" class="hot-bar${moje ? " is-moje" : ""}" style="grid-column:span ${e - h}" data-hot-act="zapis" data-id="${escapeHtml(x.id)}" title="${escapeHtml(x.jmeno)} ${casText(x)}">${escapeHtml(moje ? "Vy" : prijmeni(x.jmeno))}</button>`;
      }
      h = e;
    }
    return html;
  }).join("");
  const stav = `<span class="hot-osa-lb">Stav</span>` + hodinyStavu(datum, v)
    .map(s => `<i class="hot-osa-stav s-${s.cls}"></i>`).join("");
  return `<div class="hot-osa">${tick}${radky}${stav}</div>`;
}

// neobsazené úseky dne: nikdo v CAS ani v aktivním DA a není POP
function mezeryDne(datum, odHod = 0) {
  const z = zapisyDne(datum).filter(x => x.vuz === "cas" || hotDA[datum]);
  const r = [];
  for (let h = odHod; h < 24; h++) {
    if (popV(hotPop[datum], h) || z.some(x => x.od <= h && h < x.do)) continue;
    const posl = r[r.length - 1];
    if (posl && posl.do === h) posl.do = h + 1;
    else r.push({ od: h, do: h + 1 });
  }
  return r;
}

// po klepnutí na ranní oznámení (#pohotovost-den/DATUM/mezery) hned ukázat chybějící hodiny
function ukazMezery(datum) {
  history.replaceState(null, "", `#pohotovost-den/${datum}`);
  const dlg = $("#mezeryDlg");
  if (!dlg || dlg.open) return;
  const d = dZ(datum);
  const mez = mezeryDne(datum, 6); // stejně jako ranní oznámení: od 6:00 do půlnoci
  const ted = Date.now();
  const konec = h => new Date(d.getFullYear(), d.getMonth(), d.getDate(), h).getTime();
  const celkem = mez.reduce((a, x) => a + x.do - x.od, 0);
  $("#mezeryNadpis").textContent = mez.length ? `🚨 Hotovost ${d.getDate()}. ${d.getMonth() + 1}. neobsazena` : `🟢 Hotovost ${d.getDate()}. ${d.getMonth() + 1}. je obsazena`;
  $("#mezeryObsah").innerHTML = mez.length
    ? `<p class="muted small">Od 6:00 do půlnoci není nikdo zapsaný v těchto hodinách (celkem ${celkem} h):</p>
       <div class="mezery-seznam">${mez.map(x => `<div class="mezery-usek${konec(x.do) <= ted ? " is-pryc" : ""}"><b>${x.od}:00 – ${x.do}:00</b><span>${x.do - x.od} h${konec(x.do) <= ted ? " · uplynulo" : ""}</span></div>`).join("")}</div>`
    : `<p class="muted">Mezitím se všechny hodiny zaplnily.</p>`;
  dlg.showModal();
}

function renderHotDen() {
  const box = $("#hotDen");
  if (!box) return;
  const datum = hotDenDatum();
  const d = dZ(datum);
  setTitle(`${DNY_PLNE[d.getDay()]} ${d.getDate()}. ${d.getMonth() + 1}.`.replace(/^./, c => c.toUpperCase()));
  if (!hotNacteno) { box.innerHTML = `<div class="center-box"><div class="spinner"></div></div>`; return; }
  if (location.hash.split("/")[2] === "mezery") setTimeout(() => ukazMezery(datum), 0);
  const u = ucet();
  const ridi = canRidit();
  const otevreny = denOtevreny(datum);
  const vcera = dPlus(d, -1);
  const info = ridi
    ? (otevreny ? "" : `🔒 Pro členy uzavřeno. Jako ${u.role === "admin" ? "správce" : "velitel jednotky"} můžete zápisy upravovat.`)
    : (otevreny ? `Zapsat se nebo odepsat můžete do ${vcera.getDate()}. ${vcera.getMonth() + 1}. 23:59. Klepněte na volné místo v řádku.`
      : `🔒 ${datum < dStr(dPlus(new Date(), 1)) ? "Den je uzavřený." : "Zapisovat lze nejvýš 4 týdny dopředu."} Změny dělá správce nebo velitel jednotky.`);
  const smena = shiftFor(new Date(d.getFullYear(), d.getMonth(), d.getDate(), 12));
  const vozy = HOT_VOZY.filter(([v]) => v === "cas" || hotDA[datum]);
  const panelVuz = hotVyber ? (hotVyber.vuz || "cas") : null;

  box.innerHTML = `
    <div class="hot-nav">
      <button type="button" class="btn btn-small" data-hot-act="den" data-posun="-1" aria-label="Předchozí den">‹</button>
      <strong>${d.getDate()}. ${d.getMonth() + 1}. ${d.getFullYear()} <span class="muted">· směna ${smena}</span></strong>
      <button type="button" class="btn btn-small" data-hot-act="den" data-posun="1" aria-label="Další den">›</button>
    </div>
    ${info ? `<p class="muted small hot-info">${info}</p>` : ""}
    ${vozy.map(([v, nazev]) => {
      const s = stavDne(datum, v);
      return `
      <div class="text-card hot-vuz-karta">
        <div class="hot-vuz-hlava"><h3>${nazev}</h3>${s.rank ? `<span class="hot-pill hot-${s.cls}">${s.text}</span><small class="muted">${s.rozsah}</small>` : `<span class="hot-pill hot-nic">nikdo</span>`}</div>
        ${osaHtml(datum, v)}
      </div>
      ${panelVuz === v ? hotPanelHtml(datum, ridi, otevreny) : ""}`;
    }).join("")}
    ${hotVyber && !vozy.some(([v]) => v === panelVuz) ? hotPanelHtml(datum, ridi, otevreny) : ""}
    <div class="hot-akce">
      ${(ridi || otevreny) && !hotVyber ? `<button type="button" class="btn btn-primary" data-hot-act="novy">＋ ${ridi ? "Zapsat" : "Zapsat se"}</button>` : ""}
      ${ridi && !hotVyber ? `<button type="button" class="btn" data-hot-act="pop-novy">📚 Označit POP</button>
        <button type="button" class="btn" data-hot-act="${hotDA[datum] ? "da-off" : "da-on"}">${hotDA[datum] ? "DA deaktivovat" : "🚐 Aktivovat DA"}</button>` : ""}
    </div>
    <p class="muted small hot-legenda"><i class="s-ok"></i> 1+3 a víc <i class="s-wa"></i> neúplné <i class="s-ko"></i> bez velitele / strojníka <i class="s-nic"></i> nikdo <i class="s-pop"></i> POP</p>`;
}

function selectHod(name, od, doH, vybrano) {
  let o = "";
  for (let h = od; h <= doH; h++) o += `<option value="${h}"${h === vybrano ? " selected" : ""}>${h}:00</option>`;
  return `<select data-hot-f="${name}">${o}</select>`;
}

function hotPanelHtml(datum, ridi, otevreny) {
  const v = hotVyber;
  const zavrit = `<button type="button" class="btn btn-small" data-hot-act="zavrit">Zavřít</button>`;
  if (v.typ === "zapis") {
    const z = hotZapisy.find(x => x.id === v.id);
    if (!z) return "";
    const moje = z.uid === mojeUid();
    const smaze = ridi || (moje && otevreny);
    return `
      <div class="text-card hot-panel">
        <h3>${moje ? "Váš zápis" : escapeHtml(z.jmeno)}</h3>
        <p>${vozNazev(z.vuz)} · ${pozNazev(z.pozice)} · <strong>${casText(z)}</strong></p>
        ${z.poznamka ? `<p class="muted">${escapeHtml(z.poznamka)}</p>` : ""}
        <div class="hot-form-btns">
          ${smaze ? `<button type="button" class="btn btn-small btn-danger" data-hot-act="smazat" data-id="${escapeHtml(z.id)}">${moje ? "Odepsat se" : "Odebrat"}</button>` : ""}
          ${zavrit}
        </div>
        ${!smaze && moje ? `<p class="muted small">Den je uzavřený – odepsat vás může správce nebo velitel jednotky.</p>` : ""}
      </div>`;
  }
  if (v.typ === "pop") {
    const b = (hotPop[datum] || [])[v.i];
    if (!b) return "";
    return `
      <div class="text-card hot-panel">
        <h3>📚 POP ${b.od}–${b.do} h</h3>
        <p class="muted">Hodiny POP se do pohotovosti nezapočítávají.</p>
        <div class="hot-form-btns">
          ${ridi ? `<button type="button" class="btn btn-small btn-danger" data-hot-act="pop-smazat">Odebrat POP</button>` : ""}
          ${zavrit}
        </div>
      </div>`;
  }
  if (v.typ === "popForm") {
    return `
      <form class="text-card hot-panel hot-form" data-hot-form="pop">
        <h3>📚 Označit POP</h3>
        <div class="hot-form-cas">
          <label>Od ${selectHod("od", 0, 23, 18)}</label>
          <label>Do ${selectHod("do", 1, 24, 20)}</label>
        </div>
        <p class="form-error" data-hot-chyba role="alert"></p>
        <div class="hot-form-btns"><button type="submit" class="btn btn-primary btn-small">Uložit</button>${zavrit}</div>
      </form>`;
  }
  // formulář zápisu
  const vozy = HOT_VOZY.filter(([x]) => x === "cas" || hotDA[datum]);
  const clen = ridi ? `
    <label>Člen
      <select data-hot-f="uid">${adresar.map(c => `<option value="${escapeHtml(c.id)}"${c.id === (v.uid || state.user.uid) ? " selected" : ""}>${escapeHtml(c.jmeno)}</option>`).join("")}</select>
    </label>` : "";
  return `
    <form class="text-card hot-panel hot-form" data-hot-form="zapis">
      <h3>${ridi ? "Zapsat do pohotovosti" : "Zapsat se"}</h3>
      ${clen}
      <div class="hot-form-cas">
        <label>Vůz <select data-hot-f="vuz">${vozy.map(([x, n]) => `<option value="${x}"${x === v.vuz ? " selected" : ""}>${n}</option>`).join("")}</select></label>
        <label>Místo <select data-hot-f="pozice">${pozVozu(v.vuz).map(([p, n]) => `<option value="${p}"${p === v.pozice ? " selected" : ""}>${n}</option>`).join("")}</select></label>
        <label>Od ${selectHod("od", 0, 23, v.od)}</label>
        <label>Do ${selectHod("do", 1, 24, v.do)}</label>
      </div>
      <label>Poznámka (nepovinné)
        <input type="text" data-hot-f="poznamka" maxlength="100" autocomplete="off">
      </label>
      <p class="form-error" data-hot-chyba role="alert"></p>
      <div class="hot-form-btns"><button type="submit" class="btn btn-primary btn-small">Uložit</button>${zavrit}</div>
    </form>`;
}

// konec volného úseku od hodiny h v daném řádku
function konecVolna(datum, vuz, pozice, h) {
  const z = zapisyDne(datum, vuz).filter(x => x.pozice === pozice);
  let e = h;
  while (e < 24 && !z.some(x => x.od <= e && e < x.do) && !popV(hotPop[datum], e)) e++;
  return Math.max(e, h + 1);
}

function otevriPanel(vyber) {
  hotVyber = vyber;
  if (vyber && vyber.typ === "form") subscribeAdresar();
  renderHotDen();
  const p = $("#hotDen .hot-panel");
  if (p) p.scrollIntoView({ block: "nearest", behavior: "smooth" });
}

async function onHotDenClick(e) {
  const el = e.target.closest("[data-hot-act]");
  if (!el) return;
  const act = el.dataset.hotAct;
  const datum = hotDenDatum();
  const ridi = canRidit();
  if (act === "den") {
    hotVyber = null;
    location.hash = `#pohotovost-den/${dStr(dPlus(dZ(datum), Number(el.dataset.posun)))}`;
    return;
  }
  if (act === "zavrit") { otevriPanel(null); return; }
  if (act === "zapis") { otevriPanel({ typ: "zapis", id: el.dataset.id, vuz: hotZapisy.find(x => x.id === el.dataset.id)?.vuz }); return; }
  if (act === "pop-detail") { otevriPanel({ typ: "pop", i: Number(el.dataset.i), vuz: "cas" }); return; }
  if (act === "prazdne" || act === "novy") {
    if (!ridi && !denOtevreny(datum)) {
      toast(datum < dStr(dPlus(new Date(), 1)) ? "🔒 Den je uzavřený – změny dělá správce nebo velitel jednotky." : "Zapisovat lze nejvýš 4 týdny dopředu.", 4000);
      return;
    }
    let vuz = "cas", pozice, h = 6;
    if (act === "prazdne") { vuz = el.dataset.vuz; pozice = el.dataset.pozice; h = Number(el.dataset.h); }
    else pozice = (pozVozu("cas").find(([p]) => ridi || smiPozici(ucet(), p)) || ["hasic1"])[0];
    if (!ridi && !smiPozici(ucet(), pozice)) {
      toast(`Na místo ${pozNazev(pozice)} se zapisuje jen člen s touto funkcí.`, 4000);
      return;
    }
    otevriPanel({ typ: "form", vuz, pozice, od: h, do: konecVolna(datum, vuz, pozice, h) });
    return;
  }
  if (act === "pop-novy") { otevriPanel({ typ: "popForm", vuz: "cas" }); return; }

  if (blokNahled()) return;
  const { fsMod, db } = fb;
  el.disabled = true;
  try {
    if (act === "smazat") {
      const z = hotZapisy.find(x => x.id === el.dataset.id);
      if (!z) return;
      const kdo = z.uid === mojeUid() ? "Odepsat se" : `Odebrat ${z.jmeno}`;
      if (!confirm(`${kdo} z pohotovosti (${vozNazev(z.vuz)}, ${pozNazev(z.pozice)}, ${casText(z)})?`)) { el.disabled = false; return; }
      await withTimeout(fsMod.deleteDoc(fsMod.doc(db, "pohotovost", z.id)), 15000);
      hotVyber = null;
      toast("Zápis odebrán.");
    } else if (act === "pop-smazat") {
      const bloky = (hotPop[datum] || []).filter((_, i) => i !== hotVyber.i);
      await ulozPop(datum, bloky);
      hotVyber = null;
      toast("POP odebráno.");
    } else if (act === "da-on" || act === "da-off") {
      const on = act === "da-on";
      if (!on && zapisyDne(datum, "da").length && !confirm("Na DA už jsou zapsaní lidé. Jejich zápisy zůstanou, jen se DA přestane zobrazovat. Pokračovat?")) { el.disabled = false; return; }
      await withTimeout(fsMod.setDoc(fsMod.doc(db, "pohotovostDA", datum), {
        aktivni: on, zmenil: fb.auth.currentUser.email, zmeneno: fsMod.serverTimestamp()
      }), 15000);
      toast(on ? "DA je na tento den aktivní." : "DA deaktivováno.");
    }
    renderHotDen();
  } catch (ex) {
    console.error(ex);
    toast("Nepodařilo se: " + (ex.code === "permission-denied" ? "den je už uzavřený nebo nemáte oprávnění." : (ex.code || ex.message)), 5000);
    el.disabled = false;
  }
}

async function ulozPop(datum, bloky) {
  const { fsMod, db } = fb;
  await withTimeout(fsMod.setDoc(fsMod.doc(db, "pohotovostPop", datum), {
    bloky: bloky.map(b => ({ od: b.od, do: b.do })), zmenil: fb.auth.currentUser.email, zmeneno: fsMod.serverTimestamp()
  }), 15000);
}

// změna vozu ve formuláři → jiný seznam míst
function onHotDenChange(e) {
  const sel = e.target.closest('[data-hot-f="vuz"]');
  if (!sel || !hotVyber) return;
  const form = sel.closest("form");
  const pSel = form.querySelector('[data-hot-f="pozice"]');
  const p = pSel.value;
  pSel.innerHTML = pozVozu(sel.value).map(([x, n]) => `<option value="${x}"${x === p ? " selected" : ""}>${n}</option>`).join("");
}

async function onHotFormSubmit(e) {
  const form = e.target.closest("[data-hot-form]");
  if (!form) return;
  e.preventDefault();
  if (blokNahled()) return;
  const datum = hotDenDatum();
  const f = n => form.querySelector(`[data-hot-f="${n}"]`);
  const chyba = form.querySelector("[data-hot-chyba]");
  chyba.textContent = "";
  const od = Number(f("od").value), doH = Number(f("do").value);
  if (!(od < doH)) { chyba.textContent = "Konec musí být později než začátek."; return; }
  const prekryv = (a, b) => a.od < b.do && b.od < a.do;
  const nove = { od, do: doH };
  const btn = form.querySelector("[type=submit]");

  if (form.dataset.hotForm === "pop") {
    const bloky = hotPop[datum] || [];
    if (bloky.some(b => prekryv(b, nove))) { chyba.textContent = "V tu dobu už je POP označené."; return; }
    btn.disabled = true;
    try {
      await ulozPop(datum, [...bloky, nove].sort((a, b) => a.od - b.od));
      hotVyber = null;
      toast(`📚 POP ${od}–${doH} h označeno.`);
      renderHotDen();
    } catch (ex) {
      console.error(ex);
      chyba.textContent = ex.code === "permission-denied" ? "Nemáte oprávnění." : "Uložení se nezdařilo (připojení?).";
      btn.disabled = false;
    }
    return;
  }

  const ridi = canRidit();
  const uid = ridi ? f("uid").value : state.user.uid;
  const jmeno = ridi ? ((adresar.find(c => c.id === uid) || {}).jmeno || "") : (state.user.jmeno || state.user.email);
  const vuz = f("vuz").value, pozice = f("pozice").value;
  const poznamka = f("poznamka").value.trim();
  if (!uid || !jmeno) { chyba.textContent = "Vyberte člena."; return; }
  if (!ridi && !denOtevreny(datum)) { chyba.textContent = "Den je už uzavřený."; return; }
  if (!ridi && !smiPozici(ucet(), pozice)) { chyba.textContent = `Na místo ${pozNazev(pozice)} nemáte funkci.`; return; }
  if ((hotPop[datum] || []).some(b => prekryv(b, nove))) { chyba.textContent = "V tu dobu je POP – vyberte jiný čas."; return; }
  const misto = zapisyDne(datum, vuz).find(x => x.pozice === pozice && prekryv(x, nove));
  if (misto) { chyba.textContent = `Místo je v tu dobu obsazené (${misto.jmeno} ${casText(misto)}).`; return; }
  const sam = zapisyDne(datum).find(x => x.uid === uid && prekryv(x, nove));
  if (sam) { chyba.textContent = `${uid === state.user.uid ? "Už jste" : `${sam.jmeno} už je`} v tu dobu zapsán (${vozNazev(sam.vuz)}, ${pozNazev(sam.pozice)} ${casText(sam)}).`; return; }

  btn.disabled = true;
  try {
    const { fsMod, db } = fb;
    await withTimeout(fsMod.setDoc(fsMod.doc(db, "pohotovost", noveId()), {
      datum, den: fsMod.Timestamp.fromDate(dZ(datum)), vuz, pozice, uid, jmeno, od, do: doH, poznamka,
      zapsal: state.user.uid, zapsano: fsMod.serverTimestamp()
    }), 15000);
    hotVyber = null;
    toast(`✅ Zapsáno: ${vozNazev(vuz)}, ${pozNazev(pozice)} ${od}–${doH} h`);
    renderHotDen();
  } catch (ex) {
    console.error(ex);
    chyba.textContent = ex.code === "permission-denied" ? "Zápis odmítnut – den je uzavřený nebo na místo nemáte funkci." : "Uložení se nezdařilo (připojení?).";
    btn.disabled = false;
  }
}

// ---- Evidence hodin: jen odsloužené hodiny, bez hodin POP
function odsluzeneHodiny(z, bloky, ted = Date.now()) {
  const d = dZ(z.datum);
  let n = 0;
  for (let h = z.od; h < z.do; h++) {
    const konec = new Date(d.getFullYear(), d.getMonth(), d.getDate(), h + 1).getTime();
    if (ted >= konec && !popV(bloky, h)) n++;
  }
  return n;
}
const skupina = p => (p === "strojnik" ? "S" : p === "velitel" ? "V" : "H");

async function nactiHodiny() {
  const { fsMod, db } = fb;
  const col = fsMod.collection(db, "pohotovost");
  const q = canRidit()
    ? fsMod.query(col, fsMod.where("datum", ">=", `${hodinyRok}-01-01`), fsMod.where("datum", "<=", `${hodinyRok}-12-31`))
    : fsMod.query(col, fsMod.where("uid", "==", mojeUid()));
  const [snap, popSnap] = await Promise.all([
    withTimeout(fsMod.getDocs(q), 15000),
    withTimeout(fsMod.getDocs(fsMod.collection(db, "pohotovostPop")), 15000)
  ]);
  const pop = {};
  popSnap.docs.forEach(d => { pop[d.id] = d.data().bloky || []; });
  hodinyData = {
    rok: hodinyRok, ridi: canRidit(), pop,
    zapisy: snap.docs.map(d => d.data()).filter(z => z.datum.startsWith(`${hodinyRok}-`))
  };
}

async function prepHodiny() {
  const rokNyni = new Date().getFullYear();
  const roky = [rokNyni + (new Date().getMonth() === 11 ? 1 : 0), rokNyni, rokNyni - 1, rokNyni - 2].filter((r, i, a) => a.indexOf(r) === i);
  $("#hodinyRok").innerHTML = roky.map(r => `<option value="${r}"${r === hodinyRok ? " selected" : ""}>${r}</option>`).join("");
  $("#hodinyMesic").innerHTML = `<option value="-1"${hodinyMesic === -1 ? " selected" : ""}>celý rok</option>` +
    MESICE.map((m, i) => `<option value="${i}"${i === hodinyMesic ? " selected" : ""}>${m}</option>`).join("");
  $("#hodinyVse").hidden = !canRidit();
  $("#hodinyMoje").innerHTML = `<div class="center-box"><div class="spinner"></div></div>`;
  try {
    await nactiHodiny();
    renderHodiny();
  } catch (ex) {
    console.error(ex);
    $("#hodinyMoje").innerHTML = `<p class="empty">Hodiny se nepodařilo načíst (připojení?).</p>`;
  }
}

// souhrn pro zápisy jednoho člena: { S, V, H, celkem, dny, mesice[12] }
function souhrn(zapisy) {
  const r = { S: 0, V: 0, H: 0, celkem: 0, dny: 0, mesice: Array(12).fill(0) };
  const dny = new Set();
  zapisy.forEach(z => {
    const n = odsluzeneHodiny(z, hodinyData.pop[z.datum]);
    if (!n) return;
    r[skupina(z.pozice)] += n;
    r.celkem += n;
    r.mesice[Number(z.datum.slice(5, 7)) - 1] += n;
    dny.add(z.datum);
  });
  r.dny = dny.size;
  return r;
}

function renderHodiny() {
  if (!hodinyData) return;
  const moje = hodinyData.zapisy.filter(z => z.uid === mojeUid());
  const s = souhrn(moje);
  const ted = Date.now();
  const brzy = moje.filter(z => dZ(z.datum).getTime() + z.do * 3600000 > ted)
    .sort((a, b) => a.datum.localeCompare(b.datum) || a.od - b.od);
  $("#hodinyMoje").innerHTML = `
    <div class="text-card hodiny-souhrn">
      <div class="hodiny-velke">${s.celkem} h</div>
      <div class="muted">Moje odsloužené hodiny v roce ${hodinyData.rok}</div>
      <div class="hodiny-funkce"><span>Strojník <b>${s.S} h</b></span><span>Velitel <b>${s.V} h</b></span><span>Hasič <b>${s.H} h</b></span><span>Dny <b>${s.dny}</b></span></div>
    </div>
    <div class="list">
      ${s.mesice.map((h, i) => (h ? `<div class="row hodiny-radek"><span>${MESICE[i]}</span><strong>${h} h</strong></div>` : "")).join("") || `<p class="empty">V roce ${hodinyData.rok} zatím žádné odsloužené hodiny.</p>`}
    </div>
    ${brzy.length ? `<p class="muted small">Naplánováno: ${brzy.map(z => `${dZ(z.datum).getDate()}. ${dZ(z.datum).getMonth() + 1}. ${vozNazev(z.vuz)} ${pozNazev(z.pozice)} ${casText(z)}`).join(" · ")}</p>` : ""}`;

  if (!hodinyData.ridi) return;
  const mes = hodinyMesic;
  const rows = hodinyLide().map(c => {
    const z = hodinyData.zapisy.filter(x => x.uid === c.id && (mes < 0 || Number(x.datum.slice(5, 7)) - 1 === mes));
    return { ...c, ...souhrn(z) };
  }).sort((a, b) => b.celkem - a.celkem || a.jmeno.localeCompare(b.jmeno, "cs"));
  const suma = k => rows.reduce((a, r) => a + r[k], 0);
  $("#hodinyTabulka").innerHTML = `
    <table class="hodiny-tab">
      <thead><tr><th>Člen</th><th title="Strojník">S</th><th title="Velitel">V</th><th title="Hasič">H</th><th>Celkem</th><th>Dny</th></tr></thead>
      <tbody>${rows.map(r => `<tr${r.celkem ? "" : ` class="muted"`}><td>${escapeHtml(r.jmeno)}</td><td>${r.S}</td><td>${r.V}</td><td>${r.H}</td><td><strong>${r.celkem}</strong></td><td>${r.dny}</td></tr>`).join("")}</tbody>
      <tfoot><tr><td>Celkem</td><td>${suma("S")}</td><td>${suma("V")}</td><td>${suma("H")}</td><td><strong>${suma("celkem")}</strong></td><td></td></tr></tfoot>
    </table>
    <p class="muted small">S strojník · V velitel · H hasič. Počítají se jen odsloužené hodiny, POP ne.</p>`;
}

// aktuální členové + kdo má v roce zápis a už v seznamu není
function hodinyLide() {
  const lide = adresar.map(c => ({ id: c.id, jmeno: c.jmeno }));
  (hodinyData ? hodinyData.zapisy : []).forEach(z => {
    if (!lide.some(c => c.id === z.uid)) lide.push({ id: z.uid, jmeno: z.jmeno });
  });
  return lide;
}

function exportHodinyCsv() {
  if (!hodinyData || !hodinyData.ridi) return;
  const q = v => (typeof v === "number" ? String(v) : `"${String(v ?? "").replace(/"/g, '""')}"`);
  const lide = hodinyLide().sort((a, b) => a.jmeno.localeCompare(b.jmeno, "cs"));
  const rows = [["Člen", ...MESICE.map(m => m.replace(/^./, c => c.toUpperCase())), "Celkem", "Strojník", "Velitel", "Hasič", "Dny ve službě"]];
  const sloupce = Array(12).fill(0);
  let S = 0, V = 0, H = 0;
  lide.forEach(c => {
    const s = souhrn(hodinyData.zapisy.filter(x => x.uid === c.id));
    s.mesice.forEach((h, i) => { sloupce[i] += h; });
    S += s.S; V += s.V; H += s.H;
    rows.push([c.jmeno, ...s.mesice, s.celkem, s.S, s.V, s.H, s.dny]);
  });
  rows.push(["Celkem", ...sloupce, sloupce.reduce((a, b) => a + b, 0), S, V, H, ""]);
  const csv = "﻿" + rows.map(r => r.map(q).join(";")).join("\r\n");
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([csv], { type: "text/csv;charset=utf-8" }));
  a.download = `pohotovost-hodiny-${hodinyData.rok}.csv`;
  document.body.appendChild(a);
  a.click();
  setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
}

// ---------------------------------------------------------------------
// Osobní údaje členů – kolekce udaje/{uid}
//   vidí: člen sám, velitel jednotky, správce · mění: člen sám a správce
//   Nic se neukládá do telefonu (jen v paměti, po odchodu ze stránky se zapomene).
// ---------------------------------------------------------------------
const UDAJE_POLE = [
  ["ucet", "Číslo účtu"], ["narozeni", "Datum narození"], ["rc", "Rodné číslo"], ["adresa", "Adresa"],
  ["ridicak", "Řidičák"], ["emailPosta", "E-mail pro poštu"], ["emailGoogle", "E-mail pro Google"],
  ["zamestnavatel", "Zaměstnavatel"], ["ico", "IČO zaměstnavatele"],
  ["boty", "Boty EU"], ["triko", "Triko"], ["rukavice", "Rukavice"]
];
let udajeUid = null;        // čí údaje jsou ve formuláři
let udajeClenu = null;      // { uid: data } pro přehled
let udajeOtevreny = null;   // rozkliknutý člen v přehledu

function zapomenUdaje() {
  udajeClenu = null;
  udajeOtevreny = null;
  udajeUid = null;
  const f = $("#udajeForm");
  if (f) { f.reset(); f.dataset.nacteno = ""; }
  const sez = $("#udajeSeznam");
  if (sez) sez.innerHTML = "";
}

function udajeText(k, v) {
  if (k === "ridicak") return Array.isArray(v) ? v.join(", ") : "";
  if (k === "narozeni" && /^\d{4}-\d{2}-\d{2}$/.test(v || "")) {
    const [y, m, d] = v.split("-").map(Number);
    return `${d}. ${m}. ${y}`;
  }
  return v == null ? "" : String(v);
}

function jmenoUdaje(uid) {
  const c = adresar.find(x => x.id === uid);
  if (c) return c.jmeno;
  if (uid === mojeUid()) return (ucet() && (ucet().jmeno || ucet().email)) || "";
  return (udajeClenu && udajeClenu[uid] && udajeClenu[uid].jmeno) || "člen";
}

async function prepUdaje(arg) {
  const vlastni = !arg || arg === mojeUid();
  const uid = vlastni ? mojeUid() : arg;
  // cizí údaje edituje jen správce
  if (!vlastni && !isAdmin()) { location.hash = "#udaje-clenu"; return; }
  const form = $("#udajeForm");
  const err = $("#udajeError");
  err.textContent = "";
  $("#udajeNadpis").textContent = vlastni ? "Moje údaje" : `Údaje: ${jmenoUdaje(uid)}`;
  $("#udajeInfo").textContent = vlastni
    ? "Údaje vidíte jen vy, velitel jednotky a správce. Měnit je můžete vy a správce."
    : "Upravujete údaje jiného člena jako správce.";
  $("#udajeZmena").textContent = "";
  form.reset();
  udajeUid = uid;
  const btn = $("#udajeSubmit");
  btn.disabled = true;
  btn.textContent = "Načítám…";
  try {
    const { fsMod, db } = fb;
    const snap = await withTimeout(fsMod.getDoc(fsMod.doc(db, "udaje", uid)), 15000);
    if (udajeUid !== uid) return;
    const d = snap.exists() ? snap.data() : {};
    $$("#udajeForm [data-u]").forEach(el => { el.value = d[el.dataset.u] || ""; });
    const rp = new Set(Array.isArray(d.ridicak) ? d.ridicak : []);
    $$("#udajeRidicak input").forEach(c => { c.checked = rp.has(c.value); });
    if (d.zmeneno && d.zmeneno.toDate) {
      $("#udajeZmena").textContent = `Naposledy uloženo ${d.zmeneno.toDate().toLocaleString("cs-CZ")}${d.zmenil ? ` (${d.zmenil})` : ""}.`;
    }
    form.dataset.nacteno = "1";
  } catch (ex) {
    console.error(ex);
    err.textContent = "Údaje se nepodařilo načíst (připojení?).";
  } finally {
    btn.disabled = false;
    btn.textContent = "💾 Uložit údaje";
  }
}

async function onUdajeSubmit(e) {
  e.preventDefault();
  if (blokNahled()) return;
  const err = $("#udajeError");
  err.textContent = "";
  if ($("#udajeForm").dataset.nacteno !== "1") { err.textContent = "Údaje ještě nejsou načtené."; return; }
  const d = {};
  $$("#udajeForm [data-u]").forEach(el => { d[el.dataset.u] = el.value.trim(); });
  d.ridicak = $$("#udajeRidicak input").filter(c => c.checked).map(c => c.value);
  const email = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
  if (d.emailPosta && !email.test(d.emailPosta)) { err.textContent = "E-mail pro poštu nemá správný tvar."; return; }
  if (d.emailGoogle && !email.test(d.emailGoogle)) { err.textContent = "E-mail pro Google nemá správný tvar."; return; }
  if (d.rc && !/^\d{6}\s*\/?\s*\d{3,4}$/.test(d.rc)) { err.textContent = "Rodné číslo zadejte ve tvaru 900101/1234."; return; }
  if (d.rc) d.rc = d.rc.replace(/\s/g, "").replace(/^(\d{6})(\d{3,4})$/, "$1/$2");
  if (d.ico && !/^\d{8}$/.test(d.ico.replace(/\s/g, ""))) { err.textContent = "IČO má 8 číslic."; return; }
  if (d.ico) d.ico = d.ico.replace(/\s/g, "");
  if (d.boty && !/^\d{2}([,.]5)?$/.test(d.boty)) { err.textContent = "Velikost bot zadejte jako číslo, např. 43 nebo 43,5."; return; }
  const uid = udajeUid;
  const btn = $("#udajeSubmit");
  btn.disabled = true;
  btn.textContent = "Ukládám…";
  try {
    const { fsMod, db } = fb;
    await withTimeout(fsMod.setDoc(fsMod.doc(db, "udaje", uid), {
      ...d,
      jmeno: String(jmenoUdaje(uid)).slice(0, 100),
      zmenil: state.user.email,
      zmeneno: fsMod.serverTimestamp()
    }), 15000);
    toast("✅ Údaje uloženy.");
    if (udajeClenu) delete udajeClenu[uid];
    if (uid !== mojeUid()) { location.hash = "#udaje-clenu"; return; }
    prepUdaje();
  } catch (ex) {
    console.error(ex);
    err.textContent = ex.code === "permission-denied" ? "Uložení odmítnuto (zkontrolujte délku údajů)." : "Uložení se nezdařilo (připojení?).";
  } finally {
    btn.disabled = false;
    btn.textContent = "💾 Uložit údaje";
  }
}

async function prepUdajeClenu() {
  subscribeAdresar();
  const box = $("#udajeSeznam");
  box.innerHTML = `<div class="center-box"><div class="spinner"></div></div>`;
  try {
    const { fsMod, db } = fb;
    const snap = await withTimeout(fsMod.getDocs(fsMod.collection(db, "udaje")), 15000);
    udajeClenu = {};
    snap.docs.forEach(d => { udajeClenu[d.id] = d.data(); });
    renderUdajeClenu();
  } catch (ex) {
    console.error(ex);
    box.innerHTML = `<p class="empty">Údaje se nepodařilo načíst (připojení?).</p>`;
  }
}

function udajeLide() {
  const lide = adresar.map(c => ({ id: c.id, jmeno: c.jmeno }));
  Object.keys(udajeClenu || {}).forEach(id => {
    if (!lide.some(c => c.id === id)) lide.push({ id, jmeno: udajeClenu[id].jmeno || "bývalý člen" });
  });
  return lide.sort((a, b) => a.jmeno.localeCompare(b.jmeno, "cs"));
}

function udajeVsechnoText(c, d) {
  return [`Jméno: ${c.jmeno}`, ...UDAJE_POLE.map(([k, n]) => `${n}: ${udajeText(k, d[k])}`)].join("\n");
}

function renderUdajeClenu() {
  const box = $("#udajeSeznam");
  if (!box || !udajeClenu) return;
  const q = fold($("#udajeHledat").value || "");
  const lide = udajeLide();
  const vyplneno = lide.filter(c => udajeClenu[c.id]).length;
  $("#udajePocet").textContent = `Vyplněno ${vyplneno} z ${lide.length} členů. Klepnutím na člena zobrazíte údaje.`;
  const list = lide.filter(c => !q || fold(c.jmeno).includes(q));
  box.innerHTML = list.map(c => {
    const d = udajeClenu[c.id];
    const otevreny = udajeOtevreny === c.id;
    const radky = d && otevreny ? UDAJE_POLE.map(([k, n]) => {
      const v = udajeText(k, d[k]);
      return `<div class="udaje-radek"><span class="muted small">${n}</span><span class="udaje-hodnota">${v ? escapeHtml(v) : `<span class="muted">–</span>`}</span>${v ? `<button type="button" class="btn btn-small" data-ud="kopie" data-id="${escapeHtml(c.id)}" data-k="${k}" aria-label="Kopírovat ${n}">📋</button>` : "<span></span>"}</div>`;
    }).join("") : "";
    return `<div class="udaje-clen${otevreny ? " is-open" : ""}">
      <button type="button" class="udaje-hlava" data-ud="otevrit" data-id="${escapeHtml(c.id)}">
        <span>${escapeHtml(c.jmeno)}</span>
        <span class="${d ? "udaje-ok" : "muted small"}">${d ? "✓ vyplněno" : "nevyplněno"} ${otevreny ? "▲" : "▼"}</span>
      </button>
      ${otevreny ? (d ? `<div class="udaje-detail">${radky}
        <div class="udaje-akce">
          <button type="button" class="btn btn-small" data-ud="kopie-vse" data-id="${escapeHtml(c.id)}">📋 Kopírovat vše</button>
          ${isAdmin() ? `<a class="btn btn-small" href="#udaje/${encodeURIComponent(c.id)}">✏️ Upravit</a>` : ""}
        </div>
        ${d.zmeneno && d.zmeneno.toDate ? `<p class="muted small">Uloženo ${d.zmeneno.toDate().toLocaleString("cs-CZ")}${d.zmenil ? ` · ${escapeHtml(d.zmenil)}` : ""}</p>` : ""}
      </div>` : `<div class="udaje-detail"><p class="muted small">Člen zatím údaje nevyplnil.</p>${isAdmin() ? `<a class="btn btn-small" href="#udaje/${encodeURIComponent(c.id)}">✏️ Vyplnit za člena</a>` : ""}</div>`) : ""}
    </div>`;
  }).join("") || `<p class="empty">Nikdo neodpovídá hledání.</p>`;
}

async function kopiruj(text) {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    const t = document.createElement("textarea");
    t.value = text;
    t.setAttribute("readonly", "");
    t.style.position = "fixed"; t.style.opacity = "0";
    document.body.appendChild(t);
    t.select();
    document.execCommand("copy");
    t.remove();
  }
  toast("📋 Zkopírováno.");
}

function onUdajeSeznamClick(e) {
  const el = e.target.closest("[data-ud]");
  if (!el) return;
  const id = el.dataset.id;
  if (el.dataset.ud === "otevrit") {
    udajeOtevreny = udajeOtevreny === id ? null : id;
    renderUdajeClenu();
    return;
  }
  const d = udajeClenu && udajeClenu[id];
  if (!d) return;
  if (el.dataset.ud === "kopie") kopiruj(udajeText(el.dataset.k, d[el.dataset.k]));
  if (el.dataset.ud === "kopie-vse") kopiruj(udajeVsechnoText(udajeLide().find(c => c.id === id) || { jmeno: d.jmeno || "" }, d));
}

// ---------------------------------------------------------------------
// Správa členů (jen admin)
// ---------------------------------------------------------------------
function isAdmin() {
  const u = ucet();
  return !!(u && u.role === "admin" && fb);
}

// ---- Náhled jako člen (jen správce): aplikace se chová podle funkcí vybraného člena
let nahled = null;

function ucet() {
  return state.user && nahled ? { ...state.user, ...nahled } : state.user;
}

// uid, za koho se aplikace právě dívá (v náhledu prohlížený člen)
function mojeUid() { const u = ucet(); return u ? u.uid : null; }

function blokNahled() {
  if (!nahled) return false;
  toast("V náhledu nelze nic ukládat. Ukončete náhled nahoře.", 3500);
  return true;
}

function startNahled(m) {
  nahled = { uid: m.uid, jmeno: m.jmeno || m.email || "", role: m.role === "admin" ? "admin" : "member", funkce: funkceOf(m) };
  const f = funkceNazvy(nahled.funkce);
  $("#nahledText").textContent = `👁 Náhled jako ${nahled.jmeno}${f.length ? " · " + f.join(", ") : " · bez funkce"}`;
  $("#nahledBar").hidden = false;
  document.body.classList.add("v-nahledu");
  setUserInfo();
  unsubscribePd();
  if (location.hash && location.hash !== "#") location.hash = "#";
  else route();
}

function stopNahled(goto = "#clenove") {
  if (!nahled) return;
  nahled = null;
  $("#nahledBar").hidden = true;
  document.body.classList.remove("v-nahledu");
  setUserInfo();
  unsubscribePd();
  if (goto !== null) {
    if (location.hash !== goto) location.hash = goto;
    else route();
  }
}

// Funkce členů – člen jich může mít více. "Správce" zároveň dává práva admina
// (správa členů a obsahu); ostatní funkce jsou zatím informativní.
const FUNKCE = [
  { id: "hasic",             nazev: "Hasič" },
  { id: "strojnik",          nazev: "Strojník" },
  { id: "velitel-druzstva",  nazev: "Velitel družstva" },
  { id: "velitel-jednotky",  nazev: "Velitel jednotky" },
  { id: "technik-strojni",   nazev: "Technik strojní služby" },
  { id: "technik-technicke", nazev: "Technik technické služby" },
  { id: "technik-chemicke",  nazev: "Technik chemické služby" },
  { id: "spravce",           nazev: "Správce" }
];
const FUNKCE_IDS = FUNKCE.map(f => f.id);

// Funkce člena v pevném pořadí; u starších profilů bez funkcí odvodí Správce z role
function funkceOf(m) {
  const f = Array.isArray(m && m.funkce) ? m.funkce : [];
  const set = new Set(f);
  if (m && m.role === "admin") set.add("spravce");
  return FUNKCE_IDS.filter(id => set.has(id));
}

function funkceNazvy(ids) {
  return ids.map(id => (FUNKCE.find(f => f.id === id) || { nazev: id }).nazev);
}

function roleFor(funkce) {
  return funkce.includes("spravce") ? "admin" : "member";
}

function funkceCheckboxes(selected, lockSpravce = false) {
  return FUNKCE.map(f => {
    const checked = selected.includes(f.id) ? " checked" : "";
    const lock = lockSpravce && f.id === "spravce" ? " disabled" : "";
    return `<label class="funkce-opt${f.id === "spravce" ? " funkce-spravce" : ""}"><input type="checkbox" name="funkce" value="${f.id}"${checked}${lock}>${escapeHtml(f.nazev)}</label>`;
  }).join("");
}

function readFunkce(root) {
  return $$('input[name="funkce"]', root).filter(i => i.checked).map(i => i.value);
}

function funkceBadges(ids) {
  if (!ids.length) return `<span class="funkce-badge funkce-none">Funkce nenastavena</span>`;
  return ids.map(id => `<span class="funkce-badge${id === "spravce" ? " funkce-badge-spravce" : ""}">${escapeHtml(funkceNazvy([id])[0])}</span>`).join("");
}

let members = [];

function randomPassword() {
  const chars = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789!#%&*+-=?";
  const buf = new Uint32Array(32);
  crypto.getRandomValues(buf);
  return [...buf].map(n => chars[n % chars.length]).join("");
}

// Druhá instance Firebase – založení účtu nesmí odhlásit přihlášeného admina
function secondaryAuth() {
  const { appMod, authMod } = fb;
  const existing = appMod.getApps().find(a => a.name === "sprava-clenu");
  const app = existing || appMod.initializeApp(firebaseConfig, "sprava-clenu");
  return authMod.getAuth(app);
}

async function loadMembers() {
  if (!isAdmin()) return;
  const { fsMod, db } = fb;
  $("#memberList").innerHTML = `<div class="center-box"><div class="spinner"></div></div>`;
  try {
    const [usersSnap, invSnap] = await Promise.all([
      fsMod.getDocs(fsMod.collection(db, "users")),
      fsMod.getDocs(fsMod.collection(db, "pozvanky")).catch(() => ({ docs: [] }))
    ]);
    const active = usersSnap.docs.map(d => ({ uid: d.id, ...d.data() }));
    const activeEmails = new Set(active.map(m => (m.email || "").toLowerCase()));
    const invites = new Set(invSnap.docs.map(d => d.id));
    active.forEach(m => { m.hasInvite = invites.has((m.email || "").toLowerCase()); });
    const pending = invSnap.docs
      .filter(d => !activeEmails.has(d.id))
      .map(d => ({ uid: "pozvanka:" + d.id, pending: true, hasInvite: true, ...d.data(), email: d.id }));
    members = [...active, ...pending];
    members.sort((a, b) => (a.jmeno || a.email || "").localeCompare(b.jmeno || b.email || "", "cs"));
    renderMembers($("#memberSearch").value);
    syncAdresar();
  } catch (err) {
    console.error(err);
    $("#memberList").innerHTML = "";
    $("#memberEmpty").hidden = false;
    $("#memberEmpty").textContent = "Seznam členů se nepodařilo načíst (chybí oprávnění nebo připojení).";
  }
}

function renderMembers(query = "") {
  const q = fold(query.trim());
  const list = members.filter(m => !q || fold(`${m.jmeno || ""} ${m.email || ""}`).includes(q));
  $("#memberCount").textContent = `(${members.length})`;
  $("#memberEmpty").hidden = list.length > 0;
  $("#memberEmpty").textContent = "Žádní členové.";
  $("#memberList").innerHTML = list.map(m => {
    const me = m.uid === state.user.uid;
    const funkce = funkceOf(m);
    return `
      <div class="member" data-uid="${escapeHtml(m.uid)}">
        <div class="member-head">
          <div>
            <div class="member-name">${escapeHtml(m.jmeno || m.email || "Bez jména")}${me ? " (vy)" : ""}</div>
            <div class="member-email">${escapeHtml(m.email || "e-mail nedoplněn · " + m.uid)}</div>
            ${m.pending ? `<div class="member-pending">⏳ Čeká na první přihlášení</div>` : ""}
          </div>
        </div>
        <div class="funkce-badges">${funkceBadges(funkce)}</div>
        <div class="member-actions">
          <button class="btn" data-act="edit" type="button">✏️ Upravit</button>
          ${me ? "" : `<button class="btn" data-act="nahled" type="button">👁 Náhled jako</button>`}
          ${!me && m.email ? `<button class="btn" data-act="reset" type="button">✉️ Poslat odkaz na heslo</button>` : ""}
          ${me ? "" : `<button class="btn btn-danger" data-act="remove" type="button">${m.pending ? "Zrušit pozvánku" : "Odebrat přístup"}</button>`}
        </div>
        <div class="member-edit admin-form" hidden>
          <label>Jméno a příjmení
            <input type="text" data-edit="jmeno" maxlength="100" autocomplete="off" value="${escapeHtml(m.jmeno || "")}">
          </label>
          <div class="funkce-list">${funkceCheckboxes(funkce, me)}</div>
          ${me ? `<p class="muted small">Funkci Správce si sami odebrat nemůžete.</p>` : ""}
          <div class="status-buttons">
            <button class="btn" data-act="cancel" type="button">Zrušit</button>
            <button class="btn btn-primary" data-act="save" type="button">Uložit</button>
          </div>
        </div>
      </div>`;
  }).join("");
}

async function onAddMember(e) {
  e.preventDefault();
  const email = $("#mEmail").value.trim().toLowerCase();
  const jmeno = $("#mName").value.trim();
  const funkce = readFunkce($("#mFunkce"));
  const role = roleFor(funkce);
  const err = $("#memberError");
  const btn = $("#memberSubmit");
  err.textContent = "";

  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) { err.textContent = "Zadejte platný e-mail."; return; }
  if (!funkce.length) { err.textContent = "Vyberte alespoň jednu funkci."; return; }
  if (members.some(m => (m.email || "").toLowerCase() === email)) { err.textContent = "Tento člen už v seznamu je."; return; }

  btn.disabled = true;
  btn.textContent = "Přidávám člena…";
  const { authMod, fsMod, db, auth } = fb;
  const auth2 = secondaryAuth();
  let step = "pozvánka";
  try {
    // 1) Pozvánka – díky ní dostane člen přístup i tehdy, když další krok selže
    await fsMod.setDoc(fsMod.doc(db, "pozvanky", email), {
      email, jmeno, role, funkce,
      vytvoreno: fsMod.serverTimestamp(),
      vytvoril: state.user.email
    });

    // 2) Účet ve Firebase (s náhodným heslem). Pokud už existuje, nevadí.
    step = "účet";
    let uid = null;
    try {
      const cred = await authMod.createUserWithEmailAndPassword(auth2, email, randomPassword());
      uid = cred.user.uid;
    } catch (ex) {
      if (ex.code !== "auth/email-already-in-use") throw ex;
    } finally {
      await authMod.signOut(auth2).catch(() => {});
    }

    // 3) Profil rovnou (když se nepovede, vytvoří se z pozvánky při 1. přihlášení)
    if (uid) {
      step = "profil";
      await fsMod.setDoc(fsMod.doc(db, "users", uid), {
        email, jmeno, role, funkce,
        vytvoreno: fsMod.serverTimestamp(),
        vytvoril: state.user.email
      }).catch(ex => console.warn("Profil se uloží až při přihlášení:", ex));
    }

    // 4) E-mail pro nastavení hesla
    step = "e-mail";
    await authMod.sendPasswordResetEmail(auth, email);

    $("#memberForm").reset();
    toast(`✅ ${jmeno || email} přidán. Poslali jsme mu e-mail pro nastavení hesla.`, 4500);
  } catch (ex) {
    console.error(ex);
    if (ex.code === "auth/operation-not-allowed" || ex.code === "auth/admin-restricted-operation") {
      err.textContent = "Firebase nepovoluje zakládání účtů z aplikace (Authentication → Settings → User actions → Enable create).";
    } else if (step === "e-mail") {
      err.textContent = "Člen je přidán, ale e-mail se nepodařilo odeslat. Použijte u něj „Poslat odkaz na heslo“.";
      $("#memberForm").reset();
    } else {
      err.textContent = `Přidání se nezdařilo (krok: ${step}): ` + (AUTH_ERRORS[ex.code] || ex.code || ex.message);
    }
  } finally {
    btn.disabled = false;
    btn.textContent = "➕ Přidat člena";
    await loadMembers();
  }
}

async function onMemberAction(e) {
  const el = e.target.closest("[data-act]");
  if (!el) return;
  const card = el.closest(".member");
  const m = members.find(x => x.uid === card.dataset.uid);
  if (!m) return;
  const { fsMod, db, authMod, auth } = fb;
  const act = el.dataset.act;
  const inviteRef = m.email ? fsMod.doc(db, "pozvanky", m.email.toLowerCase()) : null;

  try {
    if (act === "nahled" && e.type === "click") {
      startNahled(m);
      return;
    }
    if (act === "edit" && e.type === "click") {
      $(".member-edit", card).hidden = false;
      el.hidden = true;
    } else if (act === "cancel" && e.type === "click") {
      renderMembers($("#memberSearch").value);
    } else if (act === "save" && e.type === "click") {
      const me = m.uid === state.user.uid;
      const funkce = readFunkce(card);
      if (me && !funkce.includes("spravce")) funkce.push("spravce"); // sám sobě Správce neodebere
      if (!funkce.length) { toast("Vyberte alespoň jednu funkci."); return; }
      const jmeno = $("[data-edit=jmeno]", card).value.trim().slice(0, 100);
      const zmena = { jmeno, funkce: FUNKCE_IDS.filter(id => funkce.includes(id)), role: roleFor(funkce) };
      el.disabled = true;
      if (!m.pending) await fsMod.updateDoc(fsMod.doc(db, "users", m.uid), zmena);
      if (m.hasInvite && inviteRef) await fsMod.updateDoc(inviteRef, zmena);
      if (me) { state.user = { ...state.user, ...zmena }; setUserInfo(); }
      toast(`Uloženo: ${jmeno || m.email} – ${funkceNazvy(zmena.funkce).join(", ")}`);
      await loadMembers();
    } else if (act === "reset" && e.type === "click") {
      await authMod.sendPasswordResetEmail(auth, m.email);
      toast(`Odkaz na nastavení hesla odeslán na ${m.email}. Ať se podívá i do Spamu.`, 5000);
    } else if (act === "remove" && e.type === "click") {
      const text = m.pending ? `Zrušit pozvánku pro ${m.jmeno || m.email}?` : `Odebrat přístup do aplikace pro ${m.jmeno || m.email}? Smažou se i jeho osobní údaje.`;
      if (!confirm(text)) return;
      if (inviteRef) await fsMod.deleteDoc(inviteRef).catch(() => {});
      if (!m.pending) await fsMod.deleteDoc(fsMod.doc(db, "udaje", m.uid)).catch(() => {});
      if (!m.pending) await fsMod.deleteDoc(fsMod.doc(db, "users", m.uid));
      toast(m.pending ? "Pozvánka zrušena." : "Přístup odebrán.");
      await loadMembers();
    }
  } catch (ex) {
    console.error(ex);
    toast("Akce se nezdařila: " + (ex.code || ex.message), 4000);
    if (act === "save") loadMembers();
  }
}

// ---------------------------------------------------------------------
// Správa obsahu (jen admin) – obsah/aplikace ve Firestore + PDF ve Storage
// ---------------------------------------------------------------------
const HK_MAX_MB = 20;

function obsahRef() {
  return fb.fsMod.doc(fb.db, "obsah", "aplikace");
}

// Firestore nesnese undefined – projdeme přes JSON
function cistyObsah(o) {
  return JSON.parse(JSON.stringify({
    odkazy: o.odkazy, kontakty: o.kontakty, havarijniKarty: o.havarijniKarty, vozidla: o.vozidla
  }));
}

async function ulozObsah(zmeny, prepsat = false) {
  const { fsMod } = fb;
  const data = { ...JSON.parse(JSON.stringify(zmeny)), zmeneno: fsMod.serverTimestamp(), zmenil: state.user.email };
  await fsMod.setDoc(obsahRef(), data, prepsat ? {} : { merge: true });
}

function renderObsahAdmin() {
  if (!isAdmin()) return;
  const o = obsah;
  const sekce = o.vozidla.reduce((a, v) => a + v.sekce.reduce((b, s) => b + s.veci.length, 0), 0);
  $("#obsahInfo").innerHTML = obsahNacten
    ? `${o.vozidla.length} vozidel (${sekce} položek vybavení) · ${o.kontakty.length} kontaktů · ${Object.keys(o.odkazy).length} odkazů · ${o.havarijniKarty.length} havarijních karet` +
      (o.zmeneno ? `<br><span class="muted small">Naposledy změnil ${escapeHtml(o.zmenil)} · ${formatWhen(o.zmeneno)}</span>` : `<br><span class="muted small">Obsah zatím nebyl nahrán.</span>`)
    : "Načítání…";

  const stav = k => ({
    ok: `<div class="member-email">✅ PDF nahrané</div>`,
    chyba: `<div class="member-pending">⚠️ PDF chybí nebo ho nelze stáhnout</div>`,
    stahuji: `<div class="member-email">⏳ Kontroluji…</div>`
  }[hkStav[k.soubor]] || "");

  $("#hkAdminList").innerHTML = o.havarijniKarty.map(k => `
    <div class="member" data-soubor="${escapeHtml(k.soubor)}">
      <div class="member-head">
        <div>
          <div class="member-name">${escapeHtml(k.nazev)}</div>
          <div class="member-email">HK ${escapeHtml(k.kod || "")} · ${escapeHtml(k.soubor)}</div>
          ${stav(k)}
        </div>
      </div>
      <div class="member-actions">
        <label class="btn">⬆️ Nahrát nové PDF<input type="file" accept="application/pdf,.pdf" data-act="upload" hidden></label>
        <button class="btn btn-danger" data-act="delete" type="button">Smazat kartu</button>
      </div>
    </div>`).join("");
  $("#hkAdminEmpty").hidden = o.havarijniKarty.length > 0;
  renderKontaktyAdmin();
}

// ---- Kontakty (správce)
function renderKontaktyAdmin() {
  const k = obsah.kontakty;
  $("#kontaktAdminList").innerHTML = k.length ? k.map((c, i) => `
    <div class="member kontakt-admin" data-i="${i}">
      <div class="member-head">
        <div>
          <div class="member-name">${escapeHtml(c.nazev)}</div>
          <div class="member-email">${escapeHtml(c.popis ? c.popis + " · " : "")}${escapeHtml(c.tel)}</div>
        </div>
        <div class="kontakt-btns">
          <button class="btn btn-small" data-k="nahoru" type="button" aria-label="Posunout nahoru"${i === 0 ? " disabled" : ""}>↑</button>
          <button class="btn btn-small" data-k="dolu" type="button" aria-label="Posunout dolů"${i === k.length - 1 ? " disabled" : ""}>↓</button>
          <button class="btn btn-small btn-danger" data-k="smazat" type="button" aria-label="Smazat">✕</button>
        </div>
      </div>
    </div>`).join("") : `<p class="muted small">Žádné kontakty.</p>`;
}

async function ulozKontakty(kontakty, zprava) {
  try {
    await ulozObsah({ kontakty });
    toast(zprava);
    return true;
  } catch (ex) {
    console.error(ex);
    toast("Uložení se nezdařilo: " + (ex.code || ex.message), 4000);
    return false;
  }
}

async function onKontaktAdd(e) {
  e.preventDefault();
  const err = $("#kontaktError");
  err.textContent = "";
  const nazev = $("#kNazev").value.trim();
  const popis = $("#kPopis").value.trim();
  const tel = $("#kTel").value.trim().replace(/\s+/g, " ");
  if (!nazev) { err.textContent = "Vyplňte název."; return; }
  if (!/^\+?[0-9 ]{3,20}$/.test(tel)) { err.textContent = "Telefon smí obsahovat jen číslice, mezery a + na začátku."; return; }
  if (await ulozKontakty([...obsah.kontakty, { nazev, popis, tel }], `Kontakt přidán: ${nazev}`)) {
    $("#kontaktForm").reset();
  }
}

async function onKontaktAction(e) {
  const b = e.target.closest("[data-k]");
  if (!b) return;
  const i = Number(b.closest("[data-i]").dataset.i);
  const k = [...obsah.kontakty];
  const c = k[i];
  if (!c) return;
  if (b.dataset.k === "smazat") {
    if (!confirm(`Smazat kontakt „${c.nazev}“ (${c.tel})?`)) return;
    k.splice(i, 1);
    await ulozKontakty(k, "Kontakt smazán.");
  } else {
    const j = b.dataset.k === "nahoru" ? i - 1 : i + 1;
    if (j < 0 || j >= k.length) return;
    [k[i], k[j]] = [k[j], k[i]];
    await ulozKontakty(k, "Pořadí uloženo.");
  }
}

function exportObsah() {
  const blob = new Blob([JSON.stringify(cistyObsah(obsah), null, 2)], { type: "application/json" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = `jsdh-obsah-${new Date().toISOString().slice(0, 10)}.json`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
}

async function importObsah(e) {
  const file = e.target.files[0];
  e.target.value = "";
  const err = $("#obsahError");
  err.textContent = "";
  if (!file) return;
  try {
    let data;
    try { data = JSON.parse(await file.text()); }
    catch { throw new Error("Soubor není platný JSON."); }
    const o = normalizeObsah(data);
    if (!o.vozidla.length && !o.kontakty.length && !o.havarijniKarty.length) throw new Error("V souboru nejsou žádná vozidla, kontakty ani karty.");
    // u karet, které už existují, ponecháme verzi (ať se PDF zbytečně nestahují znovu)
    o.havarijniKarty = o.havarijniKarty.map(k => {
      const old = obsah.havarijniKarty.find(x => x.soubor === k.soubor);
      return { nazev: k.nazev || k.soubor, kod: k.kod || "", soubor: k.soubor, verze: k.verze || (old && old.verze) || 0 };
    });
    const text = `Přepsat obsah aplikace?\n\n${o.vozidla.length} vozidel, ${o.kontakty.length} kontaktů, ${Object.keys(o.odkazy).length} odkazů, ${o.havarijniKarty.length} karet.\n\nVšichni členové uvidí změnu hned.`;
    if (!confirm(text)) return;
    await ulozObsah(cistyObsah(o), true);
    toast("✅ Obsah nahrán.");
  } catch (ex) {
    console.error(ex);
    err.textContent = ex.code === "permission-denied" ? "Nemáte oprávnění měnit obsah." : (ex.message || String(ex));
  }
}

function jePdf(file) {
  return file && (file.type === "application/pdf" || /\.pdf$/i.test(file.name));
}

async function nahrajPdf(soubor, file) {
  if (!jePdf(file)) throw new Error(`${file.name}: není PDF.`);
  if (file.size > HK_MAX_MB * 1024 * 1024) throw new Error(`${file.name}: soubor je větší než ${HK_MAX_MB} MB.`);
  const { stMod, storage } = fb;
  await stMod.uploadBytes(stMod.ref(storage, HK_PATH + soubor), file, { contentType: "application/pdf" });
  // nahraný soubor rovnou uložíme do zařízení
  if ("caches" in window) {
    const k = { soubor, verze: Date.now() };
    const c = await caches.open(HK_CACHE);
    await c.put(hkKey(k), new Response(file, { headers: { "Content-Type": "application/pdf" } }));
    hkStav[soubor] = "ok";
    return k.verze;
  }
  return Date.now();
}

async function onAddHK(e) {
  e.preventDefault();
  const err = $("#hkFormError");
  const btn = $("#hkSubmit");
  err.textContent = "";
  const nazev = $("#hkNazev").value.trim();
  const kod = $("#hkKod").value.trim().toUpperCase().replace(/[^A-Z0-9_-]/g, "");
  const file = $("#hkFile").files[0];
  if (!nazev) { err.textContent = "Vyplňte název."; return; }
  if (!kod) { err.textContent = "Vyplňte kód (písmena a čísla, např. ZSHA)."; return; }
  const soubor = `HK_${kod}.pdf`;
  const existing = obsah.havarijniKarty.find(k => k.soubor === soubor);
  if (!file && !existing) { err.textContent = "Vyberte PDF soubor."; return; }
  if (existing && !confirm(`Karta s kódem ${kod} už existuje (${existing.nazev}). Přepsat ji?`)) return;

  btn.disabled = true;
  btn.textContent = "Nahrávám…";
  try {
    const verze = file ? await nahrajPdf(soubor, file) : existing.verze || 0;
    const karta = { nazev, kod, soubor, verze };
    const list = obsah.havarijniKarty.filter(k => k.soubor !== soubor).concat(karta)
      .sort((a, b) => a.nazev.localeCompare(b.nazev, "cs"));
    await ulozObsah({ havarijniKarty: list });
    $("#hkForm").reset();
    toast(`✅ Karta ${nazev} uložena.`);
  } catch (ex) {
    console.error(ex);
    err.textContent = (ex.code === "storage/unauthorized" || ex.code === "permission-denied")
      ? "Nemáte oprávnění nahrávat karty (zkontrolujte pravidla Firebase)."
      : "Nahrání se nezdařilo: " + (ex.code || ex.message);
  } finally {
    btn.disabled = false;
    btn.textContent = "➕ Uložit kartu";
  }
}

// Hromadné nahrání PDF ke kartám podle názvu souboru (HK_ZSHA.pdf → karta HK_ZSHA.pdf)
async function onBulkHK(e) {
  const files = [...e.target.files];
  e.target.value = "";
  const err = $("#hkBulkMsg");
  if (!files.length) return;
  const list = obsah.havarijniKarty.map(k => ({ ...k }));
  const hotovo = [], chyby = [];
  err.textContent = `Nahrávám 0 / ${files.length}…`;
  for (const f of files) {
    const k = list.find(x => x.soubor.toLowerCase() === f.name.toLowerCase());
    if (!k) { chyby.push(`${f.name}: žádná karta s tímto souborem`); continue; }
    try {
      k.verze = await nahrajPdf(k.soubor, f);
      hotovo.push(f.name);
    } catch (ex) {
      console.error(ex);
      chyby.push(`${f.name}: ${ex.code || ex.message}`);
    }
    err.textContent = `Nahrávám ${hotovo.length + chyby.length} / ${files.length}…`;
  }
  try {
    if (hotovo.length) await ulozObsah({ havarijniKarty: list });
  } catch (ex) {
    chyby.push("Uložení seznamu karet: " + (ex.code || ex.message));
  }
  err.textContent = `Nahráno ${hotovo.length} z ${files.length}.` + (chyby.length ? " Chyby: " + chyby.join("; ") : "");
  renderObsahAdmin();
}

async function onHKAdminAction(e) {
  const el = e.target.closest("[data-act]");
  if (!el) return;
  const card = el.closest("[data-soubor]");
  const k = obsah.havarijniKarty.find(x => x.soubor === card.dataset.soubor);
  if (!k) return;
  const act = el.dataset.act;
  try {
    if (act === "upload" && e.type === "change") {
      const file = el.files[0];
      el.value = "";
      if (!file) return;
      toast("Nahrávám…");
      const verze = await nahrajPdf(k.soubor, file);
      await ulozObsah({ havarijniKarty: obsah.havarijniKarty.map(x => (x.soubor === k.soubor ? { ...x, verze } : x)) });
      toast(`✅ PDF karty ${k.nazev} nahráno.`);
    } else if (act === "delete" && e.type === "click") {
      if (!confirm(`Smazat havarijní kartu ${k.nazev}? Soubor se odstraní z Firebase.`)) return;
      const { stMod, storage } = fb;
      await stMod.deleteObject(stMod.ref(storage, HK_PATH + k.soubor)).catch(ex => {
        if (ex.code !== "storage/object-not-found") throw ex;
      });
      await ulozObsah({ havarijniKarty: obsah.havarijniKarty.filter(x => x.soubor !== k.soubor) });
      toast("Karta smazána.");
    }
  } catch (ex) {
    console.error(ex);
    toast("Akce se nezdařila: " + (ex.code || ex.message), 4500);
  }
}

// ---------------------------------------------------------------------
// Instalace a aktualizace (PWA)
// ---------------------------------------------------------------------
function isStandalone() {
  return matchMedia("(display-mode: standalone)").matches || navigator.standalone === true;
}

function updateInstallView() {
  $("#installReady").hidden = !state.installEvent;
  $("#installDone").hidden = !isStandalone();
}

window.addEventListener("beforeinstallprompt", e => {
  e.preventDefault();
  state.installEvent = e;
  updateInstallView();
});

window.addEventListener("appinstalled", () => {
  state.installEvent = null;
  toast("Aplikace byla nainstalována ✅");
  updateInstallView();
});

async function onInstall() {
  if (!state.installEvent) return;
  state.installEvent.prompt();
  await state.installEvent.userChoice;
  state.installEvent = null;
  updateInstallView();
}

function registerServiceWorker() {
  if (!("serviceWorker" in navigator)) return;

  let refreshing = false;
  navigator.serviceWorker.addEventListener("controllerchange", () => {
    if (refreshing) return;
    refreshing = true;
    location.reload();
  });

  navigator.serviceWorker.register("./service-worker.js").then(reg => {
    const showUpdate = worker => {
      $("#updateBar").hidden = false;
      $("#btnUpdate").onclick = () => worker.postMessage("SKIP_WAITING");
    };
    if (reg.waiting && navigator.serviceWorker.controller) showUpdate(reg.waiting);
    reg.addEventListener("updatefound", () => {
      const w = reg.installing;
      w && w.addEventListener("statechange", () => {
        if (w.state === "installed" && navigator.serviceWorker.controller) showUpdate(w);
      });
    });
    // kontrola aktualizace při návratu do aplikace
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible") reg.update().catch(() => {});
    });
  }).catch(err => console.error("Service worker:", err));
}

function updateOnline() {
  $("#offlineBar").hidden = navigator.onLine;
}

// ---------------------------------------------------------------------
// Start
// ---------------------------------------------------------------------
function bindEvents() {
  window.addEventListener("hashchange", route);
  window.addEventListener("online", updateOnline);
  window.addEventListener("offline", updateOnline);
  window.addEventListener("online", flushPdFronta);

  $("#pdForm").addEventListener("submit", onPdSubmit);
  $("#popForm").addEventListener("submit", onPopSubmit);
  $("#popClenove").addEventListener("change", updatePopPocet);
  $("#btnPopVsichni").addEventListener("click", () => {
    const all = $$("#popClenove input");
    const zapnout = all.some(i => !i.checked);
    all.forEach(i => { i.checked = zapnout; });
    updatePopPocet();
  });
  $("#popList").addEventListener("click", onPopAction);
  $("#popSearch").addEventListener("input", () => renderPop());
  $("#popRok").addEventListener("change", e => { popRok = Number(e.target.value); renderPop(); });
  $$("[data-pop-tab]").forEach(b => b.addEventListener("click", () => { popTab = b.dataset.popTab; renderPop(); }));
  $("#btnPopCsv").addEventListener("click", exportPopCsv);
  $("#btnHotPred").addEventListener("click", () => { hotMesic = Math.max(-2, hotMesic - 1); renderHotMesic(); });
  $("#btnHotDal").addEventListener("click", () => { hotMesic = Math.min(1, hotMesic + 1); renderHotMesic(); });
  $("#hotDen").addEventListener("click", onHotDenClick);
  $("#hotDen").addEventListener("change", onHotDenChange);
  $("#hotDen").addEventListener("submit", onHotFormSubmit);
  $("#udajeForm").addEventListener("submit", onUdajeSubmit);
  $("#udajeHledat").addEventListener("input", renderUdajeClenu);
  $("#udajeSeznam").addEventListener("click", onUdajeSeznamClick);
  $("#hodinyRok").addEventListener("change", e => { hodinyRok = Number(e.target.value); prepHodiny(); });
  $("#hodinyMesic").addEventListener("change", e => { hodinyMesic = Number(e.target.value); renderHodiny(); });
  $("#btnHodinyCsv").addEventListener("click", exportHodinyCsv);
  setInterval(() => { if (state.user && hotNacteno) renderHotCard(); }, 60000); // změna hodiny
  window.addEventListener("online", flushPopFronta);
  $("#kontaktForm").addEventListener("submit", onKontaktAdd);
  $("#btnNahledStop").addEventListener("click", () => stopNahled());
  $("#kontaktAdminList").addEventListener("click", onKontaktAction);
  $("#pdClenove").addEventListener("change", onPdClenChange);
  $("#pdList").addEventListener("click", onPdAction);
  $("#pdSearch").addEventListener("input", () => renderPd());
  $$("[data-pd-filtr]").forEach(b => b.addEventListener("click", () => { pdFiltr = b.dataset.pdFiltr; renderPd(); }));
  $("#btnPdCsv").addEventListener("click", exportPdCsv);

  $("#btnBack").addEventListener("click", goBack);
  $("#btnLogout").addEventListener("click", onLogout);
  $("#loginForm").addEventListener("submit", onLogin);
  $("#btnNotif").addEventListener("click", onNotifBtn);
  if ("serviceWorker" in navigator) {
    // klepnutí na oznámení, když už je aplikace otevřená
    navigator.serviceWorker.addEventListener("message", e => {
      if (e.data && e.data.typ === "otevrit") {
        const h = new URL(e.data.url).hash;
        location.hash = h || "#";
      }
    });
  }
  $("#hesloForm").addEventListener("submit", onHesloSubmit);
  $("#hesloUkaz").addEventListener("change", e => {
    $("#hesloNove").type = $("#hesloZnovu").type = e.target.checked ? "text" : "password";
  });
  $("#btnHesloZpet").addEventListener("click", () => { hesloKonec(); location.hash = "#"; route(); });
  $("#btnReset").addEventListener("click", onResetPassword);
  $("#btnInstall").addEventListener("click", onInstall);

  // externí odkazy (data-ext="klíč z obsah.odkazy")
  document.addEventListener("click", e => {
    const a = e.target.closest("[data-ext]");
    if (!a) return;
    e.preventDefault();
    openExternal(obsah.odkazy[a.dataset.ext]);
  });

  $("#btnPdfOpen").addEventListener("click", () => { if (pdfBlobUrl) window.open(pdfBlobUrl, "_blank"); });

  $("#btnObsahExport").addEventListener("click", exportObsah);
  $("#obsahFile").addEventListener("change", importObsah);
  $("#hkForm").addEventListener("submit", onAddHK);
  $("#hkBulkFiles").addEventListener("change", onBulkHK);
  $("#hkAdminList").addEventListener("click", onHKAdminAction);
  $("#hkAdminList").addEventListener("change", onHKAdminAction);

  // rozbalování sekcí vybavení
  $("#vehicleSections").addEventListener("click", e => {
    const h = e.target.closest(".section-header");
    if (h) h.parentElement.classList.toggle("open");
  });
  $("#btnExpandAll").addEventListener("click", () => $$("#vehicleSections .section").forEach(s => s.classList.add("open")));
  $("#btnCollapseAll").addEventListener("click", () => $$("#vehicleSections .section").forEach(s => s.classList.remove("open")));

  $("#vehicleSearch").addEventListener("input", e => renderSections(e.target.value));
  $("#hkSearch").addEventListener("input", e => renderHK(e.target.value));

  $("#btnStatusEdit").addEventListener("click", openStatusEditor);
  $("#btnStatusCancel").addEventListener("click", renderStatusCard);
  $("#statusForm").addEventListener("submit", saveStatus);
  $("#statusForm").addEventListener("change", updateStatusNoteField);

  $("#memberForm").addEventListener("submit", onAddMember);
  $("#memberSearch").addEventListener("input", e => renderMembers(e.target.value));
  $("#memberList").addEventListener("click", onMemberAction);
  $("#memberList").addEventListener("change", onMemberAction);
}

// Jiné akce z e-mailu (ověření adresy apod.) obslouží stránka Firebase
if (akceOdkaz && akceOdkaz.mode !== "resetPassword") {
  location.replace("https://" + firebaseConfig.authDomain + "/__/auth/action" + location.search);
}

function start() {
  bindEvents();
  $("#mFunkce").innerHTML = funkceCheckboxes(["hasic"]); // nový člen: výchozí Hasič
  renderObsah();
  updateClock();
  setInterval(updateClock, 1000);
  updateOnline();
  route();
  registerServiceWorker();
  initAuth();
}

start();
