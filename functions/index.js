// =====================================================================
//  JSDH Havířov – serverové funkce: oznámení na telefon
//   • změna stavu techniky  → všichni členové se zapnutými oznámeními
//   • zápis použití DP      → technici chemické služby
//   • každý den v 6:00      → všichni: je dnes obsazená hotovost?
//   • výjezdový e-mail      → událost na úvodní stranu (přes skript Gmailu)
//  Neobsahuje žádná tajná data; tokeny zařízení jsou ve Firestore.
// =====================================================================
const { onDocumentCreated, onDocumentWritten } = require("firebase-functions/v2/firestore");
const { onSchedule } = require("firebase-functions/v2/scheduler");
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

// ---------------------------------------------------------------------
// Každý den v 6:00: hotovost je obsazená, je-li zapsán aspoň jeden člověk
// ---------------------------------------------------------------------
const tvar = (n, a, b, c) => (n === 1 ? a : n < 5 ? b : c);

// úseky hodin [{od, do}] z hodin, ve kterých platí podmínka
function useky(hodiny) {
  const r = [];
  hodiny.forEach(h => {
    const posl = r[r.length - 1];
    if (posl && posl.do === h) posl.do = h + 1;
    else r.push({ od: h, do: h + 1 });
  });
  return r;
}
const usekyText = u => u.map(x => `${x.od}–${x.do}`).join(", ");

// Hotovost se hlásí od 6:00 do půlnoci (dřívější hodiny už v 6:00 uplynuly).
// Hodina je neobsazená, když v ní není zapsaný nikdo (CAS ani aktivní DA) a není POP.
const RANNI_OD = 6;

exports.ranniHotovost = onSchedule({ schedule: "0 6 * * *", timeZone: "Europe/Prague" }, async () => {
  const datum = new Intl.DateTimeFormat("sv-SE", { timeZone: "Europe/Prague" }).format(new Date());
  const [zapisySnap, daSnap, popSnap] = await Promise.all([
    db.collection("pohotovost").where("datum", "==", datum).get(),
    db.collection("pohotovostDA").doc(datum).get(),
    db.collection("pohotovostPop").doc(datum).get()
  ]);
  const daAktivni = daSnap.exists && daSnap.data().aktivni === true;
  const bloky = (popSnap.exists && popSnap.data().bloky) || [];
  const zapisy = zapisySnap.docs.map(d => d.data()).filter(z => z.vuz === "cas" || daAktivni);
  const [, m, d] = datum.split("-").map(Number);
  const den = `${d}. ${m}.`;

  const hodiny = [];
  for (let h = RANNI_OD; h < 24; h++) hodiny.push(h);
  const jePop = h => bloky.some(b => b.od <= h && h < b.do);
  const obsazeno = h => jePop(h) || zapisy.some(z => z.od <= h && h < z.do);
  const mezery = useky(hodiny.filter(h => !obsazeno(h)));
  const kryto = useky(hodiny.filter(h => obsazeno(h)));
  const hodinMezer = mezery.reduce((a, x) => a + x.do - x.od, 0);

  let title, body;
  if (!kryto.length) {
    title = "🔴 Hotovost dnes NEOBSAZENA";
    body = `${den} není od ${RANNI_OD}:00 zapsaný nikdo. Klepněte a zapište se.`;
  } else if (mezery.length) {
    title = `🟠 Hotovost neobsazena ${usekyText(mezery)}`;
    body = `${den}: chybí ${hodinMezer} h (${usekyText(mezery)}). Obsazeno ${usekyText(kryto)}. Klepněte pro detail.`;
  } else {
    const lide = new Set(zapisy.map(z => z.uid)).size;
    title = "🟢 Hotovost dnes obsazena";
    body = `${den} obsazeno ${RANNI_OD}–24 · ${lide} ${tvar(lide, "člověk", "lidé", "lidí")}.`;
  }
  const seznam = await tokeny();
  const url = mezery.length ? `./#pohotovost-den/${datum}/mezery` : `./#pohotovost-den/${datum}`;
  await posli(seznam, { title, body, tag: `hotovost-${datum}`, renotify: "1", url });
  console.log(`Ranní hotovost ${datum}: ${title} → ${seznam.length} zařízení`);
});
