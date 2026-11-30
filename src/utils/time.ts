import type {
  AspectRatio,
  CutItem,
  KeptSegment,
  TargetFps,
  TimelineGuardrailStats,
  TimelineMapping,
  TranscriptWord,
} from '../types/edl';

export const MIN_KEPT_SEGMENT_SEC = 0.5;
export const MIN_CUT_DURATION_SEC = 0.3;
export const MERGE_CUT_GAP_SEC = 0.5;
export const MAX_RECOMMENDED_SEQUENCES = 150;

export function isValidRemotionVersion(version: string): boolean {
  return /^4\.\d+\.\d+$/.test(version.trim());
}

export function secondsToFrames(seconds: number, fps: number): number {
  return Math.round(seconds * fps);
}

export function formatTimecode(seconds: number, fps: number): string {
  const safeSeconds = Math.max(0, Number.isFinite(seconds) ? seconds : 0);
  const totalFrames = Math.round(safeSeconds * fps);
  const frames = totalFrames % fps;
  const totalWholeSeconds = Math.floor(totalFrames / fps);
  const secs = totalWholeSeconds % 60;
  const mins = Math.floor(totalWholeSeconds / 60) % 60;
  const hrs = Math.floor(totalWholeSeconds / 3600);

  const pad = (n: number) => String(n).padStart(2, '0');
  if (hrs > 0) {
    return `${pad(hrs)}:${pad(mins)}:${pad(secs)}:${pad(frames)}`;
  }
  return `${pad(mins)}:${pad(secs)}:${pad(frames)}`;
}

export function formatSecondsCompact(seconds: number): string {
  const safe = Math.max(0, Number.isFinite(seconds) ? seconds : 0);
  const mins = Math.floor(safe / 60);
  const secs = (safe % 60).toFixed(1).padStart(4, '0');
  return `${String(mins).padStart(2, '0')}:${secs}s`;
}

export function getDimensionsForAspectRatio(aspectRatio: AspectRatio): {
  width: number;
  height: number;
} {
  switch (aspectRatio) {
    case '9:16':
      return { width: 1080, height: 1920 };
    case '1:1':
      return { width: 1080, height: 1080 };
    case '16:9':
    default:
      return { width: 1920, height: 1080 };
  }
}

export interface NormalizedCutsResult {
  normalizedCuts: CutItem[];
  droppedShortCuts: number;
  mergedAdjacentCuts: number;
  adjustedShortKeptGaps: number;
}

/**
 * Enforces Stage 1 cut guardrails:
 * - Ignores disabled cuts
 * - Clamps to [0, videoDuration]
 * - Drops cuts shorter than 0.3s
 * - Merges overlapping or near-adjacent cuts whose gap < 0.5s (enforcing min kept >= 0.5s between cuts)
 * - Absorbs leading/trailing kept slivers < 0.5s into adjacent cuts
 */
export function normalizeAndGuardCuts(
  cuts: CutItem[],
  videoDuration: number
): NormalizedCutsResult {
  const safeDuration = Math.max(0, Number.isFinite(videoDuration) ? videoDuration : 0);
  if (safeDuration <= 0) {
    return {
      normalizedCuts: [],
      droppedShortCuts: 0,
      mergedAdjacentCuts: 0,
      adjustedShortKeptGaps: 0,
    };
  }

  let droppedShortCuts = 0;
  let mergedAdjacentCuts = 0;
  let adjustedShortKeptGaps = 0;

  const validEnabled = cuts
    .filter((cut) => cut.enabled)
    .map((cut) => {
      const start = Math.max(0, Math.min(safeDuration, cut.start));
      const end = Math.max(0, Math.min(safeDuration, cut.end));
      return { ...cut, start, end };
    })
    .filter((cut) => {
      const dur = cut.end - cut.start;
      if (dur < MIN_CUT_DURATION_SEC) {
        droppedShortCuts += 1;
        return false;
      }
      return true;
    })
    .sort((a, b) => a.start - b.start || a.end - b.end);

  if (validEnabled.length === 0) {
    return {
      normalizedCuts: [],
      droppedShortCuts,
      mergedAdjacentCuts,
      adjustedShortKeptGaps,
    };
  }

  const merged: CutItem[] = [{ ...validEnabled[0] }];
  for (let i = 1; i < validEnabled.length; i += 1) {
    const prev = merged[merged.length - 1];
    const curr = validEnabled[i];
    const gap = curr.start - prev.end;
    if (gap < MERGE_CUT_GAP_SEC) {
      mergedAdjacentCuts += 1;
      if (gap > 0) {
        adjustedShortKeptGaps += 1;
      }
      prev.end = Math.max(prev.end, curr.end);
      if (curr.note && prev.note !== curr.note) {
        prev.note = prev.note ? `${prev.note}; ${curr.note}` : curr.note;
      }
    } else {
      merged.push({ ...curr });
    }
  }

  // Absorb leading kept sliver < 0.5s if present
  if (merged[0].start > 0 && merged[0].start < MIN_KEPT_SEGMENT_SEC) {
    merged[0].start = 0;
    adjustedShortKeptGaps += 1;
  }

  // Absorb trailing kept sliver < 0.5s if present
  const last = merged[merged.length - 1];
  const trailingKept = safeDuration - last.end;
  if (trailingKept > 0 && trailingKept < MIN_KEPT_SEGMENT_SEC) {
    last.end = safeDuration;
    adjustedShortKeptGaps += 1;
  }

  return {
    normalizedCuts: merged,
    droppedShortCuts,
    mergedAdjacentCuts,
    adjustedShortKeptGaps,
  };
}

export function computeTimelineMapping(
  videoDuration: number,
  cuts: CutItem[],
  fps: TargetFps | number
): TimelineMapping {
  const safeDuration = Math.max(0, Number.isFinite(videoDuration) ? videoDuration : 0);
  const { normalizedCuts, droppedShortCuts, mergedAdjacentCuts, adjustedShortKeptGaps } =
    normalizeAndGuardCuts(cuts, safeDuration);

  const rawKept: Array<{ originalStart: number; originalEnd: number }> = [];
  let cursor = 0;

  for (const cut of normalizedCuts) {
    if (cut.start > cursor) {
      const len = cut.start - cursor;
      if (len >= MIN_KEPT_SEGMENT_SEC || (safeDuration < MIN_KEPT_SEGMENT_SEC && len > 0)) {
        rawKept.push({ originalStart: cursor, originalEnd: cut.start });
      }
    }
    cursor = Math.max(cursor, cut.end);
  }

  if (cursor < safeDuration) {
    const len = safeDuration - cursor;
    if (len >= MIN_KEPT_SEGMENT_SEC || (safeDuration < MIN_KEPT_SEGMENT_SEC && len > 0)) {
      rawKept.push({ originalStart: cursor, originalEnd: safeDuration });
    }
  }

  const keptSegments: KeptSegment[] = [];
  let outputTime = 0;
  let runningFrame = 0;

  rawKept.forEach((seg, index) => {
    const duration = Math.max(0, seg.originalEnd - seg.originalStart);
    const durationFrames = Math.max(1, secondsToFrames(duration, fps));
    const startFrame = runningFrame;
    const endFrame = startFrame + durationFrames;

    keptSegments.push({
      index,
      originalStart: seg.originalStart,
      originalEnd: seg.originalEnd,
      outputStart: outputTime,
      outputEnd: outputTime + duration,
      duration,
      startFrame,
      endFrame,
      durationFrames,
    });

    outputTime += duration;
    runningFrame = endFrame;
  });

  const stats: TimelineGuardrailStats = {
    inputCutCount: cuts.filter((c) => c.enabled).length,
    appliedCutCount: normalizedCuts.length,
    droppedShortCuts,
    mergedAdjacentCuts,
    adjustedShortKeptGaps,
    sequenceCount: keptSegments.length,
    exceedsSequenceWarning: keptSegments.length > MAX_RECOMMENDED_SEQUENCES,
  };

  return {
    videoDuration: safeDuration,
    fps,
    keptSegments,
    normalizedCuts,
    totalOutputDuration: outputTime,
    totalOutputFrames: Math.max(1, runningFrame),
    stats,
  };
}

/**
 * Maps an original video timestamp (seconds) to output timeline seconds.
 * Returns null if the timestamp falls strictly inside a removed cut.
 */
export function remapOriginalTimeToOutputSeconds(
  originalTime: number,
  keptSegments: KeptSegment[]
): number | null {
  const epsilon = 1e-4;
  for (const seg of keptSegments) {
    if (originalTime >= seg.originalStart - epsilon && originalTime <= seg.originalEnd + epsilon) {
      const clamped = Math.max(seg.originalStart, Math.min(seg.originalEnd, originalTime));
      return seg.outputStart + (clamped - seg.originalStart);
    }
  }
  return null;
}

/**
 * Maps an original video timestamp to the output frame index.
 * If snapToNearest is true and the timestamp falls inside a cut, snaps to the nearest kept boundary.
 */
export function remapOriginalTimeToOutputFrame(
  originalTime: number,
  keptSegments: KeptSegment[],
  fps: number,
  snapToNearest = false
): number | null {
  const outSec = remapOriginalTimeToOutputSeconds(originalTime, keptSegments);
  if (outSec !== null) {
    return secondsToFrames(outSec, fps);
  }
  if (!snapToNearest || keptSegments.length === 0) {
    return null;
  }

  for (const seg of keptSegments) {
    if (originalTime < seg.originalStart) {
      return seg.startFrame;
    }
  }
  return keptSegments[keptSegments.length - 1].endFrame;
}

/**
 * Maps an original [start, start + duration] range onto the output frame timeline.
 * Clamps or trims any portion of the range that overlaps a removed cut.
 */
export function remapOriginalRangeToOutputFrames(
  originalStart: number,
  duration: number,
  keptSegments: KeptSegment[],
  fps: number
): { startFrame: number; durationFrames: number } | null {
  if (duration <= 0 || keptSegments.length === 0) {
    return null;
  }
  const originalEnd = originalStart + duration;
  let firstFrame: number | null = null;
  let lastFrame = 0;

  for (const seg of keptSegments) {
    const overlapStart = Math.max(originalStart, seg.originalStart);
    const overlapEnd = Math.min(originalEnd, seg.originalEnd);
    if (overlapEnd > overlapStart) {
      const segStartFrame = seg.startFrame + secondsToFrames(overlapStart - seg.originalStart, fps);
      const segEndFrame = seg.startFrame + secondsToFrames(overlapEnd - seg.originalStart, fps);
      if (firstFrame === null) {
        firstFrame = segStartFrame;
      }
      lastFrame = Math.max(lastFrame, segEndFrame);
    }
  }

  if (firstFrame === null || lastFrame <= firstFrame) {
    return null;
  }

  return {
    startFrame: firstFrame,
    durationFrames: Math.max(1, lastFrame - firstFrame),
  };
}

/**
 * Inverse mapping: converts an output timeline timestamp (seconds) back to original video seconds.
 */
export function remapOutputTimeToOriginalSeconds(
  outputTime: number,
  keptSegments: KeptSegment[]
): number {
  if (keptSegments.length === 0) {
    return Math.max(0, outputTime);
  }
  if (outputTime <= 0) {
    return keptSegments[0].originalStart;
  }
  for (const seg of keptSegments) {
    if (outputTime >= seg.outputStart && outputTime <= seg.outputEnd) {
      return seg.originalStart + (outputTime - seg.outputStart);
    }
  }
  return keptSegments[keptSegments.length - 1].originalEnd;
}

/**
 * Derives local silence cuts (> minSilenceSec) from word timestamps while preserving
 * up to keepPaddingSec of natural breathing room around speech.
 */
export function deriveSilenceCutsFromWords(
  words: TranscriptWord[],
  videoDuration: number,
  minSilenceSec = 0.65,
  keepPaddingSec = 0.15
): CutItem[] {
  if (words.length === 0) return [];
  const sorted = [...words].sort((a, b) => a.start - b.start);
  const cuts: CutItem[] = [];

  if (sorted[0].start > minSilenceSec + keepPaddingSec) {
    cuts.push({
      id: `local-silence-0`,
      enabled: true,
      start: 0,
      end: Number((sorted[0].start - keepPaddingSec).toFixed(2)),
      reason: 'silence',
      note: 'Leading silence',
    });
  }

  for (let i = 0; i < sorted.length - 1; i += 1) {
    const gap = sorted[i + 1].start - sorted[i].end;
    if (gap > minSilenceSec + keepPaddingSec * 2) {
      cuts.push({
        id: `local-silence-${cuts.length + 1}`,
        enabled: true,
        start: Number((sorted[i].end + keepPaddingSec).toFixed(2)),
        end: Number((sorted[i + 1].start - keepPaddingSec).toFixed(2)),
        reason: 'silence',
        note: `Pause (${gap.toFixed(1)}s)`,
      });
    }
  }

  const lastEnd = sorted[sorted.length - 1].end;
  if (videoDuration - lastEnd > minSilenceSec + keepPaddingSec) {
    cuts.push({
      id: `local-silence-${cuts.length + 1}`,
      enabled: true,
      start: Number((lastEnd + keepPaddingSec).toFixed(2)),
      end: Number(videoDuration.toFixed(2)),
      reason: 'silence',
      note: 'Trailing dead air',
    });
  }

  return cuts;
}
