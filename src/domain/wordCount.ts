const CJK = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
const WORD = /[\p{Letter}\p{Number}]/u;

export function countManuscriptWords(text: string): number {
  return scanWords(text);
}

export function manuscriptWords(text: string): string[] {
  const words: string[] = [];
  scanWords(text, words);
  return words;
}

function scanWords(text: string, words?: string[]): number {
  let count = 0;
  let start = -1;
  let offset = 0;

  for (const character of text) {
    const cjk = CJK.test(character);
    if (!cjk && WORD.test(character)) {
      if (start < 0) start = offset;
    } else if (start >= 0) {
      words?.push(text.slice(start, offset));
      count += 1;
      start = -1;
    }
    if (cjk) {
      words?.push(character);
      count += 1;
    }
    offset += character.length;
  }
  if (start >= 0) words?.push(text.slice(start));
  return count + (start >= 0 ? 1 : 0);
}
