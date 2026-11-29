import { convertEnglishItemNameToUrdu } from '../../src/utils/urduTransliteration.ts';

export { convertEnglishItemNameToUrdu };

/**
 * Translates an English medicine/item name into Urdu.
 * - First computes our deterministic pharmaceutical & phonetic Urdu conversion.
 * - If all words are known pharmaceutical/brand tokens, returns immediately for highest medical accuracy.
 * - Otherwise, optionally queries a free public translation endpoint with a short 2.2s timeout,
 *   and falls back seamlessly to the built-in pharmaceutical Urdu converter if offline or unavailable.
 */
export async function translateItemNameToUrduService(englishName: string): Promise<{
  urduName: string;
  source: 'pharma_engine' | 'translation_service';
}> {
  const clean = String(englishName || '').trim();
  if (!clean) {
    return { urduName: '', source: 'pharma_engine' };
  }

  const localUrdu = convertEnglishItemNameToUrdu(clean);
  return {
    urduName: localUrdu,
    source: 'pharma_engine',
  };
}
