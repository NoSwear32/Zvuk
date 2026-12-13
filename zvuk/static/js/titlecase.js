// Title case that leaves the small joining words of most European languages in lower case.
// Words that are ordinary English words elsewhere ("die", "no", "do", "met") are deliberately not listed.
const MINOR = new Set(`
a an and as at but by for from if in into nor of on onto or the to via with vs feat ft
und oder aber der das den dem des ein eine einer eines einem im am auf aus bei mit von vom zu zum zur für
et ou de du le la les un une à au aux en dans par pour sur avec sans
y e o u el los las del al con por sin una
ed di da della dei delle il lo gli uno su per tra fra
em com um uma os
van voor het een op uit naar
i na za od iz sa s k ka po pa ni ali ili uz kroz pod nad pri bez kod
w z ze lub oraz dla przy
och og eller av på med till til
`.trim().split(/\s+/));
// "i" means "and" in several languages but is the pronoun in English
// shortcut: guessed from a few common English words; a language choice would be needed to do better
const ENGLISH = new Set(['the', 'you', 'my', 'your', 'and', 'am', 'love', 'what', 'when', 'how', 'know', 'want', 'never', 'should', "can't", "don't"]);
const bare = (w) => w.toLowerCase().replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '');

export function titleCase(text) {
  let s = String(text).trim().replace(/\s+/g, ' ');
  if (s === s.toUpperCase()) s = s.toLowerCase();
  const words = s.split(' ');
  const english = words.some((w) => ENGLISH.has(bare(w)));
  return words.map((word, i) => {
    const core = bare(word);
    const starts = i === 0 || i === words.length - 1 || /^[([{"“„«]/.test(word) || /^[-–—/]$|[:.?!]$/.test(words[i - 1]);
    if (!starts && MINOR.has(core) && !(core === 'i' && english)) return word.toLowerCase();
    if (/\p{L}\p{Lu}/u.test(word)) return word; // "McCartney", "iPhone", "AC/DC"
    return word.replace(/^([^\p{L}\p{N}]*)(\p{Ll})/u, (_, lead, c) => lead + c.toUpperCase());
  }).join(' ');
}
