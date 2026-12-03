// Does a transcript dictate layout ("new line", "neue Zeile", "nouvelle
// ligne")? The default prompt tells the model to apply spoken formatting and
// to keep the speaker's language (main/settings.js), so a correct cleanup of
// such a dictation has line breaks the transcript didn't. The cleanup output
// check (main/util/cleanup-output.js) allows them only when this says so.
//
// Earheart's local STT is Parakeet v3, which transcribes 25 European
// languages; each has its usual dictation phrases here. Only multi-word
// phrases, or words that mean nothing but a line break ("Zeilenumbruch"):
// a common single word ("Absatz", "paragraph" in Portuguese, Italian "a
// capo", which also means "head of") would waive the rule for an ordinary
// sentence, and code-safe output lands in terminals, where every line runs.
// Covered: bg cs da de el en es et fi fr hr hu it lt lv mt nl pl pt ro ru sk
// sl sv uk. Whole dictations with their cleanups are tested for cs de en es
// fr it nl pl pt ro ru sv, the phrase alone for the rest
// (test/cleanup-output.test.js); the phrases for bg da el et fi hr hu lt lv
// mt sk sl uk are the usual dictation terms but haven't been checked with
// native speakers. A few ("novi red", "uusi kappale") are ordinary speech
// too; that only lets a reply keep its line breaks.
//
// Matched on lower case with Latin and Greek accents removed, since STT may or
// may not write them ("línea" / "linea"), so those phrases are written
// without them; Cyrillic is left as is ("й" is a letter, not an accent).

const PHRASES = [
  // English
  "new ?lines?",
  "new paragraphs?",
  "next line",
  "line breaks?",
  "bullet(?: points?)?s?",
  "numbered list",
  "next item",
  // German: neue/neuer/neuen/nächste Zeile, neuer Absatz
  "(?:neue[nrs]?|nachste[nr]?) (?:zeile|absatz)",
  "zeilenumbruche?s?",
  "aufzahlungspunkte?",
  // Spanish
  "nuevas? lineas?",
  "nuevos? parrafos?",
  "siguiente linea",
  "salto de linea",
  "punto y aparte",
  // French
  "nouvelles? lignes?",
  "nouveaux? paragraphes?",
  "retour a la ligne",
  "ligne suivante",
  // Italian
  "nuov[ae] (?:riga|righe|linea|linee)",
  "nuov[oi] paragraf[oi]",
  "(?:vai|andare|va) a capo",
  "riga successiva",
  // Portuguese
  "novas? linhas?",
  "novos? paragrafos?",
  "proxima linha",
  "quebra de linha",
  // Dutch
  "nieuwe (?:regel|alinea)s?",
  "volgende regel",
  "regeleinde",
  // Polish: nowa linia / nową linię, nowy wiersz, nowy akapit
  "(?:nowa|nowe|nowy|nowej|nowym|nastepna|nastepny) (?:linia|linie|linii|linijka|linijke|wiersz|wiersza|akapit|akapitu)",
  // Romanian: rând nou, linie nouă, paragraf nou, alineat nou
  "(?:rand|randul|linie|paragraf|alineat) (?:nou|noua)",
  // Czech and Slovak
  "nov[yey] (?:radek|radka|odstavec|riadok|odsek)",
  // Swedish, Danish
  "ny (?:rad|linje)",
  "nytt stycke",
  "nyt afsnit",
  // Finnish, Estonian
  "uusi (?:rivi|kappale)",
  "uus (?:rida|loik)",
  // Hungarian
  "uj (?:sor|bekezdes)",
  // Croatian, Slovenian
  "novi (?:red|odlomak)",
  "nova vrstica",
  "nov odstavek",
  // Latvian, Lithuanian
  "jauna (?:rinda|rindkopa)",
  "nauja (?:eilute|pastraipa)",
  // Maltese
  "linja gdida",
  "paragrafu gdid",
  // Russian, Ukrainian, Bulgarian
  "нов(?:ая|ую) строк[аи]",
  "с новой строки",
  "нов(?:ый|ого) абзац",
  "нов(?:ий|ого) рядок",
  "нов(?:ий) абзац",
  "нов ред",
  "нов абзац",
  // Greek
  "νεα (?:γραμμη|παραγραφος)",
];

// Unicode-aware word edges: \b only knows ASCII letters.
const SPOKEN_LAYOUT = new RegExp(`(?<![\\p{L}\\p{N}])(?:${PHRASES.join("|")})(?![\\p{L}\\p{N}])`, "u");

/** @param {string | null | undefined} text */
function fold(text) {
  return String(text || "")
    .normalize("NFD")
    .replace(/([\p{Script=Latin}\p{Script=Greek}])\p{M}+/gu, "$1")
    .normalize("NFC")
    .toLowerCase()
    .replace(/\s+/g, " ");
}

/**
 * True when `transcript` dictates a line break, paragraph or list item.
 * @param {string | null | undefined} transcript
 */
function saysLayout(transcript) {
  return SPOKEN_LAYOUT.test(fold(transcript));
}

module.exports = { saysLayout };
