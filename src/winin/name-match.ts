// Canonical winin name matcher.
//
// Identity is established by phone-exact + single-match (the ATH-Móvil funds
// landed in that phone's account, and the IWCS search refuses on >1 row). The
// NAME is a secondary confirmation, matched on FIRST NAME with tolerance for
// Puerto-Rican / Spanish reality: accents, Spanish nicknames, IWCS display
// truncation, and minor spelling variation. A genuinely different first name
// (e.g. "Maria" vs "Franklin") still fails — that shared-phone / wrong-person
// guard is preserved.
//
// This policy is mirrored in the Python worker (winin_worker/name_match.py).
// Keep NICKNAME_GROUPS in sync between the two.

/** Fold accents, lowercase, drop non-letters, collapse whitespace. */
export function foldName(s: string): string {
  return (s ?? '')
    .normalize('NFD').replace(/[̀-ͯ]/g, '') // strip diacritics (á→a, ñ→n, ü→u)
    .toLowerCase()
    .replace(/[^a-z\s]/g, ' ')
    .split(/\s+/).filter(Boolean).join(' ');
}

// Spanish / PR nickname equivalence groups. Two names match if some group holds
// both. Nicknames can map to several formal names (beto → Roberto/Alberto/
// Humberto); that overlap = "could be the same person", which is fine because
// phone-exact + single-match already pinned identity.
const NICKNAME_GROUPS: string[][] = [
  ['jose', 'pepe', 'che'],
  ['francisco', 'paco', 'pancho', 'curro', 'quico', 'fran', 'cisco', 'frank'],
  ['ignacio', 'nacho'],
  ['guadalupe', 'lupe', 'lupita'],
  ['jesus', 'chuy', 'chucho'],
  ['roberto', 'beto', 'rober'],
  ['alberto', 'beto', 'tito', 'albert'],
  ['humberto', 'beto'],
  // 'Hery' is the everyday short form of 'Heriberto' in PR. Not derivable by
  // prefix (heriberto[3]='i', hery[3]='y') nor by edit distance (6), so without
  // this entry the gate reads the deposit's own account holder as a different
  // person. Deliberately WITHOUT 'beto': that token already links
  // roberto/alberto/humberto, and a fourth member would widen those matches.
  ['heriberto', 'hery', 'heri'],
  ['antonio', 'tono', 'tony', 'anton'],
  ['manuel', 'manolo', 'manu', 'lolo', 'manny', 'mane'],
  ['eduardo', 'lalo', 'edu', 'eddy', 'eddie'],
  ['enrique', 'quique', 'kike', 'henry'],
  ['guillermo', 'memo', 'guille', 'william', 'willy'],
  ['rafael', 'rafa', 'rafi'],
  ['gabriel', 'gabo', 'gaby'],
  ['gabriela', 'gaby', 'gabi'],
  ['concepcion', 'concha', 'conchita', 'conce'],
  ['dolores', 'lola', 'loli', 'lolita'],
  ['rosario', 'charo', 'chayo'],
  ['mercedes', 'meche', 'merche', 'mecha'],
  ['maria', 'mari'],
  ['isabel', 'chabela', 'isa'],
  ['fernando', 'fer', 'nando', 'ferni'],
  ['fernanda', 'fer', 'nanda'],
  ['alejandro', 'alex', 'ale', 'jandro', 'alejo', 'sandro'],
  ['alejandra', 'ale', 'sandra', 'jandra'],
  ['carlos', 'carlitos', 'charlie', 'carlo'],
  ['ricardo', 'ricky', 'richard', 'richi'],
  ['santiago', 'santi', 'chago', 'yago'],
  ['cristobal', 'cristo', 'cris'],
  ['juan', 'juanito', 'juancho'],
  ['juana', 'juanita'],
  ['pedro', 'perico', 'pedrito'],
  ['miguel', 'migue', 'mike', 'michael'],
  ['victor', 'vitin'],
  ['salvador', 'salva', 'chava', 'chavo'],
  ['sebastian', 'sebas', 'seba'],
  ['nicolas', 'nico'],
  ['patricia', 'pati', 'patty', 'tricia'],
  ['veronica', 'vero', 'veri'],
  ['beatriz', 'bea', 'betty'],
  ['leticia', 'leti'],
  ['catalina', 'cata', 'cathy'],
  ['ramon', 'moncho', 'monchi'],
  ['teresa', 'tere', 'teresita'],
  ['josefina', 'fina', 'chepina'],
  ['gerardo', 'gera', 'jerry'],
  ['gonzalo', 'chalo', 'gonza'],
  ['agustin', 'agus'],
  ['domingo', 'mingo'],
  ['felipe', 'pipo', 'feli'],
  ['gregorio', 'goyo'],
  ['leonardo', 'leo'],
  ['lorenzo', 'lencho'],
  ['mauricio', 'mau'],
  ['maximiliano', 'maxi', 'max'],
  ['sergio', 'checo', 'sergi'],
  ['vicente', 'chente'],
  ['ernesto', 'neto'],
  ['federico', 'fede', 'kiko'],
  ['arturo', 'art'],
  ['rosa', 'rosita', 'rosi'],
  ['carmen', 'carmela', 'carmelita', 'mamen'],
  ['ana', 'anita', 'ani'],
  ['elena', 'nena'],
  ['cristina', 'cris', 'cristi', 'tina'],
  ['claudia', 'clau'],
  ['daniela', 'dani'],
  ['daniel', 'dani', 'danny'],
  ['david', 'davo'],
  ['emilio', 'milo'],
  ['emiliano', 'emi'],
  ['javier', 'javi'],
  ['joaquin', 'quino'],
  ['jorge', 'coque', 'george'],
  ['julian', 'juli'],
  ['julio', 'julito'],
  ['lucia', 'lucy', 'luci'],
  ['luis', 'lucho', 'luisito', 'wicho'],
  ['margarita', 'marga', 'rita'],
  ['martin', 'tincho'],
  ['natalia', 'nati', 'nata'],
  ['pablo', 'pablito'],
  ['raul', 'rauli'],
  ['susana', 'susi'],
  ['valentina', 'vale', 'tina'],
  ['angel', 'angelito'],
  ['angela', 'angie', 'angelita'],
  ['adriana', 'adri'],
  ['andrea', 'andre'],
  ['esteban', 'teban'],
  ['tomas', 'tomasito'],
];

function nicknameEquivalent(a: string, b: string): boolean {
  return NICKNAME_GROUPS.some(g => g.includes(a) && g.includes(b));
}

function levenshtein(a: string, b: string): number {
  const m = a.length, n = b.length;
  if (!m) return n;
  if (!n) return m;
  let prev = Array.from({ length: n + 1 }, (_, j) => j);
  let curr = new Array<number>(n + 1).fill(0);
  for (let i = 1; i <= m; i++) {
    curr[0] = i;
    for (let j = 1; j <= n; j++) {
      curr[j] = Math.min(
        prev[j] + 1,
        curr[j - 1] + 1,
        prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1),
      );
    }
    [prev, curr] = [curr, prev];
  }
  return prev[n];
}

/** Are two FIRST names plausibly the same person? Accent-, nickname-,
 *  truncation-, and single-typo tolerant. */
export function firstNamesMatch(a: string, b: string): boolean {
  const fa = foldName(a).split(' ')[0] ?? '';
  const fb = foldName(b).split(' ')[0] ?? '';
  if (!fa || !fb) return false;
  if (fa === fb) return true;
  if (nicknameEquivalent(fa, fb)) return true;
  // IWCS display truncation: one first name is a prefix of the other.
  if (fa.length >= 3 && fb.length >= 3 && (fa.startsWith(fb) || fb.startsWith(fa))) return true;
  // A single-character spelling slip, on names long enough to stay safe.
  if (Math.max(fa.length, fb.length) >= 4 && levenshtein(fa, fb) <= 1) return true;
  return false;
}

/** Winin name gate: legacy order-insensitive token-set match (kept so nothing
 *  that matched before regresses) OR the tolerant first-name match. Purely
 *  additive — it never rejects a name that used to pass. */
export function namesMatch(a: string, b: string): boolean {
  const na = foldName(a), nb = foldName(b);
  if (!na || !nb) return false;
  if (na === nb) return true;
  const sa = new Set(na.split(' ')), sb = new Set(nb.split(' '));
  const smaller = sa.size <= sb.size ? sa : sb;
  const larger  = sa.size <= sb.size ? sb : sa;
  if ([...smaller].every(t => larger.has(t))) return true; // subset (extra middle name)
  return firstNamesMatch(a, b);
}

/** Is there a usable name to match on? ATH renders a sender with no display
 *  name as the literal "null null", which is an ABSENT name, not a wrong one. */
export function hasUsableName(name: string): boolean {
  const folded = foldName(name);
  return folded.split(' ').some(t => t && t !== 'null');
}

/** Letters of an email's local-part: alamop64@gmail.com -> "alamop". */
export function emailLocalLetters(email: string): string {
  const local = (email ?? '').split('@')[0] ?? '';
  return local.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z]/g, '');
}

/** Fallback confirmation: does the sender's email local-part contain a
 *  substantial (>=4-letter) token of the IWCS name? People routinely put their
 *  real name in their email (alamop64 -> "alamo"). Weak on its own, but layered
 *  on phone-exact + single-match it's a sound secondary confirmation — and a
 *  wrong person's email won't contain the right customer's name. */
export function emailLocalMatchesName(email: string, iwcsName: string): boolean {
  const local = emailLocalLetters(email);
  if (local.length < 4) return false;
  return foldName(iwcsName).split(' ').filter(t => t.length >= 4).some(t => local.includes(t));
}

/** Canonical identity confirmation for the deposit gate. Phone-exact +
 *  single-match is the identity; this confirms the NAME by the tolerant
 *  first-name matcher OR, when the email carries no usable name, by the
 *  sender's email local-part. Returns false for a genuinely different name
 *  that the email also doesn't corroborate (wrong-person guard). */
export function identityConfirmed(emailName: string, iwcsName: string, senderEmail?: string): boolean {
  if (hasUsableName(emailName) && namesMatch(emailName, iwcsName)) return true;
  if (senderEmail && emailLocalMatchesName(senderEmail, iwcsName)) return true;
  return false;
}
