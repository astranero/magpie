import { describe, it, expect } from 'vitest';
import { unicodeTokens, unicodeKey, meaningfulTokens } from '../unicode-text';

describe('unicode-text combining mark handling (FILE-58-7)', () => {
  it('keeps NFD-decomposed Latin words intact and normalizes them to NFC', () => {
    const nfdNaive = 'nai\u0308ve';
    const nfdCafe = 'cafe\u0301';
    expect(unicodeTokens(`${nfdNaive} ${nfdCafe}`)).toEqual(['naïve', 'café']);
    expect(unicodeKey(nfdNaive)).toBe(unicodeKey('naïve'));
  });

  it('does not split Devanagari words at combining marks (virama / vowel matras)', () => {
    expect(unicodeTokens('नमस्ते दुनिया')).toEqual(['नमस्ते', 'दुनिया']);
    expect(meaningfulTokens('नमस्ते दुनिया')).toEqual(['नमस्ते', 'दुनिया']);
    expect(unicodeKey('नमस्ते!')).toBe('नमस्ते');
  });

  it('does not split Arabic words with diacritics (tashkeel)', () => {
    const arabic = 'مَرْحَبًا بِالْعَالَمِ';
    expect(unicodeTokens(arabic)).toEqual(['مَرْحَبًا', 'بِالْعَالَمِ']);
    expect(unicodeKey(arabic)).toBe('مَرْحَبًابِالْعَالَمِ');
  });
});
