// =====================================================================
//  JSDH Havířov – NASTAVENÍ APLIKACE
//
//  Obsah (vozidla, vybavení, havarijní karty, kontakty, odkazy) už NENÍ
//  v kódu. Je uložený ve Firebase a načte se až po přihlášení člena.
//  Upravuje se v aplikaci: dlaždice 🗂️ Správa obsahu (jen admin).
//
//  Sem patří jen veřejně neškodné nastavení.
// =====================================================================

const NASTAVENI = {
  // Rozpis směn A / B / C (střídání po 24 hodinách)
  smeny: {
    poradi: ["A", "B", "C"],
    referencniDen: "2024-01-01", // den, kdy slouží první směna z pořadí (A)
    hodinaStridani: 0            // hodina, kdy se směna mění (0 = o půlnoci, 7 = v 7:00)
  }
};
