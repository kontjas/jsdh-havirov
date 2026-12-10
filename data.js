// =====================================================================
//  JSDH Havířov – DATA APLIKACE
//  Tady se upravuje obsah (vozidla, vybavení, karty, kontakty, odkazy).
//  Po úpravě zvyšte VERZE v service-worker.js, aby se změna projevila
//  i v nainstalované aplikaci.
// =====================================================================

const NASTAVENI = {
  // true = do aplikace se dostane jen přihlášený člen (Firebase účet + profil v kolekci "users")
  vyzadovatPrihlaseni: true,

  // Rozpis směn A / B / C (střídání po 24 hodinách)
  smeny: {
    poradi: ["A", "B", "C"],
    referencniDen: "2024-01-01", // den, kdy slouží první směna z pořadí (A)
    hodinaStridani: 0            // hodina, kdy se směna mění (0 = o půlnoci, 7 = v 7:00)
  }
};

const ODKAZY = {
  sluzby: "https://docs.google.com/spreadsheets/d/1YkziVkwffJxgKvp6J7__u2TVs_T3QOcyAS_QdTm_OFs/edit?gid=1742437687",
  mapovePodklady: "https://www.google.com/maps/d/embed?mid=12aDzLFcwAqOVW47bT8uIo2bEsoE",
  mapovePodkladyOtevrit: "https://www.google.com/maps/d/viewer?mid=12aDzLFcwAqOVW47bT8uIo2bEsoE",
  mapaHZS: "https://terinos.izscr.cz/client/",
  dzp: "https://drive.google.com/drive/folders/1GEvgAPk4Ir7RxFuXpfOIke4oYePy3Ida",
  portAll: "https://jsdh.izscr.cz/"
};

const KONTAKTY = [
  { nazev: "KOPIS", popis: "Krajské operační a informační středisko", tel: "+420950739831" },
  { nazev: "Tísňová linka hasičů", popis: "", tel: "150" },
  { nazev: "Integrovaný záchranný systém", popis: "", tel: "112" }
];

// Havarijní karty – PDF soubory leží v kořeni repozitáře
const HAVARIJNI_KARTY = [
  { nazev: "Bochemie Bohumín", kod: "BOCH1", soubor: "HK_BOCH1.pdf" },
  { nazev: "Krytý bazén Havířov", kod: "KBHA", soubor: "HK_KBHA.pdf" },
  { nazev: "Molnlycke Health Care", kod: "MHCP", soubor: "HK_MHCP.pdf" },
  { nazev: "Městské koupaliště Havířov", kod: "MKHA", soubor: "HK_MKHA.pdf" },
  { nazev: "Primagas", kod: "PRI", soubor: "HK_PRI.pdf" },
  { nazev: "Zimní stadion Český Těšín", kod: "ZSCT", soubor: "HK_ZSCT.pdf" },
  { nazev: "Zimní stadion Havířov", kod: "ZSHA", soubor: "HK_ZSHA.pdf" },
  { nazev: "Zimní stadion Orlová", kod: "ZSOR", soubor: "HK_ZSOR.pdf" }
];

const VOZIDLA = [
  {
    id: "cas",
    oznaceni: "HKA 701",
    nazev: "CAS 20/4000/250 S2R",
    ikona: "🚒",
    parametry: [
      ["💧", "4000 L vody"], ["🧯", "250 L pěnidla"], ["⚡", "324 kW"],
      ["🚛", "SCANIA"], ["📅", "2021"], ["🏁", "110 km/h"]
    ],
    sekce: [
      { nazev: "Prostor řidiče a velitele", veci: [
        "1x Držák na tablet + tablet","2x RDST Motorola velitelská","1x Otvírač na brány","1x Severin",
        "2x Pátrací svítilna","2x RDST Matra","1x Balení papírků na PH","1x DP Velitele + Maska",
        "1x Termokamera","1x Pomůcka k chemikáliím","2x Složka s dokumenty","1x Teleskopické zrcátko",
        "1x Vesta HASIČI","1x Vesta VELITEL","1x Zastavovací terč","2x Nabíjecí kabel"
      ]},
      { nazev: "Prostor před lavicí hasičů", veci: [
        "1x Zdravotnický batoh","2x Termokamera","2x Plyšáci","1x Dálkoměr",
        "4x Vázák na hadice","1x Krabice průhledná","4x Vesta HASIČI","4x Rhino Evac",
        "4x RDST Motorola","1x Vyváděcí maska","1x Dalekohled","1x Pytlík s popruhy k páteřovce",
        "4x Ruční svítilna","1x Přechodka zásuvka MHZ","1x XAM 2500","2x Vodící lano"
      ]},
      { nazev: "Prostor za hasiči", veci: [
        "4x DP Dräger + maska","3x Kompozit. láhev na vzduch","4x Polohovací pás"
      ]},
      { nazev: "Pod lavicí hasičů", veci: [
        "4x OPCH - 90","4x Rukavice k OPCH","4x Rybano","1x Pytel na ex",
        "1x Tyč na markýzu","1x Zvedák","1x Hadice na vzduch","1x Igelitová plachta (velká)"
      ]},
      { nazev: "Levá přední", veci: [
        "2x Elektrocentrála","1x Kufr elektro vybavení","2x Kalovka","1x Náhradní kotouč k rozbrusu",
        "1x Motorová pila Husqvarna","1x Kanystr dvojitý","1x Nářadí k motorové pile","1x Kanystr 10L",
        "1x Fukar Husqvarna","2x Prodlužovačka 50m","1x Rozbrušovací pila","2x LED světlo 2x stav",
        "1x Motorový naviják","1x Lopatka k pile","1x Zásuvka na 230V","1x Ruční pila",
        "1x Pracovní stůl výsuvný","1x Kabel k napájení"
      ]},
      { nazev: "Pravá přední", veci: [
        "2x Kompozit. láhev vzduch","1x Plovoucí čerpadlo","1x Zvedací vak 19t/6t","1x Box vzduchotechnika",
        "2x Podložka k vakům","1x Průmyslový vysavač","2x Stěrky","1x Hadice k vysavači",
        "4x Dopravní kužel","1x Páčicí nářadí","1x Kufr světelné kotouče","2x Hubice k vysavači",
        "1x Teleskopický žebřík","1x Přetlakový ventilátor","1x Box nářadí","2x Náhradní převlečník"
      ]},
      { nazev: "Levá prostřední", veci: [
        "4x Hadice B","5x Hadice C","2x Hadice D","1x D program",
        "4x Hadicový koš C","1x Hadicový koš C + otvírač","1x Rozdělovač","1x Proudnice kartušová",
        "4x Přechodka B-C","1x Krtek D","1x Krtek C","1x Kulový ventil",
        "1x Clonová proudnice","1x Proudnice kompakt/clona","3x Klíč na spojky","2x Proudnice turbosupon"
      ]},
      { nazev: "Pravá prostřední", veci: [
        "1x Přepravka lezecké","1x Přepravka voda","1x Přepravka pilařské","1x Přepravka sorbční výbava",
        "1x Přepravka sunity","1x Přepravka LBH","1x Přepravka vakuové dlahy","4x Dopravní světelný kužel",
        "1x Vakuová nosítka","1x Lavička"
      ]},
      { nazev: "Levá zadní", veci: [
        "1x VRVN","2x Hasičská sekera","1x PHP CO2","1x PHP práškový",
        "1x Klíč k podzemnímu hydrantu","1x Hydrantový nástavec","1x Klíč k nadzemnímu hydrantu","1x Halligen",
        "1x Motykosekera","1x Sekera Fiskars","1x Kaláč","1x Pákové nůžky",
        "1x Nůžky na pletivo","1x Přepravka kurtny","1x Přepravka s řetězy","1x Přepravka igelitové pytle",
        "1x Přepravka s lany","1x Přepravka textilní vědra","1x Zajišťovací klín","1x Dopňovací hadice B"
      ]},
      { nazev: "Pravá zadní", veci: [
        "1x Krabice víceúčelová","1x Umytí","1x Lednice s občerstvením","1x Metlička k dekontě",
        "1x Box občerstvení","1x Mikrovlnka"
      ]},
      { nazev: "Prostor u čerpadla", veci: [
        "1x Pěnotvorná proudnice","1x Hadice C","3x Klíč na spojky","Ovládání ke stožáru"
      ]},
      { nazev: "Střecha", veci: [
        "1x Nastavovací žebřík (4 díly)","1x Trhací hák dřevěný","1x Kansorb","2x Přejezdový můstek",
        "1x Nástavec příčlí na žebřík","1x Kus pro vytvoření A žebříku","1x Vana na úkapy","1x Hadice k přiměšovači",
        "1x Přiměšovač","1x Plovoucí sací koš","1x Klasický sací koš","1x Hadicový sběrač",
        "1x Ejektor","1x Pěnotvorná proudnice P3","1x Ocelové lano","1x Stan žlutý",
        "2x Savice","2x Metla","3x Lopata","1x Páteřová deska","1x Polní lopatka",
        "1x Vidle","1x Páčidlo PU1","1x Pila dlouhého dosahu","2x Tyč stabilizační","2x Dřevěný hranol","1x Dekontaminační bazén"
      ]},
      { nazev: "🧗 Lezecké vybavení – 2 sady", veci: [
        "Postroj","Slaňovací 8","Karabiny (ocel + dural)","Rig ID + oc. karabina","Odsedák + 2x ocel. karabina","3x Popruh krátký 80 cm",
        "2x Popruh dlouhý 100 cm","Hrudní blokant","Ruční blokant + nášlap",
        "Lékárnička","Evakuační trojúhelník","Plachta","2x Dvojitá kladka","Chránička na lano"
      ]},
      { nazev: "⚙️ Parametry vozidla", veci: [
        "Podvozek: SCANIA","Rok výroby: 2021","Výkon: 324 kW",
        "Objem vody: 4000 L","Pěnidlo: 250 L","Hmotnost: 18 000 kg","Max. rychlost: 110 km/h"
      ]}
    ]
  },
  {
    id: "da",
    oznaceni: "HKA 700",
    nazev: "DA 12 Renault",
    ikona: "🚐",
    parametry: [
      ["⚡", "88 kW"], ["🔧", "2.5 dCi"], ["💪", "320 Nm"],
      ["🚛", "3500 kg"], ["📦", "1460 kg"]
    ],
    sekce: [
      { nazev: "Prostor řidiče", veci: [
        "1x Ovladač vrat","1x RDST GM360","1x Složka s dokumenty",
        "1x Klíč na brány","1x RDST Matra","1x Vesta (velitel)",
        "1x Rádio","2x Světlo na magnet","3x Vesta (hasiči)",
        "1x Řezač pásů/kladívko","1x Dálkový ovladač světla","1x Smetáček",
        "1x Kódovač HZ","1x Tablet (držák, nabíječka)","1x Vytyčovací páska",
        "1x Řezač pásů","1x Fotoaparát"
      ]},
      { nazev: "Prostor pod sedadly", veci: [
        "1x Zvedák (hever)","1x Křížový klíč na kola","1x Měnič napětí 1400W",
        "1x Kužel","1x Trychtýř"
      ]},
      { nazev: "Prostor nad řidičem", veci: [
        "2x Deka (šedá, červená)","1x Plátěné nosítka","Igelit na sedačky",
        "1x Tyvek","1x Igelitové pytle","1x Dalekohled",
        "1x Modrá plachta","1x Autosada"
      ]},
      { nazev: "Prostor pro posádku", veci: [
        "1x Pomocné lano 10m","4x Pitný režim","4x Pláštěnka",
        "1x Bedna občerstvení","1x Bedna nářadí","1x Tyč k markýze"
      ]},
      { nazev: "Úložný prostor", veci: [
        "1x Rýč špičatý","1x Lopata","1x Vidle",
        "1x Páčidlo","1x Polní lopatka","1x Motykosekera",
        "1x Kufřík PP","1x VRVN","1x PG 6",
        "1x Sekera Fiskars","1x Pneu","1x Záslepka B",
        "1x Rýč rovný","2x Sekera hasičská","1x Záslepka C",
        "1x Ruční pila","1x Koště","1x Přechod B/C, C/D",
        "1x Pracovní lano","2x Klíč 52","2x Klíč 75/52",
        "1x Plachta","1x Vodící lano","1x Teleskopická pila",
        "1x Skládací kužel","1x Pracovní lano"
      ]},
      { nazev: "Hliníková bedna", veci: [
        "1x Pracovní rukavice","2x Sada račna","1x Prodlužovačka 220v",
        "1x Sada tažná tyč (oko, hák, žehlička)"
      ]},
      { nazev: "Střecha", veci: [
        "1x Žebřík","2x Držák žebříku","2x Držák savic"
      ]}
    ]
  },
  {
    id: "vea",
    oznaceni: "HKA 702",
    nazev: "VEA Škoda Yeti",
    ikona: "🚙",
    parametry: [],
    sekce: [] // vybavení zatím nedoplněno – doplňte stejně jako u CAS/DA
  }
];
