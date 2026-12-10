// =====================================================================
//  JSDH Havířov – logika aplikace
//  Obsah (vozidla, karty, odkazy, kontakty) je v data.js
// =====================================================================

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

const MEMBER_KEY = "jsdh_member";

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
  window.open(url, "_blank", "noopener");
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
function renderVehicleList() {
  $("#vehicleList").innerHTML = VOZIDLA.map(v => {
    const count = v.sekce.reduce((a, s) => a + s.veci.length, 0);
    return `
      <a class="row" href="#vozidlo/${v.id}">
        <span class="row-ico">${v.ikona}</span>
        <span>${escapeHtml(v.nazev)}<small>${escapeHtml(v.oznaceni)}${count ? ` · ${count} položek` : " · vybavení se doplňuje"}</small></span>
        <span class="row-arrow">›</span>
      </a>`;
  }).join("");
}

let currentVehicle = null;

function renderVehicle(id) {
  const v = VOZIDLA.find(x => x.id === id);
  if (!v) { location.hash = "#vozidla"; return; }
  currentVehicle = v;
  setTitle(`${v.nazev} – ${v.oznaceni}`);

  $("#vehicleParams").innerHTML = v.parametry
    .map(([ico, txt]) => `<div><b>${ico}</b>${escapeHtml(txt)}</div>`).join("");

  const search = $("#vehicleSearch");
  search.value = "";
  const hasItems = v.sekce.length > 0;
  search.parentElement.hidden = !hasItems;
  $(".sections-actions").hidden = !hasItems;
  $("#vehicleEmpty").hidden = hasItems;
  $("#vehicleEmpty").textContent = "Seznam vybavení tohoto vozidla zatím není doplněn.";

  renderSections("");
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
  const list = HAVARIJNI_KARTY.filter(k => !q || fold(k.nazev + " " + k.kod).includes(q));
  $("#hkList").innerHTML = list.map(k => `
    <a class="row" href="./${encodeURI(k.soubor)}" target="_blank" rel="noopener">
      <span class="row-ico">📄</span>
      <span>${highlight(k.nazev, query)}<small>${highlight("HK " + k.kod, query)}</small></span>
      <span class="row-arrow">↗</span>
    </a>`).join("");
  $("#hkEmpty").hidden = list.length > 0;
}

function renderContacts() {
  $("#contactList").innerHTML = KONTAKTY.map(k => `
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
  kontakty:  { title: "KOPIS a kontakty", parent: "" },
  portall:   { title: "Port.all",         parent: "" },
  instalace: { title: "Instalace",        parent: "" },
  clenove:   { title: "Správa členů",     parent: "", admin: true }
};

function setTitle(t) { $("#title").textContent = t; }

function showView(name) {
  $$(".view").forEach(v => v.classList.toggle("active", v.dataset.view === name));

  // iframe načítat až při prvním otevření
  $$(`.view[data-view="${name}"] iframe[data-src-key]`).forEach(f => {
    if (!f.src) f.src = ODKAZY[f.dataset.srcKey];
  });
}

function route() {
  if (!state.authReady) { showView("loading"); return; }
  if (NASTAVENI.vyzadovatPrihlaseni && !state.user) {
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
  const r = ROUTES[key];

  $("#btnBack").hidden = r.parent === null;
  $("#topLogo").hidden = r.parent !== null;
  $("#btnLogout").hidden = !(NASTAVENI.vyzadovatPrihlaseni && state.user && key === "home");
  setTitle(r.title);

  if (key === "vozidlo") renderVehicle(arg);
  if (key === "hk") { $("#hkSearch").value = ""; renderHK(""); }
  if (key === "instalace") updateInstallView();
  if (key === "clenove") loadMembers();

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
  $("#userInfo").textContent = u ? `Přihlášen: ${u.email}${u.role ? " · " + u.role : ""}` : "";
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
  if (!NASTAVENI.vyzadovatPrihlaseni) {
    state.authReady = true;
    route();
    return;
  }

  try {
    const base = `https://www.gstatic.com/firebasejs/${FIREBASE_VER}`;
    const [appMod, authMod, fsMod] = await Promise.all([
      import(`${base}/firebase-app.js`),
      import(`${base}/firebase-auth.js`),
      import(`${base}/firebase-firestore.js`)
    ]);
    const app = appMod.initializeApp(firebaseConfig);
    const auth = authMod.getAuth(app);
    const db = fsMod.getFirestore(app);
    fb = { app, auth, db, appMod, authMod, fsMod };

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
        setUser({ uid: user.uid, email: user.email, role: data.role || null });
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

const ROLE_NAZVY = { admin: "Správce", member: "Člen" };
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
    const role = m.role === "admin" ? "admin" : "member";
    return `
      <div class="member" data-uid="${escapeHtml(m.uid)}">
        <div class="member-head">
          <div>
            <div class="member-name">${escapeHtml(m.jmeno || m.email || "Bez jména")}${me ? " (vy)" : ""}</div>
            <div class="member-email">${escapeHtml(m.email || "e-mail nedoplněn · " + m.uid)}</div>
            ${m.pending ? `<div class="member-pending">⏳ Čeká na první přihlášení</div>` : ""}
          </div>
          <span class="role-badge role-${role}">${ROLE_NAZVY[role]}</span>
        </div>
        ${me ? "" : `
        <div class="member-actions">
          <select data-act="role" aria-label="Role">
            <option value="member"${role === "member" ? " selected" : ""}>Člen</option>
            <option value="admin"${role === "admin" ? " selected" : ""}>Správce</option>
          </select>
          ${m.email ? `<button class="btn" data-act="reset" type="button">✉️ Poslat odkaz na heslo</button>` : ""}
          <button class="btn btn-danger" data-act="remove" type="button">${m.pending ? "Zrušit pozvánku" : "Odebrat přístup"}</button>
        </div>`}
      </div>`;
  }).join("");
}

async function onAddMember(e) {
  e.preventDefault();
  const email = $("#mEmail").value.trim().toLowerCase();
  const jmeno = $("#mName").value.trim();
  const role = $("#mRole").value;
  const err = $("#memberError");
  const btn = $("#memberSubmit");
  err.textContent = "";

  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) { err.textContent = "Zadejte platný e-mail."; return; }
  if (members.some(m => (m.email || "").toLowerCase() === email)) { err.textContent = "Tento člen už v seznamu je."; return; }

  btn.disabled = true;
  btn.textContent = "Přidávám člena…";
  const { authMod, fsMod, db, auth } = fb;
  const auth2 = secondaryAuth();
  let step = "pozvánka";
  try {
    // 1) Pozvánka – díky ní dostane člen přístup i tehdy, když další krok selže
    await fsMod.setDoc(fsMod.doc(db, "pozvanky", email), {
      email, jmeno, role,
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
        email, jmeno, role,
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
    if (act === "role" && e.type === "change") {
      if (!m.pending) await fsMod.updateDoc(fsMod.doc(db, "users", m.uid), { role: el.value });
      if (m.hasInvite && inviteRef) await fsMod.updateDoc(inviteRef, { role: el.value });
      toast(`Role změněna na: ${ROLE_NAZVY[el.value]}`);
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
    if (act === "role") loadMembers();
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

  // externí odkazy (data-ext="klíč z ODKAZY")
  document.addEventListener("click", e => {
    const a = e.target.closest("[data-ext]");
    if (!a) return;
    e.preventDefault();
    openExternal(ODKAZY[a.dataset.ext]);
  });

  // rozbalování sekcí vybavení
  $("#vehicleSections").addEventListener("click", e => {
    const h = e.target.closest(".section-header");
    if (h) h.parentElement.classList.toggle("open");
  });
  $("#btnExpandAll").addEventListener("click", () => $$("#vehicleSections .section").forEach(s => s.classList.add("open")));
  $("#btnCollapseAll").addEventListener("click", () => $$("#vehicleSections .section").forEach(s => s.classList.remove("open")));

  $("#vehicleSearch").addEventListener("input", e => renderSections(e.target.value));
  $("#hkSearch").addEventListener("input", e => renderHK(e.target.value));

  $("#memberForm").addEventListener("submit", onAddMember);
  $("#memberSearch").addEventListener("input", e => renderMembers(e.target.value));
  $("#memberList").addEventListener("click", onMemberAction);
  $("#memberList").addEventListener("change", onMemberAction);
}

function start() {
  bindEvents();
  renderVehicleList();
  renderContacts();
  $("#hkCount").textContent = `${HAVARIJNI_KARTY.length} karet`;
  updateClock();
  setInterval(updateClock, 1000);
  updateOnline();
  route();
  registerServiceWorker();
  initAuth();
}

start();
