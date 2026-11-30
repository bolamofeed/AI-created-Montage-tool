import { loadFont as loadCairo } from '@remotion/google-fonts/Cairo';
import { loadFont as loadNotoNaskhArabic } from '@remotion/google-fonts/NotoNaskhArabic';
import { loadFont as loadPlusJakartaSans } from '@remotion/google-fonts/PlusJakartaSans';
import { loadFont as loadTajawal } from '@remotion/google-fonts/Tajawal';
import type { ArabicFontOption } from '../types/edl';

const SYSTEM_ARABIC_FALLBACK =
  '"Cairo", "Tajawal", "Noto Naskh Arabic", "Geeza Pro", "Segoe UI", Tahoma, Arial, sans-serif';
const SYSTEM_LATIN_FALLBACK =
  '"Plus Jakarta Sans", "DM Sans", -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';

const loadedCairo = loadCairo('normal', {
  weights: ['400', '700'],
  subsets: ['arabic', 'latin'],
});

const loadedTajawal = loadTajawal('normal', {
  weights: ['400', '700'],
  subsets: ['arabic', 'latin'],
});

const loadedNotoNaskh = loadNotoNaskhArabic('normal', {
  weights: ['400', '700'],
  subsets: ['arabic', 'latin'],
});

const loadedJakarta = loadPlusJakartaSans('normal', {
  weights: ['600', '700'],
  subsets: ['latin'],
});

export function getSubtitleFontFamily(arabicFont: ArabicFontOption, isRtl: boolean): string {
  if (!isRtl) {
    return `${loadedJakarta.fontFamily}, ${SYSTEM_LATIN_FALLBACK}`;
  }

  switch (arabicFont) {
    case 'Tajawal':
      return `${loadedTajawal.fontFamily}, ${SYSTEM_ARABIC_FALLBACK}`;
    case 'NotoNaskhArabic':
      return `${loadedNotoNaskh.fontFamily}, ${SYSTEM_ARABIC_FALLBACK}`;
    case 'system':
      return '"Geeza Pro", "Segoe UI", "Tahoma", "Arial", sans-serif';
    case 'Cairo':
    default:
      return `${loadedCairo.fontFamily}, ${SYSTEM_ARABIC_FALLBACK}`;
  }
}

export async function waitForSubtitleFonts(arabicFont: ArabicFontOption, isRtl: boolean): Promise<void> {
  if (!isRtl) {
    await loadedJakarta.waitUntilDone();
    return;
  }
  switch (arabicFont) {
    case 'Tajawal':
      await loadedTajawal.waitUntilDone();
      break;
    case 'NotoNaskhArabic':
      await loadedNotoNaskh.waitUntilDone();
      break;
    case 'system':
      break;
    case 'Cairo':
    default:
      await loadedCairo.waitUntilDone();
      break;
  }
}
