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
    <a class="row" href="tel:${escapeHtml(k.tel)}">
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
  clenove:   { title: "Správa členů",     parent: "", admin: true },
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
  $("#tileAdmin").hidden = !isAdmin();
  $("#tileObsah").hidden = !isAdmin();
  const r = ROUTES[key];

  $("#btnBack").hidden = r.parent === null;
  $("#topLogo").hidden = r.parent !== null;
  $("#btnLogout").hidden = !(state.user && key === "home");
  setTitle(r.title);

  if (key !== "karta") { pdfRenderId++; $("#pdfPages").innerHTML = ""; }
  if (key === "vozidlo") renderVehicle(decodeURIComponent(arg || ""));
  if (key === "hk") { $("#hkSearch").value = ""; renderHK(""); }
  if (key === "karta") renderKarta(decodeURIComponent(arg || ""));
  if (key === "instalace") updateInstallView();
  if (key === "clenove") loadMembers();
  if (key === "obsah") renderObsahAdmin();

  showView(key);
  window.scrollTo(0, 0);
}

function goBack() {
  const [name] = location.hash.replace(/^#/, "").split("/");
  const r = ROUTES[name];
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
  state.user = u;
  if (u) localStorage.setItem(MEMBER_KEY, JSON.stringify(u));
  else localStorage.removeItem(MEMBER_KEY);
  setUserInfo();
  if (u) { subscribeStatuses(); subscribeObsah(); prefetchHK(); }
  else { unsubscribeStatuses(); unsubscribeObsah(); }
  renderObsah();
}

function setUserInfo() {
  const u = state.user;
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
    toast("Pokud účet existuje, přišel vám e-mail pro obnovu hesla.", 4000);
  } catch (err) {
    $("#loginError").textContent = AUTH_ERRORS[err.code] || "Odeslání se nezdařilo.";
  }
}

async function onLogout() {
  if (!confirm("Opravdu se odhlásit?")) return;
  setUser(null);
  if (fb) await fb.authMod.signOut(fb.auth).catch(() => {});
  location.hash = "#";
  route();
}

// ---------------------------------------------------------------------
// Správa členů (jen admin)
// ---------------------------------------------------------------------
function isAdmin() {
  return !!(state.user && state.user.role === "admin" && fb);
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
          <button class="btn" data-act="edit" type="button">✏️ Upravit funkce</button>
          ${!me && m.email ? `<button class="btn" data-act="reset" type="button">✉️ Poslat odkaz na heslo</button>` : ""}
          ${me ? "" : `<button class="btn btn-danger" data-act="remove" type="button">${m.pending ? "Zrušit pozvánku" : "Odebrat přístup"}</button>`}
        </div>
        <div class="member-edit" hidden>
          <div class="funkce-list">${funkceCheckboxes(funkce, me)}</div>
          ${me ? `<p class="muted small">Funkci Správce si sami odebrat nemůžete.</p>` : ""}
          <div class="status-buttons">
            <button class="btn" data-act="cancel" type="button">Zrušit</button>
            <button class="btn btn-primary" data-act="save" type="button">Uložit funkce</button>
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
      const zmena = { funkce: FUNKCE_IDS.filter(id => funkce.includes(id)), role: roleFor(funkce) };
      el.disabled = true;
      if (!m.pending) await fsMod.updateDoc(fsMod.doc(db, "users", m.uid), zmena);
      if (m.hasInvite && inviteRef) await fsMod.updateDoc(inviteRef, zmena);
      if (me) { state.user = { ...state.user, ...zmena }; setUserInfo(); }
      toast(`Funkce uloženy: ${funkceNazvy(zmena.funkce).join(", ")}`);
      await loadMembers();
    } else if (act === "reset" && e.type === "click") {
      await authMod.sendPasswordResetEmail(auth, m.email);
      toast(`Odkaz na nastavení hesla odeslán na ${m.email}`);
    } else if (act === "remove" && e.type === "click") {
      const text = m.pending ? `Zrušit pozvánku pro ${m.jmeno || m.email}?` : `Odebrat přístup do aplikace pro ${m.jmeno || m.email}?`;
      if (!confirm(text)) return;
      if (inviteRef) await fsMod.deleteDoc(inviteRef).catch(() => {});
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

  $("#btnBack").addEventListener("click", goBack);
  $("#btnLogout").addEventListener("click", onLogout);
  $("#loginForm").addEventListener("submit", onLogin);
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
