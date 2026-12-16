/**
 * Type-to-find in a list of choices (a person to name a speaker with): what a choice is found by, and whether it
 * matches what was typed. Every typed word must appear somewhere in the choice, in any order; full-width and
 * half-width letters, upper and lower case, and katakana and hiragana count as the same.
 */

/** Text in one comparable form: NFKC (full-width → half-width), lower case, katakana → hiragana, single spaces. */
export function searchForm(text: string): string {
  return text
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[ァ-ヶ]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0x60))
    .replace(/[\s\u3000]+/g, ' ')
    .trim();
}

/** The typed words; none when nothing (but spaces) was typed. */
export function searchWords(query: string): string[] {
  const form = searchForm(query);
  return form ? form.split(' ') : [];
}

/** Whether a choice shown as `label`, also found by `keywords` (role, organization), matches every typed word. */
export function matchesSearch(words: string[], label: string, keywords: string[] = []): boolean {
  if (words.length === 0) return true;
  const haystack = searchForm([label, ...keywords].join(' '));
  // Also without spaces: "塩本直弘" finds "塩本 直弘", and "shiomotonao" finds "Shiomoto Naohiro".
  const joined = haystack.replace(/ /g, '');
  return words.every((w) => haystack.includes(w) || joined.includes(w));
}
