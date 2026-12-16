// =====================================================================
//  JSDH Havířov – serverové funkce: oznámení na telefon
//   • změna stavu techniky  → všichni členové se zapnutými oznámeními
//   • zápis použití DP      → technici chemické služby
//  Neobsahuje žádná tajná data; tokeny zařízení jsou ve Firestore.
// =====================================================================
const { onDocumentCreated, onDocumentWritten } = require("firebase-functions/v2/firestore");
const { setGlobalOptions } = require("firebase-functions/v2");
const { initializeApp } = require("firebase-admin/app");
const { getFirestore } = require("firebase-admin/firestore");
const { getMessaging } = require("firebase-admin/messaging");

initializeApp();
setGlobalOptions({ region: "europe-west1", maxInstances: 3 });
const db = getFirestore();

const STAVY = {
  pohotovost: ["🟢", "V POHOTOVOSTI"],
  omezeni: ["🟠", "OMEZENÍ PROVOZU"],
  mimo: ["🔴", "MIMO PROVOZ"]
};
const TYPY = { zasah: "Zásah", vycvik: "Výcvik" };
const NEPLATNE = new Set([
  "messaging/registration-token-not-registered",
  "messaging/invalid-registration-token",
  "messaging/invalid-argument"
]);

// Tokeny zařízení aktuálních členů; uids = null → všichni, vynechat = uid autora
async function tokeny({ uids = null, vynechat = null } = {}) {
  const clenove = new Set((await db.collection("users").get()).docs.map(d => d.id));
  const docs = (await db.collection("tokeny").get()).docs;
  const chci = uids ? new Set(uids) : null;
  return docs
    .filter(d => {
      const uid = d.data().uid;
      return clenove.has(uid) && uid !== vynechat && (!chci || chci.has(uid));
    })
    .map(d => d.id);
}

async function posli(seznam, data) {
  for (let i = 0; i < seznam.length; i += 500) {
    const davka = seznam.slice(i, i + 500);
    const res = await getMessaging().sendEachForMulticast({
      tokens: davka,
      data,
      webpush: { headers: { Urgency: "high", TTL: "86400" } }
    });
    await Promise.all(res.responses.map((r, j) =>
      !r.success && r.error && NEPLATNE.has(r.error.code)
        ? db.collection("tokeny").doc(davka[j]).delete().catch(() => {})
        : null));
    console.log(`Odesláno ${res.successCount}/${davka.length}`);
  }
}

async function uidPodleEmailu(email) {
  if (!email) return null;
  const q = await db.collection("users").where("email", "==", email).limit(1).get();
  return q.empty ? null : q.docs[0].id;
}

// ---- Změna stavu techniky → všichni
exports.oznameniStavTechniky = onDocumentWritten("vozidla/{id}", async event => {
  const pred = event.data.before.exists ? event.data.before.data() : null;
  const po = event.data.after.exists ? event.data.after.data() : null;
  if (!po || !STAVY[po.stav]) return;
  if (pred && pred.stav === po.stav && (pred.poznamka || "") === (po.poznamka || "")) return;

  const id = event.params.id;
  const obsah = (await db.doc("obsah/aplikace").get()).data() || {};
  const v = (obsah.vozidla || []).find(x => x.id === id) || {};
  const [ikona, stav] = STAVY[po.stav];
  const kdo = po.zmenilJmeno || po.zmenil || "";
  const seznam = await tokeny({ vynechat: await uidPodleEmailu(po.zmenil) });
  if (!seznam.length) return;
  await posli(seznam, {
    title: `${ikona} ${v.oznaceni || id} – ${stav}`,
    body: `${v.nazev || ""}${po.poznamka ? `: ${po.poznamka}` : ""}${kdo ? ` · změnil ${kdo}` : ""}`.replace(/^ · /, ""),
    tag: `stav-${id}`,
    renotify: "1",
    url: `./#vozidlo/${encodeURIComponent(id)}`
  });
});

// ---- Zápis použití DP → technici chemické služby
exports.oznameniPouzitiDP = onDocumentCreated("prodychani/{id}", async event => {
  const z = event.data.data();
  const technici = (await db.collection("users").where("funkce", "array-contains", "technik-chemicke").get())
    .docs.map(d => d.id);
  if (!technici.length) return;
  const seznam = await tokeny({ uids: technici, vynechat: z.zapsalUid });
  if (!seznam.length) return;

  // Jeden zápis může mít víc lidí (stejný autor a čas) – shrneme je do jednoho oznámení
  const davka = (await db.collection("prodychani")
    .where("zapsalUid", "==", z.zapsalUid).where("cas", "==", z.cas).get())
    .docs.map(d => d.data()).filter(x => !x.vyrizeno);
  const vsichni = davka.length ? davka : [z];
  const lide = vsichni.length === 1
    ? `${z.kdo} – láhev ${z.lahev}, maska ${z.maska}, nosič ${z.nosic}`
    : vsichni.map(x => `${x.kdo} (L${x.lahev} M${x.maska} N${x.nosic})`).join(", ");
  await posli(seznam, {
    title: `🫁 Použití DP – ${TYPY[z.typ] || ""}`.trim(),
    body: `${lide} · zapsal ${z.zapsalJmeno || ""}`,
    tag: `dp-${z.zapsalUid}-${z.cas.toMillis()}`,
    renotify: "0",
    url: "./#prodychani-prehled"
  });
});
