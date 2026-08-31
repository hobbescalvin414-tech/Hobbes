const CJK = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
const WORD = /[\p{Letter}\p{Number}]/u;

export function countManuscriptWords(text: string): number {
  let count = 0;
  let inWord = false;

  for (const character of text) {
    if (CJK.test(character)) {
      if (inWord) count += 1;
      count += 1;
      inWord = false;
    } else if (WORD.test(character)) {
      inWord = true;
    } else if (inWord) {
      count += 1;
      inWord = false;
    }
  }

  return count + (inWord ? 1 : 0);
}
