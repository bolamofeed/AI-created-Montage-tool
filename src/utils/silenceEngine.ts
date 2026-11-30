import type {
  CutItem,
  EditDecisionList,
  HighlightItem,
  LevelEnvelope,
  SilenceSettings,
  TranscriptSegment,
  TranscriptWord,
} from '../types/edl.ts';
import {
  MIN_CUT_DURATION_SEC,
  normalizeAndGuardCuts,
} from './time.ts';

export const MIN_DB_FLOOR = -120;
export const MAX_DB_CEIL = 0;

export const FFMPEG_LEVELS_COMMAND =
  'ffmpeg -i INPUT.mp4 -vn -af "astats=metadata=1:reset=1,ametadata=print:key=lavfi.astats.Overall.RMS_level:file=levels.txt" -f null -';

export const FFMPEG_SILENCEDETECT_COMMAND =
  'ffmpeg -i INPUT.mp4 -vn -af silencedetect=noise=-40dB:d=0.4 -f null - 2> silence.log';

export const DEFAULT_SILENCE_SETTINGS: SilenceSettings = {
  enabled: true,
  dbRange: { minDb: -90, maxDb: -40 },
  hysteresisDb: 3,
  minSilenceSec: 0.5,
  padBeforeSpeechSec: 0.08,
  padAfterSpeechSec: 0.12,
  mode: 'remove_all',
  keepPauseSec: 0.25,
  protectWords: true,
  protectPunchlinePauses: true,
  snapToQuietPoint: true,
  crossfadeFrames: 3,
};

export interface SilencePresetOption {
  id: 'gentle' | 'normal' | 'aggressive';
  label: string;
  maxDb: number;
  minDb: number;
  description: string;
}

export const SILENCE_PRESETS: SilencePresetOption[] = [
  {
    id: 'gentle',
    label: 'Gentle (-50 dB)',
    minDb: -90,
    maxDb: -50,
    description: 'Starting point for clean studio mics; trims only deep pauses.',
  },
  {
    id: 'normal',
    label: 'Normal (-40 dB)',
    minDb: -90,
    maxDb: -40,
    description: 'Balanced starting point for talking-head and vlog footage.',
  },
  {
    id: 'aggressive',
    label: 'Aggressive (-32 dB)',
    minDb: -90,
    maxDb: -32,
    description: 'Tight fast-paced starting point; verify with Auto-calibrate.',
  },
];

export function sanitizeDbValue(val: number): number {
  if (!Number.isFinite(val)) return MIN_DB_FLOOR;
  return Math.max(MIN_DB_FLOOR, Math.min(MAX_DB_CEIL, val));
}

export function getEnvelopeDuration(envelope: LevelEnvelope): number {
  if (envelope.duration && Number.isFinite(envelope.duration) && envelope.duration > 0) {
    return envelope.duration;
  }
  return Number((envelope.startTime + envelope.levelsDb.length * envelope.hopSec).toFixed(3));
}

function roundTime(t: number): number {
  return Number(t.toFixed(3));
}

function snapToFrameBoundary(t: number, fps: number, maxDuration: number): number {
  const safeFps = fps > 0 ? fps : 30;
  const snapped = Math.round(t * safeFps) / safeFps;
  return roundTime(Math.max(0, Math.min(maxDuration, snapped)));
}

function findQuietMinimumNear(
  envelope: LevelEnvelope,
  targetSec: number,
  searchRadiusSec = 0.08
): number {
  const { levelsDb, hopSec, startTime } = envelope;
  if (levelsDb.length === 0 || hopSec <= 0) return targetSec;

  const minSec = Math.max(startTime, targetSec - searchRadiusSec);
  const maxSec = targetSec + searchRadiusSec;
  const startIdx = Math.max(0, Math.floor((minSec - startTime) / hopSec));
  const endIdx = Math.min(levelsDb.length - 1, Math.ceil((maxSec - startTime) / hopSec));

  if (endIdx < startIdx) return targetSec;

  const targetIdx = Math.max(
    startIdx,
    Math.min(endIdx, Math.round((targetSec - startTime) / hopSec))
  );
  let bestIdx = targetIdx;
  let bestVal = sanitizeDbValue(levelsDb[targetIdx]);
  for (let i = startIdx; i <= endIdx; i += 1) {
    const v = sanitizeDbValue(levelsDb[i]);
    if (v < bestVal - 0.05) {
      bestVal = v;
      bestIdx = i;
    }
  }
  return roundTime(startTime + bestIdx * hopSec);
}

function measureIntervalDb(
  envelope: LevelEnvelope,
  startSec: number,
  endSec: number
): { avgDb: number; maxDb: number } {
  const { levelsDb, hopSec, startTime } = envelope;
  if (levelsDb.length === 0 || hopSec <= 0) {
    return { avgDb: -60, maxDb: -60 };
  }
  const sIdx = Math.max(0, Math.floor((startSec - startTime) / hopSec));
  const eIdx = Math.min(levelsDb.length - 1, Math.ceil((endSec - startTime) / hopSec));
  if (eIdx < sIdx) {
    const single = sanitizeDbValue(levelsDb[Math.max(0, Math.min(levelsDb.length - 1, sIdx))]);
    return { avgDb: roundTime(single), maxDb: roundTime(single) };
  }
  let sum = 0;
  let count = 0;
  let maxDb = MIN_DB_FLOOR;
  for (let i = sIdx; i <= eIdx; i += 1) {
    const v = sanitizeDbValue(levelsDb[i]);
    sum += v;
    count += 1;
    if (v > maxDb) maxDb = v;
  }
  return {
    avgDb: count > 0 ? Number((sum / count).toFixed(1)) : -60,
    maxDb: Number(maxDb.toFixed(1)),
  };
}

function subtractRanges(
  intervals: Array<{ start: number; end: number }>,
  blockers: Array<{ start: number; end: number }>
): Array<{ start: number; end: number }> {
  if (blockers.length === 0) return intervals;
  const sortedBlockers = [...blockers].sort((a, b) => a.start - b.start);
  let current = intervals;

  for (const blk of sortedBlockers) {
    if (blk.end <= blk.start) continue;
    const next: Array<{ start: number; end: number }> = [];
    for (const seg of current) {
      if (seg.end <= blk.start || seg.start >= blk.end) {
        next.push(seg);
        continue;
      }
      if (seg.start < blk.start) {
        next.push({ start: roundTime(seg.start), end: roundTime(blk.start) });
      }
      if (seg.end > blk.end) {
        next.push({ start: roundTime(blk.end), end: roundTime(seg.end) });
      }
    }
    current = next;
  }

  return current.filter((seg) => seg.end - seg.start > 0.01);
}

/**
 * Pure Silence Engine cut detector.
 * Returns CutItem[] with reason: "silence", source: "audio", avgDb, and maxDb.
 */
export function computeSilenceCuts(
  envelope: LevelEnvelope,
  settings: SilenceSettings,
  words?: TranscriptWord[],
  highlights?: HighlightItem[],
  fps = 30
): CutItem[] {
  const totalDuration = getEnvelopeDuration(envelope);
  if (totalDuration <= 0) return [];

  const minDb = Math.min(settings.dbRange.minDb, settings.dbRange.maxDb);
  const maxDb = Math.max(settings.dbRange.minDb, settings.dbRange.maxDb);
  const hysteresisDb = Math.max(0, settings.hysteresisDb);
  const minSilenceSec = Math.max(0.05, settings.minSilenceSec);
  const padBeforeSpeechSec = Math.max(0, settings.padBeforeSpeechSec);
  const padAfterSpeechSec = Math.max(0, settings.padAfterSpeechSec);

  let rawRuns: Array<{ start: number; end: number }> = [];

  if (envelope.source === 'ffmpeg-silencedetect' && envelope.detectedSilences) {
    rawRuns = envelope.detectedSilences
      .map((s) => ({
        start: Math.max(0, s.start),
        end: Math.min(totalDuration, s.end),
      }))
      .filter((s) => s.end - s.start >= minSilenceSec);
  } else {
    const { levelsDb, hopSec, startTime } = envelope;
    if (levelsDb.length === 0) return [];

    let inSilence = false;
    let runStartIdx = 0;

    for (let i = 0; i < levelsDb.length; i += 1) {
      const db = sanitizeDbValue(levelsDb[i]);
      if (!inSilence) {
        if (db >= minDb && db <= maxDb) {
          inSilence = true;
          runStartIdx = i;
        }
      } else {
        const stillInSilence = db >= minDb && db <= maxDb + hysteresisDb;
        if (!stillInSilence) {
          const s = roundTime(startTime + runStartIdx * hopSec);
          const e = roundTime(startTime + i * hopSec);
          if (e - s >= minSilenceSec) {
            rawRuns.push({ start: s, end: e });
          }
          inSilence = false;
        }
      }
    }

    if (inSilence) {
      const s = roundTime(startTime + runStartIdx * hopSec);
      const e = roundTime(Math.min(totalDuration, startTime + levelsDb.length * hopSec));
      if (e - s >= minSilenceSec) {
        rawRuns.push({ start: s, end: e });
      }
    }
  }

  // Apply speech padding & shorten_pauses & quiet-point/frame snapping
  let processed: Array<{ start: number; end: number }> = [];
  for (const run of rawRuns) {
    let start = run.start > 0.02 ? run.start + padAfterSpeechSec : run.start;
    let end = run.end < totalDuration - 0.02 ? run.end - padBeforeSpeechSec : run.end;

    if (end <= start) continue;

    if (settings.mode === 'shorten_pauses') {
      const keep = Math.max(0, settings.keepPauseSec);
      const dur = end - start;
      if (dur <= keep + MIN_CUT_DURATION_SEC * 0.5 && dur <= keep) {
        continue;
      }
      if (dur <= keep) continue;
      start += keep / 2;
      end -= keep / 2;
      if (end <= start) continue;
    }

    if (settings.snapToQuietPoint && envelope.levelsDb.length > 0) {
      const snappedStart = findQuietMinimumNear(envelope, start, 0.08);
      const snappedEnd = findQuietMinimumNear(envelope, end, 0.08);
      start = snapToFrameBoundary(snappedStart, fps, totalDuration);
      end = snapToFrameBoundary(snappedEnd, fps, totalDuration);
    } else {
      start = snapToFrameBoundary(start, fps, totalDuration);
      end = snapToFrameBoundary(end, fps, totalDuration);
    }

    if (end - start >= MIN_CUT_DURATION_SEC) {
      processed.push({ start, end });
    }
  }

  // Protect transcript words: subtract word intervals when protectWords is on
  const wordBlockers =
    settings.protectWords && words && words.length > 0
      ? words.map((w) => ({
          start: Math.max(0, w.start - 0.005),
          end: Math.min(totalDuration, w.end + 0.005),
        }))
      : [];

  if (wordBlockers.length > 0) {
    processed = subtractRanges(processed, wordBlockers).filter(
      (seg) => seg.end - seg.start >= MIN_CUT_DURATION_SEC
    );
  }

  // Protect 0.6s pauses before punchline / reveal / key_point highlights
  if (settings.protectPunchlinePauses && highlights && highlights.length > 0) {
    const protectedWindows = highlights
      .filter(
        (h) =>
          h.enabled &&
          (h.type === 'punchline' || h.type === 'reveal' || h.type === 'key_point')
      )
      .map((h) => ({
        start: Math.max(0, h.time - 0.6),
        end: h.time,
      }));

    if (protectedWindows.length > 0) {
      processed = processed.filter(
        (seg) =>
          !protectedWindows.some(
            (pw) => Math.min(seg.end, pw.end) > Math.max(seg.start, pw.start)
          )
      );
    }
  }

  // Build candidate CutItems and run timeline guardrails
  const candidateCuts: CutItem[] = processed.map((seg, idx) => ({
    id: `audio-silence-raw-${idx}`,
    enabled: true,
    start: seg.start,
    end: seg.end,
    reason: 'silence',
    source: 'audio',
    note: settings.mode === 'shorten_pauses' ? 'Shortened pause' : 'Audio silence',
  }));

  let guarded = normalizeAndGuardCuts(candidateCuts, totalDuration).normalizedCuts;

  // Enforce strict word-protection invariant AFTER adjacent-cut merging so merging can never swallow a word
  if (wordBlockers.length > 0 && guarded.length > 0) {
    const cleanRanges = subtractRanges(
      guarded.map((c) => ({ start: c.start, end: c.end })),
      wordBlockers
    ).filter((seg) => seg.end - seg.start >= MIN_CUT_DURATION_SEC);

    guarded = cleanRanges.map((seg, idx) => ({
      id: `audio-silence-${idx}`,
      enabled: true,
      start: seg.start,
      end: seg.end,
      reason: 'silence',
      source: 'audio',
      note: settings.mode === 'shorten_pauses' ? 'Shortened pause' : 'Audio silence',
    }));
  } else {
    guarded = guarded.map((c, idx) => ({
      ...c,
      id: `audio-silence-${idx}`,
      source: 'audio',
      reason: 'silence',
    }));
  }

  // Attach measured avgDb and maxDb
  return guarded.map((cut) => {
    const stats = measureIntervalDb(envelope, cut.start, cut.end);
    return {
      ...cut,
      avgDb: stats.avgDb,
      maxDb: stats.maxDb,
    };
  });
}

export interface HistogramBin {
  db: number;
  count: number;
}

export interface AutoCalibrationResult {
  noiseFloorDb: number;
  speechLevelDb: number;
  splitDb: number;
  suggestedMaxDb: number;
  histogram: HistogramBin[];
}

/**
 * Builds a 1 dB histogram from -120 dB to 0 dB and runs Otsu's method
 * to find the optimal threshold separating noise mode from speech mode.
 */
export function autoCalibrate(envelope: LevelEnvelope): AutoCalibrationResult {
  const bins = new Float64Array(121); // index 0 => -120 dB, index 120 => 0 dB
  const { levelsDb } = envelope;

  for (let i = 0; i < levelsDb.length; i += 1) {
    const db = sanitizeDbValue(levelsDb[i]);
    const idx = Math.max(0, Math.min(120, Math.round(db) - MIN_DB_FLOOR));
    bins[idx] += 1;
  }

  const histogram: HistogramBin[] = [];
  let totalWeight = 0;
  let totalSum = 0;
  for (let i = 0; i < 121; i += 1) {
    const db = MIN_DB_FLOOR + i;
    const count = bins[i];
    histogram.push({ db, count });
    totalWeight += count;
    totalSum += db * count;
  }

  if (totalWeight === 0) {
    return {
      noiseFloorDb: -60,
      speechLevelDb: -18,
      splitDb: -38,
      suggestedMaxDb: -40,
      histogram,
    };
  }

  let w0 = 0;
  let sum0 = 0;
  let bestVariance = -1;
  let firstBestIdx = 80;
  let lastBestIdx = 80;
  let bestNoiseMean = -60;
  let bestSpeechMean = -18;

  for (let i = 0; i < 120; i += 1) {
    const count = bins[i];
    const db = MIN_DB_FLOOR + i;
    w0 += count;
    sum0 += db * count;

    const w1 = totalWeight - w0;
    if (w0 === 0 || w1 === 0) continue;

    const mu0 = sum0 / w0;
    const mu1 = (totalSum - sum0) / w1;
    const betweenVar = w0 * w1 * (mu0 - mu1) * (mu0 - mu1);

    if (betweenVar > bestVariance + 1e-6) {
      bestVariance = betweenVar;
      firstBestIdx = i;
      lastBestIdx = i;
      bestNoiseMean = mu0;
      bestSpeechMean = mu1;
    } else if (Math.abs(betweenVar - bestVariance) <= 1e-6) {
      lastBestIdx = i;
    }
  }

  const bestSplitIdx = Math.round((firstBestIdx + lastBestIdx) / 2);
  const splitDb = MIN_DB_FLOOR + bestSplitIdx;
  const minSafeNoise = Math.round(bestNoiseMean) + 1;
  const suggestedMaxDb = Math.max(
    minSafeNoise,
    Math.min(-10, Math.round(splitDb - 2))
  );

  return {
    noiseFloorDb: Number(bestNoiseMean.toFixed(1)),
    speechLevelDb: Number(bestSpeechMean.toFixed(1)),
    splitDb,
    suggestedMaxDb,
    histogram,
  };
}

/**
 * Applies quiet-point snapping (+/- 80 ms) + frame snapping to cuts from non-audio sources
 * (e.g. Gemini filler / false_start cuts) so edges do not clip syllables.
 */
export function refineBoundaries(
  cuts: CutItem[],
  envelope: LevelEnvelope,
  fps = 30,
  searchRadiusSec = 0.08
): CutItem[] {
  const totalDuration = getEnvelopeDuration(envelope);
  if (envelope.levelsDb.length === 0 || totalDuration <= 0) return cuts;

  return cuts.map((cut) => {
    if (cut.locked || cut.source === 'audio') return cut;
    const snappedStart = snapToFrameBoundary(
      findQuietMinimumNear(envelope, cut.start, searchRadiusSec),
      fps,
      totalDuration
    );
    const snappedEnd = snapToFrameBoundary(
      findQuietMinimumNear(envelope, cut.end, searchRadiusSec),
      fps,
      totalDuration
    );
    if (snappedEnd - snappedStart < MIN_CUT_DURATION_SEC) {
      return cut;
    }
    const stats = measureIntervalDb(envelope, snappedStart, snappedEnd);
    return {
      ...cut,
      start: snappedStart,
      end: snappedEnd,
      avgDb: cut.avgDb ?? stats.avgDb,
      maxDb: cut.maxDb ?? stats.maxDb,
    };
  });
}

/**
 * Merges audio-sourced silence cuts with AI semantic cuts and locked manual cuts.
 * - Keeps `locked: true` cuts (both Force Remove enabled:true and Force Keep enabled:false) untouched.
 * - AI cuts win whenever they overlap audio cuts.
 * - Ensures tagged `source: 'audio' | 'ai' | 'manual'`.
 */
export function mergeAudioAndAiCuts(
  audioCuts: CutItem[],
  existingCuts: CutItem[],
  videoDuration: number,
  protectWords = true,
  words?: TranscriptWord[]
): CutItem[] {
  const preservedNonAudio = existingCuts
    .filter((c) => {
      if (c.locked) return true;
      const resolvedSource = c.source ?? (c.reason === 'silence' || c.reason === 'dead_air' ? 'audio' : 'ai');
      return resolvedSource !== 'audio';
    })
    .map((c) => ({
      ...c,
      source: c.source ?? (c.reason === 'silence' || c.reason === 'dead_air' ? 'audio' : 'ai'),
    }));

  // Any AI cut or locked cut (including Force Keep enabled:false, locked:true) blocks overlapping audio cuts
  const blockerRanges = preservedNonAudio.map((c) => ({
    start: c.start,
    end: c.end,
  }));

  const wordBlockers =
    protectWords && words && words.length > 0
      ? words.map((w) => ({
          start: Math.max(0, w.start - 0.005),
          end: Math.min(videoDuration, w.end + 0.005),
        }))
      : [];

  const allBlockers = [...blockerRanges, ...wordBlockers];
  const filteredAudioRanges = subtractRanges(
    audioCuts.filter((c) => c.enabled).map((c) => ({ start: c.start, end: c.end })),
    allBlockers
  ).filter((seg) => seg.end - seg.start >= MIN_CUT_DURATION_SEC);

  const rebuiltAudio: CutItem[] = filteredAudioRanges.map((seg, idx) => {
    const match = audioCuts.find(
      (orig) => seg.start >= orig.start - 0.05 && seg.end <= orig.end + 0.05
    );
    return {
      id: `audio-silence-${Date.now().toString(36)}-${idx}`,
      enabled: true,
      start: seg.start,
      end: seg.end,
      reason: 'silence',
      source: 'audio',
      avgDb: match?.avgDb,
      maxDb: match?.maxDb,
      note: match?.note ?? 'Audio silence',
    };
  });

  return [...preservedNonAudio, ...rebuiltAudio].sort(
    (a, b) => a.start - b.start || a.end - b.end
  );
}

/* ============================================================================
 * Level Sources:
 * A. FFmpeg levels.txt (astats RMS_level)
 * B. FFmpeg silencedetect log
 * C. Stage 3 browser extraction stub
 * +  Offline synthetic envelope generator for Sample Projects
 * ========================================================================== */

export interface ParsedLevelsImportResult {
  envelope: LevelEnvelope;
  parsedDurationSec: number;
  frameCount: number;
}

/**
 * Parses output from:
 * ffmpeg -i INPUT.mp4 -vn -af "astats=metadata=1:reset=1,ametadata=print:key=lavfi.astats.Overall.RMS_level:file=levels.txt" -f null -
 */
export function parseFfmpegLevelsText(
  text: string,
  hopSec = 0.01
): ParsedLevelsImportResult {
  if (!text || !text.trim()) {
    throw new Error('Levels file is empty.');
  }
  const lines = text.split(/\r?\n/);
  const samples: Array<{ time: number; db: number }> = [];
  let pendingTime: number | null = null;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;

    const ptsMatch = line.match(/pts_time:([+-]?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)/);
    if (ptsMatch) {
      const t = Number(ptsMatch[1]);
      if (Number.isFinite(t) && t >= 0) {
        pendingTime = t;
      }
      // Also handle rare single-line occurrences
    }

    const rmsMatch = line.match(/lavfi\.astats\.Overall\.RMS_level=([^\s]+)/i);
    if (rmsMatch && pendingTime !== null) {
      const rawVal = rmsMatch[1].trim().toLowerCase();
      let db = MIN_DB_FLOOR;
      if (rawVal === '-inf' || rawVal === '-infinity' || rawVal === 'nan') {
        db = MIN_DB_FLOOR;
      } else {
        const parsed = Number(rawVal);
        db = Number.isFinite(parsed) ? sanitizeDbValue(parsed) : MIN_DB_FLOOR;
      }
      samples.push({ time: pendingTime, db });
      pendingTime = null;
    }
  }

  if (samples.length === 0) {
    throw new Error(
      'No valid "pts_time:" + "lavfi.astats.Overall.RMS_level=" entries found in levels.txt.'
    );
  }

  samples.sort((a, b) => a.time - b.time);
  const startTime = 0;
  const maxTime = samples[samples.length - 1].time;
  const parsedDurationSec = roundTime(Math.max(hopSec, maxTime + hopSec));
  const totalBins = Math.max(1, Math.ceil(parsedDurationSec / hopSec));
  const levelsDb = new Float32Array(totalBins);

  // Resample onto uniform hopSec grid via bin-averaging / nearest hold
  const sums = new Float64Array(totalBins);
  const counts = new Uint32Array(totalBins);

  for (const s of samples) {
    const idx = Math.max(0, Math.min(totalBins - 1, Math.floor(s.time / hopSec)));
    sums[idx] += s.db;
    counts[idx] += 1;
  }

  let lastDb = samples[0].db;
  for (let i = 0; i < totalBins; i += 1) {
    if (counts[i] > 0) {
      lastDb = sums[i] / counts[i];
    }
    levelsDb[i] = sanitizeDbValue(lastDb);
  }

  return {
    envelope: {
      hopSec,
      startTime,
      levelsDb,
      source: 'ffmpeg-import',
      duration: parsedDurationSec,
    },
    parsedDurationSec,
    frameCount: samples.length,
  };
}

export interface ParsedSilenceDetectResult {
  envelope: LevelEnvelope;
  intervals: Array<{ start: number; end: number }>;
  parsedDurationSec: number;
}

/**
 * Parses output from:
 * ffmpeg -i INPUT.mp4 -vn -af silencedetect=noise=-40dB:d=0.4 -f null - 2> silence.log
 */
export function parseFfmpegSilenceDetectLog(
  text: string,
  durationHintSec?: number,
  hopSec = 0.01
): ParsedSilenceDetectResult {
  if (!text || !text.trim()) {
    throw new Error('Silence log is empty.');
  }

  const lines = text.split(/\r?\n/);
  const intervals: Array<{ start: number; end: number }> = [];
  let pendingStart: number | null = null;
  let maxSeenTime = 0;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;

    const startMatch = line.match(/silence_start:\s*([+-]?\d+(?:\.\d+)?)/i);
    if (startMatch) {
      const s = Number(startMatch[1]);
      if (Number.isFinite(s) && s >= 0) {
        pendingStart = s;
        maxSeenTime = Math.max(maxSeenTime, s);
      }
      continue;
    }

    const endMatch = line.match(/silence_end:\s*([+-]?\d+(?:\.\d+)?)/i);
    if (endMatch) {
      const e = Number(endMatch[1]);
      if (Number.isFinite(e) && e >= 0) {
        maxSeenTime = Math.max(maxSeenTime, e);
        if (pendingStart !== null && e > pendingStart) {
          intervals.push({ start: roundTime(pendingStart), end: roundTime(e) });
        }
        pendingStart = null;
      }
    }
  }

  if (pendingStart !== null && durationHintSec && durationHintSec > pendingStart) {
    intervals.push({ start: roundTime(pendingStart), end: roundTime(durationHintSec) });
    maxSeenTime = Math.max(maxSeenTime, durationHintSec);
  }

  if (intervals.length === 0) {
    throw new Error('No valid "silence_start:" / "silence_end:" entries found in silence.log.');
  }

  const parsedDurationSec = roundTime(
    Math.max(durationHintSec ?? 0, maxSeenTime, intervals[intervals.length - 1].end)
  );
  const totalBins = Math.max(1, Math.ceil(parsedDurationSec / hopSec));
  const levelsDb = new Float32Array(totalBins).fill(-18);

  for (const iv of intervals) {
    const sIdx = Math.max(0, Math.floor(iv.start / hopSec));
    const eIdx = Math.min(totalBins - 1, Math.ceil(iv.end / hopSec));
    for (let i = sIdx; i <= eIdx; i += 1) {
      levelsDb[i] = -60;
    }
  }

  return {
    envelope: {
      hopSec,
      startTime: 0,
      levelsDb,
      source: 'ffmpeg-silencedetect',
      duration: parsedDurationSec,
      detectedSilences: intervals,
    },
    intervals,
    parsedDurationSec,
  };
}

export interface BrowserExtractLevelsResult {
  ok: false;
  reason: 'not available yet';
  message: string;
}

/**
 * Stage 3 interface placeholder: will extract RMS levels in-browser via windowed ffmpeg.wasm
 * (shared with the Stage 3 Whisper audio pipeline).
 */
export async function extractLevels(
  _file: File,
  onProgress?: (pct: number, message: string) => void
): Promise<BrowserExtractLevelsResult> {
  onProgress?.(0, 'In-browser audio extraction is scheduled for Stage 3.');
  return {
    ok: false,
    reason: 'not available yet',
    message:
      'In-browser extraction is not available yet (Stage 3 ffmpeg.wasm audio step). Use FFmpeg levels.txt or silencedetect import now.',
  };
}

/**
 * Deterministic synthetic RMS envelope generator for offline sample projects or preview before audio import.
 * Shapes speech syllables at ~-22..-13 dB around transcript words and silence/breath floors at ~-62..-36 dB.
 */
export function generateSyntheticEnvelopeForProject(
  edl: Pick<EditDecisionList, 'transcript' | 'cuts'>,
  durationSec: number,
  hopSec = 0.01
): LevelEnvelope {
  const safeDur = Math.max(1, durationSec);
  const count = Math.max(1, Math.ceil(safeDur / hopSec));
  const levelsDb = new Float32Array(count);
  const allWords = edl.transcript.flatMap((seg) => seg.words);

  for (let i = 0; i < count; i += 1) {
    const t = i * hopSec;
    // Deterministic room-tone noise floor (-62 dB to -53 dB)
    const roomJitter = Math.sin(i * 0.37) * 2.5 + Math.cos(i * 0.13) * 1.8;
    let db = -57.5 + roomJitter;

    // Gentle breath/chair noise near 1/3 of sample pauses (~-37 dB) so Gentle vs Normal vs Aggressive presets visibly differ
    const matchingCut = edl.cuts.find((c) => t >= c.start && t <= c.end);
    if (matchingCut) {
      const cutMid = (matchingCut.start + matchingCut.end) / 2;
      if (Math.abs(t - cutMid) <= 0.45 && matchingCut.reason === 'dead_air') {
        db = -37 + Math.sin(i * 0.6) * 2.2;
      } else {
        db = -63 + Math.sin(i * 0.4) * 2.0;
      }
    }

    // Check active spoken word
    const activeWord = allWords.find((w) => t >= w.start && t <= w.end);
    if (activeWord) {
      const span = Math.max(0.05, activeWord.end - activeWord.start);
      const pos = (t - activeWord.start) / span;
      // Speech arc from -23 dB at consonant edges to -13.5 dB vowel peak
      const vowelEnvelope = Math.sin(pos * Math.PI);
      db = -23 + vowelEnvelope * 9.5 + Math.sin(i * 0.9) * 1.4;
    }

    levelsDb[i] = sanitizeDbValue(db);
  }

  return {
    hopSec,
    startTime: 0,
    levelsDb,
    source: 'synthetic',
    duration: safeDur,
  };
}

/* ============================================================================
 * Optional Local Repeat Detector
 * ========================================================================== */

export interface RepeatCandidate {
  id: string;
  start: number;
  end: number;
  firstThreeWords: string;
  earlierText: string;
  laterText: string;
  gapSec: number;
  needsReview: true;
}

function normalizeWordsForRepeat(text: string): string[] {
  return text
    .toLowerCase()
    // Strip Arabic diacritics & tatweel
    .replace(/[\u064B-\u065F\u0670\u0640]/g, '')
    // Normalize common Arabic hamza variants for loose dialect matching
    .replace(/[أإآ]/g, 'ا')
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .trim()
    .split(/\s+/)
    .filter(Boolean);
}

/**
 * Flags candidate repeated takes when two consecutive sentences start with the same first 3 words
 * within 15 seconds, keeping the later take by default and marking needsReview: true.
 */
export function detectRepeatedTakes(
  transcript: TranscriptSegment[],
  maxGapSec = 15
): RepeatCandidate[] {
  if (transcript.length === 0) return [];

  interface SentenceUnit {
    start: number;
    end: number;
    text: string;
    tokens: string[];
  }

  const sentences: SentenceUnit[] = [];
  const sortedSegs = [...transcript].sort((a, b) => a.start - b.start);

  for (const seg of sortedSegs) {
    if (seg.words.length >= 3) {
      // Split segment on sentence-ending punctuation when present
      let bufStartIdx = 0;
      for (let i = 0; i < seg.words.length; i += 1) {
        const w = seg.words[i];
        const isLast = i === seg.words.length - 1;
        const endsSentence = /[.?!؟!]$/.test(w.word.trim());
        if (endsSentence || isLast) {
          const slice = seg.words.slice(bufStartIdx, i + 1);
          const text = slice.map((x) => x.word).join(' ');
          const tokens = normalizeWordsForRepeat(text);
          if (slice.length > 0 && tokens.length >= 3) {
            sentences.push({
              start: slice[0].start,
              end: slice[slice.length - 1].end,
              text,
              tokens,
            });
          }
          bufStartIdx = i + 1;
        }
      }
    } else {
      const tokens = normalizeWordsForRepeat(seg.text);
      if (tokens.length >= 3) {
        sentences.push({
          start: seg.start,
          end: seg.end,
          text: seg.text,
          tokens,
        });
      }
    }
  }

  const candidates: RepeatCandidate[] = [];
  for (let i = 0; i < sentences.length - 1; i += 1) {
    const a = sentences[i];
    const b = sentences[i + 1];
    const gapSec = b.start - a.start;
    if (gapSec < 0 || gapSec > maxGapSec) continue;

    const headA = a.tokens.slice(0, 3).join(' ');
    const headB = b.tokens.slice(0, 3).join(' ');
    if (headA.length > 0 && headA === headB && b.start > a.start + 0.3) {
      candidates.push({
        id: `repeat-cand-${i}-${Math.round(a.start * 100)}`,
        start: roundTime(a.start),
        end: roundTime(Math.min(b.start - 0.05, Math.max(a.end, a.start + 0.35))),
        firstThreeWords: headA,
        earlierText: a.text,
        laterText: b.text,
        gapSec: Number(gapSec.toFixed(2)),
        needsReview: true,
      });
    }
  }

  return candidates;
}
