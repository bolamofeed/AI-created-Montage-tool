import type {
  EditingStyle,
  HighlightItem,
  SubtitleItem,
  SubtitleStyle,
  SubtitleWord,
  TranscriptSegment,
  TranscriptWord,
  VideoType,
} from '../types/edl';

const SENTENCE_PUNCTUATION_REGEX = /[.!?؟،؛;]+$/;
const ARABIC_CHAR_REGEX = /[\u0600-\u06FF\u0750-\u077F\u08A0-\u08FF]/;

const ENGLISH_NO_SPLIT_BEFORE_NEXT = new Set([
  'a',
  'an',
  'the',
  'in',
  'on',
  'at',
  'to',
  'for',
  'of',
  'with',
  'by',
  'from',
  'as',
  'into',
  'onto',
  'per',
  'via',
  'over',
  'under',
  'about',
  'and',
  'or',
  'but',
  'this',
  'that',
  'these',
  'those',
  'my',
  'your',
  'our',
  'their',
  'his',
  'her',
  'its',
]);

const ARABIC_NO_SPLIT_BEFORE_NEXT = new Set([
  'ال',
  'و',
  'في',
  'من',
  'على',
  'إلى',
  'الى',
  'عن',
  'ب',
  'ل',
  'أو',
  'او',
  'ثم',
  'حتى',
  'مع',
  'عند',
  'بين',
  'ك',
  'ف',
  'إن',
  'أن',
  'ما',
  'لا',
]);

const ARABIC_PARTICLES_NO_TRAIL = new Set([
  'ال',
  'و',
  'ب',
  'ل',
  'في',
  'من',
  'على',
  'إلى',
  'الى',
  'عن',
]);

const STOP_WORDS = new Set([
  ...ENGLISH_NO_SPLIT_BEFORE_NEXT,
  ...ARABIC_NO_SPLIT_BEFORE_NEXT,
  'is',
  'are',
  'was',
  'were',
  'be',
  'been',
  'have',
  'has',
  'had',
  'it',
  'you',
  'we',
  'they',
  'he',
  'she',
  'هو',
  'هي',
  'هم',
  'ده',
  'دي',
  'دا',
  'اللي',
  'عشان',
  'يعني',
  'بس',
]);

export function containsArabic(text: string): boolean {
  return ARABIC_CHAR_REGEX.test(text);
}

export function stripEdgePunctuation(word: string): string {
  return word.replace(/^["'«»()[\]{}.,!?؟،؛:]+|["'«»()[\]{}.,!?؟،؛:]+$/g, '');
}

/**
 * Determines whether splitting right AFTER `currentWord` (before `nextWord`) would
 * violate grammar or clitic attachment rules in English or Arabic.
 */
export function shouldAvoidSplitAfter(currentWord: string, nextWord: string | undefined): boolean {
  if (!nextWord) return false;
  const cleanCurr = stripEdgePunctuation(currentWord);
  const cleanCurrLower = cleanCurr.toLowerCase();

  if (!cleanCurr) return false;

  // Never split between a hyphen/apostrophe clitic and its continuation
  if (cleanCurr.endsWith('-') || cleanCurr.endsWith('ـ') || nextWord.startsWith('-') || nextWord.startsWith("'")) {
    return true;
  }

  // English articles / prepositions / determiners
  if (ENGLISH_NO_SPLIT_BEFORE_NEXT.has(cleanCurrLower)) {
    return true;
  }

  // Arabic conjunctions / prepositions (و، في، من، على، إلى، عن، ب، ل) and single-letter clitics
  if (ARABIC_NO_SPLIT_BEFORE_NEXT.has(cleanCurr)) {
    return true;
  }

  // Single-character Arabic clitic token separated by whitespace
  if (ARABIC_CHAR_REGEX.test(cleanCurr) && cleanCurr.length === 1) {
    return true;
  }

  return false;
}

export function isWordEmphasized(
  word: TranscriptWord,
  highlights: HighlightItem[]
): boolean {
  const wordMid = (word.start + word.end) / 2;
  const nearHighlight = highlights.some(
    (h) => h.enabled && Math.abs(h.time - wordMid) <= 0.75
  );
  if (nearHighlight) return true;

  const clean = stripEdgePunctuation(word.word);
  if (!clean || STOP_WORDS.has(clean.toLowerCase()) || STOP_WORDS.has(clean)) {
    return false;
  }

  // ALL-CAPS English token (e.g. "4K", "PRO", "FREE")
  if (/^[A-Z]{3,}$/.test(clean)) return true;

  // Exclamation emphasis
  if (/[!؟]$/.test(word.word.trim()) && clean.length >= 4) return true;

  // Longer content words (ignoring Arabic definite prefix "ال" length)
  const effectiveLen = clean.startsWith('ال') ? clean.length - 2 : clean.length;
  return effectiveLen >= 7;
}

export interface GroupSubtitlesOptions {
  subtitleStyle: SubtitleStyle;
  videoType: VideoType;
  editingStyle?: EditingStyle;
  highlights?: HighlightItem[];
  maxCharsPerLine?: number;
  maxLines?: number;
  minDurationSec?: number;
  maxDurationSec?: number;
  pauseBreakSec?: number;
}

/**
 * Formats caption words into balanced 1–2 lines respecting maxCharsPerLine without
 * splitting attached prepositions/articles/conjunctions awkwardly when possible.
 */
export function formatCaptionLines(words: string[], maxCharsPerLine = 42, maxLines = 2): string[] {
  const joined = words.join(' ');
  if (joined.length <= maxCharsPerLine || maxLines <= 1 || words.length <= 1) {
    return [joined];
  }

  let bestSplitIdx = -1;
  let bestScore = Number.POSITIVE_INFINITY;

  for (let i = 1; i < words.length; i += 1) {
    const line1 = words.slice(0, i).join(' ');
    const line2 = words.slice(i).join(' ');
    if (line1.length <= maxCharsPerLine && line2.length <= maxCharsPerLine) {
      let penalty = Math.abs(line1.length - line2.length);
      if (shouldAvoidSplitAfter(words[i - 1], words[i])) {
        penalty += 30;
      }
      if (penalty < bestScore) {
        bestScore = penalty;
        bestSplitIdx = i;
      }
    }
  }

  if (bestSplitIdx > 0) {
    return [
      words.slice(0, bestSplitIdx).join(' '),
      words.slice(bestSplitIdx).join(' '),
    ];
  }

  // Fallback greedy wrap
  const line1Words: string[] = [];
  let idx = 0;
  while (idx < words.length) {
    const candidate = [...line1Words, words[idx]].join(' ');
    if (candidate.length > maxCharsPerLine && line1Words.length > 0) {
      break;
    }
    line1Words.push(words[idx]);
    idx += 1;
  }
  const line2Words = words.slice(idx);
  return line2Words.length > 0
    ? [line1Words.join(' '), line2Words.join(' ')]
    : [line1Words.join(' ')];
}

export function groupWordsIntoSubtitles(
  transcript: TranscriptSegment[],
  options: GroupSubtitlesOptions
): SubtitleItem[] {
  const allWords: TranscriptWord[] = transcript
    .flatMap((seg) => seg.words)
    .filter((w) => w.word.trim().length > 0)
    .sort((a, b) => a.start - b.start);

  if (allWords.length === 0) return [];

  const maxCharsPerLine = options.maxCharsPerLine ?? 42;
  const maxLines = options.maxLines ?? 2;
  const maxTotalChars = maxCharsPerLine * maxLines;
  const minDurationSec = options.minDurationSec ?? 0.8;
  const maxDurationSec = options.maxDurationSec ?? 4.0;
  const pauseBreakSec = options.pauseBreakSec ?? 0.35;
  const isShortForm =
    options.videoType === 'short_form' || options.subtitleStyle === 'karaoke';
  const maxWordsPerCaption = isShortForm ? 3 : 14;
  const highlights = options.highlights ?? [];

  const chunks: TranscriptWord[][] = [];
  let current: TranscriptWord[] = [];

  const flushCurrent = () => {
    if (current.length > 0) {
      chunks.push(current);
      current = [];
    }
  };

  for (let i = 0; i < allWords.length; i += 1) {
    const word = allWords[i];
    const nextWord = allWords[i + 1];

    if (current.length === 0) {
      current.push(word);
    } else {
      const prev = current[current.length - 1];
      const gap = word.start - prev.end;
      const projectedDuration = word.end - current[0].start;
      const projectedChars = [...current, word].map((w) => w.word).join(' ').length;
      const projectedWords = current.length + 1;

      const exceedsHardLimits =
        gap > pauseBreakSec ||
        projectedDuration > maxDurationSec ||
        projectedChars > maxTotalChars ||
        projectedWords > maxWordsPerCaption;

      if (exceedsHardLimits) {
        // If breaking right after an un-splittable connector and we have >1 word in current,
        // move that connector into the next chunk unless there's a big pause.
        if (
          gap <= pauseBreakSec &&
          current.length > 1 &&
          shouldAvoidSplitAfter(prev.word, word.word)
        ) {
          const carried = current.pop()!;
          flushCurrent();
          current.push(carried, word);
        } else {
          flushCurrent();
          current.push(word);
        }
      } else {
        current.push(word);
      }
    }

    const currDuration = current[current.length - 1].end - current[0].start;
    const endsSentence = SENTENCE_PUNCTUATION_REGEX.test(word.word.trim());
    const nextGap = nextWord ? nextWord.start - word.end : 999;

    if (
      endsSentence &&
      (currDuration >= minDurationSec || nextGap > pauseBreakSec || !nextWord)
    ) {
      if (!shouldAvoidSplitAfter(word.word, nextWord?.word) || nextGap > pauseBreakSec) {
        flushCurrent();
      }
    }
  }

  flushCurrent();

  // Enforce minimum 0.8s duration by extending end into silent gap (without overlapping next caption)
  // or merging tiny orphan tail chunks if contiguous.
  const normalizedChunks: TranscriptWord[][] = [];
  for (let i = 0; i < chunks.length; i += 1) {
    const chunk = chunks[i];
    const dur = chunk[chunk.length - 1].end - chunk[0].start;
    const prev = normalizedChunks[normalizedChunks.length - 1];

    if (
      dur < minDurationSec &&
      prev &&
      chunk[0].start - prev[prev.length - 1].end <= pauseBreakSec
    ) {
      const combined = [...prev, ...chunk];
      const combinedText = combined.map((w) => w.word).join(' ');
      const combinedDur = combined[combined.length - 1].end - combined[0].start;
      if (
        combinedDur <= maxDurationSec &&
        combinedText.length <= maxTotalChars &&
        (!isShortForm || combined.length <= maxWordsPerCaption + 1)
      ) {
        normalizedChunks[normalizedChunks.length - 1] = combined;
        continue;
      }
    }
    normalizedChunks.push(chunk);
  }

  // Never allow any caption to end on an Arabic particle (ال، و، ب، ل، في، من، على، إلى، عن)
  for (let i = 0; i < normalizedChunks.length - 1; i += 1) {
    while (normalizedChunks[i].length > 0) {
      const lastWord = normalizedChunks[i][normalizedChunks[i].length - 1];
      const cleanLast = stripEdgePunctuation(lastWord.word);
      if (!ARABIC_PARTICLES_NO_TRAIL.has(cleanLast)) {
        break;
      }
      if (normalizedChunks[i].length > 1) {
        const moved = normalizedChunks[i].pop()!;
        normalizedChunks[i + 1].unshift(moved);
      } else {
        // Single-particle chunk: merge into the start of the following chunk
        const moved = normalizedChunks[i].pop()!;
        normalizedChunks[i + 1].unshift(moved);
        normalizedChunks.splice(i, 1);
        i -= 1;
        break;
      }
    }
  }

  return normalizedChunks.map((chunkWords, idx) => {
    const start = chunkWords[0].start;
    const rawEnd = chunkWords[chunkWords.length - 1].end;
    const nextStart = normalizedChunks[idx + 1]?.[0]?.start ?? Number.POSITIVE_INFINITY;
    const desiredEnd = Math.max(rawEnd, start + minDurationSec);
    const end = Number(Math.min(desiredEnd, nextStart - 0.02, start + maxDurationSec).toFixed(3));
    const safeEnd = Math.max(rawEnd, end);

    const subtitleWords: SubtitleWord[] = chunkWords.map((w) => ({
      word: w.word,
      start: w.start,
      end: w.end,
      emphasis: isWordEmphasized(w, highlights),
    }));

    return {
      id: `local-sub-${idx + 1}`,
      enabled: true,
      start,
      end: safeEnd,
      words: subtitleWords,
    };
  });
}
