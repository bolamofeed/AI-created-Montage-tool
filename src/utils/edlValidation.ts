import type {
  CutItem,
  CutReason,
  EDLPatchOperation,
  EditableTrackName,
  EditDecisionList,
  EditingStyle,
  HighlightItem,
  HighlightType,
  MotionGraphicAnimation,
  MotionGraphicItem,
  MotionGraphicKind,
  MotionGraphicPosition,
  ProjectSettings,
  SFXItem,
  SFXSound,
  SceneItem,
  SubtitleItem,
  SubtitleWord,
  TranscriptSegment,
  TranscriptWord,
  VFXColorGrade,
  VFXEffect,
  VFXItem,
} from '../types/edl.ts';
import type { CompletedChunkRecord } from '../types/modelPool.ts';
import { groupWordsIntoSubtitles } from './subtitleGrouping.ts';
import { normalizeAndGuardCuts } from './time.ts';

export class EdlSchemaError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'EdlSchemaError';
  }
}

export const VALID_CUT_REASONS = new Set<CutReason>([
  'silence',
  'filler',
  'false_start',
  'repeated_take',
  'mistake',
  'dead_air',
  'off_topic',
]);

export const VALID_HIGHLIGHT_TYPES = new Set<HighlightType>([
  'joke',
  'reveal',
  'key_point',
  'punchline',
  'emotional_peak',
  'call_to_action',
]);

export const VALID_VFX_EFFECTS = new Set<VFXEffect>([
  'zoom_in',
  'punch_in',
  'zoom_out',
  'shake',
  'glitch',
  'flash',
  'blur_transition',
  'color_grade',
  'vignette',
  'rgb_split',
]);

export const VALID_COLOR_GRADES = new Set<VFXColorGrade>([
  'warm',
  'cool',
  'bw',
  'teal_orange',
  'vintage',
  'high_contrast',
]);

export const VALID_SFX_SOUNDS = new Set<SFXSound>([
  'whoosh',
  'pop',
  'ding',
  'riser',
  'impact',
  'swoosh_transition',
  'click',
  'typing',
  'camera_shutter',
  'laugh',
  'applause',
  'record_scratch',
  'bass_drop',
]);

export const VALID_MG_KINDS = new Set<MotionGraphicKind>([
  'title',
  'lower_third',
  'callout',
  'emoji_pop',
  'progress_bar',
  'keyword_highlight',
  'arrow',
  'counter',
  'chapter_card',
]);

export const VALID_MG_POSITIONS = new Set<MotionGraphicPosition>([
  'top_left',
  'top_center',
  'top_right',
  'center',
  'bottom_left',
  'bottom_right',
  'upper_third',
  'lower_third_zone',
]);

export const VALID_MG_ANIMATIONS = new Set<MotionGraphicAnimation>([
  'fade_up',
  'slide_left',
  'slide_right',
  'spring_pop',
  'typewriter',
  'scale_bounce',
  'wipe_reveal',
]);

const VALID_PATCH_TRACKS = new Set<EditableTrackName>([
  'cuts',
  'subtitles',
  'vfx',
  'sfx',
  'motionGraphics',
  'scenes',
  'highlights',
]);

function isFiniteNum(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v);
}

/**
 * Shared JSON extraction & syntax repair used across ALL providers (Gemini & OpenAI-compatible).
 * Throws EdlSchemaError if input cannot be repaired into valid JSON.
 */
export function repairAndParseJson(rawText: string): unknown {
  if (typeof rawText !== 'string' || rawText.trim().length === 0) {
    throw new EdlSchemaError('Model returned an empty response instead of JSON.');
  }

  let candidate = rawText.trim();

  // Strip markdown code fences
  const fenceMatch = candidate.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenceMatch && fenceMatch[1]) {
    candidate = fenceMatch[1].trim();
  }

  // Extract outermost JSON object or array if preamble/postscript text exists
  const firstObj = candidate.indexOf('{');
  const firstArr = candidate.indexOf('[');
  let startIdx = -1;
  let openChar = '{';
  let closeChar = '}';
  if (firstObj !== -1 && (firstArr === -1 || firstObj < firstArr)) {
    startIdx = firstObj;
    openChar = '{';
    closeChar = '}';
  } else if (firstArr !== -1) {
    startIdx = firstArr;
    openChar = '[';
    closeChar = ']';
  }

  if (startIdx === -1) {
    throw new EdlSchemaError('Response does not contain a JSON object or array.');
  }

  // Walk string-aware to locate matching closing bracket
  let depth = 0;
  let inString = false;
  let escaped = false;
  let endIdx = -1;
  for (let i = startIdx; i < candidate.length; i += 1) {
    const ch = candidate[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === openChar) {
      depth += 1;
    } else if (ch === closeChar) {
      depth -= 1;
      if (depth === 0) {
        endIdx = i;
        break;
      }
    }
  }

  const sliced = endIdx !== -1 ? candidate.slice(startIdx, endIdx + 1) : candidate.slice(startIdx);
  const repaired = sliced.replace(/,\s*([}\]])/g, '$1');

  try {
    return JSON.parse(repaired);
  } catch (err) {
    throw new EdlSchemaError(
      `Invalid JSON after repair pass: ${err instanceof Error ? err.message : 'parse failed'}`
    );
  }
}

export interface ValidateChunkOptions {
  chunkIndex: number;
  chunkStart: number;
  chunkEnd: number;
  videoDuration: number;
  isTranscriptOnly: boolean;
  producedByModel: string;
}

export interface ValidatedChunkResult {
  transcript: TranscriptSegment[];
  scenes: SceneItem[];
  cuts: CutItem[];
  highlights: HighlightItem[];
  subtitles: SubtitleItem[];
  vfx: VFXItem[];
  sfx: SFXItem[];
  motionGraphics: MotionGraphicItem[];
  summary: string;
  droppedOutOfRange: number;
  normalizedFromRelative: boolean;
}

function collectSampleTimestamps(raw: Record<string, unknown>): number[] {
  const times: number[] = [];
  const pushFromArr = (arr: unknown, keys: string[]) => {
    if (!Array.isArray(arr)) return;
    for (const entry of arr) {
      if (!entry || typeof entry !== 'object') continue;
      const obj = entry as Record<string, unknown>;
      for (const k of keys) {
        if (isFiniteNum(obj[k])) {
          times.push(obj[k]);
        }
      }
    }
  };
  pushFromArr(raw.scenes, ['start', 'end']);
  pushFromArr(raw.cuts, ['start', 'end']);
  pushFromArr(raw.highlights, ['time']);
  pushFromArr(raw.subtitles, ['start', 'end']);
  pushFromArr(raw.vfx, ['start']);
  pushFromArr(raw.sfx, ['time']);
  pushFromArr(raw.motionGraphics, ['start']);
  pushFromArr(raw.transcript, ['start', 'end']);
  return times;
}

function inChunkRange(t: number, chunkStart: number, chunkEnd: number, videoDuration: number): boolean {
  const minAllowed = Math.max(0, chunkStart - 1.5);
  const maxAllowed = Math.min(videoDuration + 0.5, chunkEnd + 1.5);
  return t >= minAllowed && t <= maxAllowed;
}

function clampToDuration(t: number, videoDuration: number): number {
  return Number(Math.max(0, Math.min(videoDuration, t)).toFixed(3));
}

/**
 * Strict schema validation + timestamp normalization + range sanity check + client ID assignment (`c{chunk}-{track}-{n}`).
 * Rejects responses that fail the EDL schema (never silently accepts garbage).
 */
export function validateAndNormalizeChunkEdl(
  rawData: unknown,
  opts: ValidateChunkOptions
): ValidatedChunkResult {
  if (!rawData || typeof rawData !== 'object' || Array.isArray(rawData)) {
    throw new EdlSchemaError('EDL chunk response must be a JSON object.');
  }

  const obj = rawData as Record<string, unknown>;
  const expectedArrayKeys = [
    'scenes',
    'cuts',
    'highlights',
    'subtitles',
    'vfx',
    'sfx',
    'motionGraphics',
    'transcript',
  ] as const;

  let foundArrayKeys = 0;
  for (const key of expectedArrayKeys) {
    if (key in obj && obj[key] !== undefined) {
      if (!Array.isArray(obj[key])) {
        throw new EdlSchemaError(`Schema violation: "${key}" must be an array.`);
      }
      foundArrayKeys += 1;
    }
  }

  if (foundArrayKeys < 2) {
    throw new EdlSchemaError(
      'Schema violation: response does not contain the required EDL track arrays.'
    );
  }

  const chunkDuration = Math.max(1, opts.chunkEnd - opts.chunkStart);

  // Detect relative vs absolute timestamps for video analysis chunks
  let offsetSeconds = 0;
  let normalizedFromRelative = false;
  if (!opts.isTranscriptOnly && opts.chunkStart > 10) {
    const sampleTimes = collectSampleTimestamps(obj);
    if (sampleTimes.length >= 2) {
      const belowChunkStart = sampleTimes.filter(
        (t) => t < opts.chunkStart - 2 && t <= chunkDuration + 2.5
      ).length;
      if (belowChunkStart / sampleTimes.length >= 0.6) {
        offsetSeconds = opts.chunkStart;
        normalizedFromRelative = true;
      }
    }
  }

  const shift = (t: number) => clampToDuration(t + offsetSeconds, opts.videoDuration);
  let droppedOutOfRange = 0;

  const transcript: TranscriptSegment[] = [];
  if (Array.isArray(obj.transcript)) {
    obj.transcript.forEach((rawItem, idx) => {
      if (!rawItem || typeof rawItem !== 'object') {
        throw new EdlSchemaError(`Schema violation: transcript[${idx}] must be an object.`);
      }
      const item = rawItem as Record<string, unknown>;
      if (!isFiniteNum(item.start) || !isFiniteNum(item.end) || typeof item.text !== 'string') {
        throw new EdlSchemaError(`Schema violation: transcript[${idx}] requires start, end, text.`);
      }
      const start = shift(item.start);
      const end = shift(item.end);
      if (end <= start || !inChunkRange(start, opts.chunkStart, opts.chunkEnd, opts.videoDuration)) {
        droppedOutOfRange += 1;
        return;
      }
      const words: TranscriptWord[] = [];
      if (Array.isArray(item.words)) {
        for (const rw of item.words) {
          if (!rw || typeof rw !== 'object') continue;
          const w = rw as Record<string, unknown>;
          if (typeof w.word === 'string' && isFiniteNum(w.start) && isFiniteNum(w.end)) {
            const ws = shift(w.start);
            const we = Math.max(ws + 0.02, shift(w.end));
            words.push({
              word: w.word,
              start: ws,
              end: clampToDuration(we, opts.videoDuration),
              confidence: isFiniteNum(w.confidence) ? w.confidence : undefined,
            });
          }
        }
      }
      transcript.push({
        id: `c${opts.chunkIndex}-transcript-${transcript.length}`,
        start,
        end: clampToDuration(end, opts.videoDuration),
        text: item.text.trim(),
        speaker: typeof item.speaker === 'string' ? item.speaker : undefined,
        words,
      });
    });
  }

  const scenes: SceneItem[] = [];
  if (Array.isArray(obj.scenes)) {
    obj.scenes.forEach((rawItem, idx) => {
      if (!rawItem || typeof rawItem !== 'object') {
        throw new EdlSchemaError(`Schema violation: scenes[${idx}] must be an object.`);
      }
      const item = rawItem as Record<string, unknown>;
      if (!isFiniteNum(item.start) || !isFiniteNum(item.end) || typeof item.description !== 'string') {
        throw new EdlSchemaError(`Schema violation: scenes[${idx}] requires start, end, description.`);
      }
      const start = shift(item.start);
      const end = shift(item.end);
      if (end <= start || !inChunkRange(start, opts.chunkStart, opts.chunkEnd, opts.videoDuration)) {
        droppedOutOfRange += 1;
        return;
      }
      const energy = isFiniteNum(item.energy) ? Math.min(10, Math.max(1, Math.round(item.energy))) : 5;
      scenes.push({
        id: `c${opts.chunkIndex}-scenes-${scenes.length}`,
        enabled: true,
        sourceChunkIndex: opts.chunkIndex,
        producedByModel: opts.producedByModel,
        start,
        end,
        description: item.description.trim(),
        topic: typeof item.topic === 'string' ? item.topic.trim() : undefined,
        energy,
      });
    });
  }

  const cuts: CutItem[] = [];
  if (Array.isArray(obj.cuts)) {
    obj.cuts.forEach((rawItem, idx) => {
      if (!rawItem || typeof rawItem !== 'object') {
        throw new EdlSchemaError(`Schema violation: cuts[${idx}] must be an object.`);
      }
      const item = rawItem as Record<string, unknown>;
      if (!isFiniteNum(item.start) || !isFiniteNum(item.end) || typeof item.reason !== 'string') {
        throw new EdlSchemaError(`Schema violation: cuts[${idx}] requires start, end, reason.`);
      }
      const reason = item.reason as CutReason;
      if (!VALID_CUT_REASONS.has(reason)) {
        throw new EdlSchemaError(`Schema violation: cuts[${idx}] has invalid reason "${item.reason}".`);
      }
      const start = shift(item.start);
      const end = shift(item.end);
      if (end <= start || !inChunkRange(start, opts.chunkStart, opts.chunkEnd, opts.videoDuration)) {
        droppedOutOfRange += 1;
        return;
      }
      cuts.push({
        id: `c${opts.chunkIndex}-cuts-${cuts.length}`,
        enabled: true,
        sourceChunkIndex: opts.chunkIndex,
        producedByModel: opts.producedByModel,
        start,
        end,
        reason,
        source: 'ai',
        note: typeof item.note === 'string' ? item.note : undefined,
      });
    });
  }

  const highlights: HighlightItem[] = [];
  if (Array.isArray(obj.highlights)) {
    obj.highlights.forEach((rawItem, idx) => {
      if (!rawItem || typeof rawItem !== 'object') {
        throw new EdlSchemaError(`Schema violation: highlights[${idx}] must be an object.`);
      }
      const item = rawItem as Record<string, unknown>;
      if (!isFiniteNum(item.time) || typeof item.type !== 'string') {
        throw new EdlSchemaError(`Schema violation: highlights[${idx}] requires time, type.`);
      }
      const type = item.type as HighlightType;
      if (!VALID_HIGHLIGHT_TYPES.has(type)) {
        throw new EdlSchemaError(`Schema violation: highlights[${idx}] has invalid type "${item.type}".`);
      }
      const time = shift(item.time);
      if (!inChunkRange(time, opts.chunkStart, opts.chunkEnd, opts.videoDuration)) {
        droppedOutOfRange += 1;
        return;
      }
      highlights.push({
        id: `c${opts.chunkIndex}-highlights-${highlights.length}`,
        enabled: true,
        sourceChunkIndex: opts.chunkIndex,
        producedByModel: opts.producedByModel,
        time,
        type,
        importance: isFiniteNum(item.importance)
          ? Math.min(10, Math.max(1, Math.round(item.importance)))
          : 7,
        description: typeof item.description === 'string' ? item.description : undefined,
      });
    });
  }

  const subtitles: SubtitleItem[] = [];
  if (Array.isArray(obj.subtitles)) {
    obj.subtitles.forEach((rawItem, idx) => {
      if (!rawItem || typeof rawItem !== 'object') {
        throw new EdlSchemaError(`Schema violation: subtitles[${idx}] must be an object.`);
      }
      const item = rawItem as Record<string, unknown>;
      if (!isFiniteNum(item.start) || !isFiniteNum(item.end) || !Array.isArray(item.words)) {
        throw new EdlSchemaError(`Schema violation: subtitles[${idx}] requires start, end, words.`);
      }
      const start = shift(item.start);
      const end = shift(item.end);
      if (end <= start || !inChunkRange(start, opts.chunkStart, opts.chunkEnd, opts.videoDuration)) {
        droppedOutOfRange += 1;
        return;
      }
      const words: SubtitleWord[] = [];
      for (const rw of item.words) {
        if (!rw || typeof rw !== 'object') continue;
        const w = rw as Record<string, unknown>;
        if (typeof w.word === 'string' && isFiniteNum(w.start) && isFiniteNum(w.end)) {
          const ws = shift(w.start);
          words.push({
            word: w.word,
            start: ws,
            end: clampToDuration(Math.max(ws + 0.02, shift(w.end)), opts.videoDuration),
            emphasis: Boolean(w.emphasis),
          });
        }
      }
      if (words.length === 0) return;
      subtitles.push({
        id: `c${opts.chunkIndex}-subtitles-${subtitles.length}`,
        enabled: true,
        sourceChunkIndex: opts.chunkIndex,
        producedByModel: opts.producedByModel,
        start,
        end,
        words,
      });
    });
  }

  const vfx: VFXItem[] = [];
  if (Array.isArray(obj.vfx)) {
    obj.vfx.forEach((rawItem, idx) => {
      if (!rawItem || typeof rawItem !== 'object') {
        throw new EdlSchemaError(`Schema violation: vfx[${idx}] must be an object.`);
      }
      const item = rawItem as Record<string, unknown>;
      if (!isFiniteNum(item.start) || !isFiniteNum(item.duration) || typeof item.effect !== 'string') {
        throw new EdlSchemaError(`Schema violation: vfx[${idx}] requires start, duration, effect.`);
      }
      const effect = item.effect as VFXEffect;
      if (!VALID_VFX_EFFECTS.has(effect)) {
        throw new EdlSchemaError(`Schema violation: vfx[${idx}] has unsupported effect "${item.effect}".`);
      }
      const start = shift(item.start);
      if (item.duration <= 0 || !inChunkRange(start, opts.chunkStart, opts.chunkEnd, opts.videoDuration)) {
        droppedOutOfRange += 1;
        return;
      }
      const rawParams =
        item.params && typeof item.params === 'object' ? (item.params as Record<string, unknown>) : undefined;
      vfx.push({
        id: `c${opts.chunkIndex}-vfx-${vfx.length}`,
        enabled: true,
        sourceChunkIndex: opts.chunkIndex,
        producedByModel: opts.producedByModel,
        start,
        duration: Number(Math.min(item.duration, Math.max(0.2, opts.videoDuration - start)).toFixed(3)),
        effect,
        intensity: isFiniteNum(item.intensity) ? Math.min(1, Math.max(0, item.intensity)) : 0.6,
        params: rawParams
          ? {
              scaleTo: isFiniteNum(rawParams.scaleTo) ? rawParams.scaleTo : undefined,
              speed: isFiniteNum(rawParams.speed) ? rawParams.speed : undefined,
              grade:
                typeof rawParams.grade === 'string' && VALID_COLOR_GRADES.has(rawParams.grade as VFXColorGrade)
                  ? (rawParams.grade as VFXColorGrade)
                  : undefined,
              focusX: isFiniteNum(rawParams.focusX) ? rawParams.focusX : undefined,
              focusY: isFiniteNum(rawParams.focusY) ? rawParams.focusY : undefined,
            }
          : undefined,
        reason: typeof item.reason === 'string' ? item.reason : 'AI placement',
      });
    });
  }

  const sfx: SFXItem[] = [];
  if (Array.isArray(obj.sfx)) {
    obj.sfx.forEach((rawItem, idx) => {
      if (!rawItem || typeof rawItem !== 'object') {
        throw new EdlSchemaError(`Schema violation: sfx[${idx}] must be an object.`);
      }
      const item = rawItem as Record<string, unknown>;
      if (!isFiniteNum(item.time) || typeof item.sound !== 'string') {
        throw new EdlSchemaError(`Schema violation: sfx[${idx}] requires time, sound.`);
      }
      const sound = item.sound as SFXSound;
      if (!VALID_SFX_SOUNDS.has(sound)) {
        throw new EdlSchemaError(`Schema violation: sfx[${idx}] has unsupported sound "${item.sound}".`);
      }
      const time = shift(item.time);
      if (!inChunkRange(time, opts.chunkStart, opts.chunkEnd, opts.videoDuration)) {
        droppedOutOfRange += 1;
        return;
      }
      sfx.push({
        id: `c${opts.chunkIndex}-sfx-${sfx.length}`,
        enabled: true,
        sourceChunkIndex: opts.chunkIndex,
        producedByModel: opts.producedByModel,
        time,
        sound,
        volume: isFiniteNum(item.volume) ? Math.min(1, Math.max(0.05, item.volume)) : 0.35,
        pairedWith: typeof item.pairedWith === 'string' ? item.pairedWith : undefined,
      });
    });
  }

  const motionGraphics: MotionGraphicItem[] = [];
  if (Array.isArray(obj.motionGraphics)) {
    obj.motionGraphics.forEach((rawItem, idx) => {
      if (!rawItem || typeof rawItem !== 'object') {
        throw new EdlSchemaError(`Schema violation: motionGraphics[${idx}] must be an object.`);
      }
      const item = rawItem as Record<string, unknown>;
      if (
        !isFiniteNum(item.start) ||
        !isFiniteNum(item.duration) ||
        typeof item.kind !== 'string' ||
        typeof item.text !== 'string'
      ) {
        throw new EdlSchemaError(
          `Schema violation: motionGraphics[${idx}] requires start, duration, kind, text.`
        );
      }
      const kind = item.kind as MotionGraphicKind;
      if (!VALID_MG_KINDS.has(kind)) {
        throw new EdlSchemaError(`Schema violation: motionGraphics[${idx}] invalid kind "${item.kind}".`);
      }
      const position = (typeof item.position === 'string' && VALID_MG_POSITIONS.has(item.position as MotionGraphicPosition)
        ? item.position
        : 'top_right') as MotionGraphicPosition;
      const animation = (typeof item.animation === 'string' && VALID_MG_ANIMATIONS.has(item.animation as MotionGraphicAnimation)
        ? item.animation
        : 'fade_up') as MotionGraphicAnimation;

      const start = shift(item.start);
      if (item.duration <= 0 || !inChunkRange(start, opts.chunkStart, opts.chunkEnd, opts.videoDuration)) {
        droppedOutOfRange += 1;
        return;
      }
      motionGraphics.push({
        id: `c${opts.chunkIndex}-motionGraphics-${motionGraphics.length}`,
        enabled: true,
        sourceChunkIndex: opts.chunkIndex,
        producedByModel: opts.producedByModel,
        start,
        duration: Number(Math.min(item.duration, Math.max(0.5, opts.videoDuration - start)).toFixed(3)),
        kind,
        text: item.text.trim(),
        subtext: typeof item.subtext === 'string' ? item.subtext.trim() : undefined,
        emoji: typeof item.emoji === 'string' ? item.emoji : undefined,
        position,
        animation,
        colorHint: typeof item.colorHint === 'string' ? item.colorHint : undefined,
      });
    });
  }

  const summary =
    typeof obj.chunkSummary === 'string'
      ? obj.chunkSummary.trim()
      : typeof obj.summary === 'string'
        ? obj.summary.trim()
        : '';

  return {
    transcript,
    scenes,
    cuts,
    highlights,
    subtitles,
    vfx,
    sfx,
    motionGraphics,
    summary,
    droppedOutOfRange,
    normalizedFromRelative,
  };
}

/**
 * Shared validation for patch responses across Gemini and OpenAI-compatible providers.
 */
export function validatePatchOperationsResponse(rawText: string): EDLPatchOperation[] {
  const parsed = repairAndParseJson(rawText);
  const arr = Array.isArray(parsed)
    ? parsed
    : parsed && typeof parsed === 'object' && Array.isArray((parsed as { patches?: unknown }).patches)
      ? (parsed as { patches: unknown[] }).patches
      : null;

  if (!arr) {
    throw new EdlSchemaError('Patch response must be a JSON array of patch operations.');
  }

  const validated: EDLPatchOperation[] = [];
  arr.forEach((entry, idx) => {
    if (!entry || typeof entry !== 'object') {
      throw new EdlSchemaError(`Patch #${idx + 1} must be an object.`);
    }
    const p = entry as Record<string, unknown>;
    if (p.op !== 'add' && p.op !== 'update' && p.op !== 'remove') {
      throw new EdlSchemaError(`Patch #${idx + 1} has invalid op "${String(p.op)}".`);
    }
    if (typeof p.track !== 'string' || !VALID_PATCH_TRACKS.has(p.track as EditableTrackName)) {
      throw new EdlSchemaError(`Patch #${idx + 1} has invalid track "${String(p.track)}".`);
    }
    if ((p.op === 'update' || p.op === 'remove') && (typeof p.id !== 'string' || !p.id.trim())) {
      throw new EdlSchemaError(`Patch #${idx + 1} (${p.op}) requires a string id.`);
    }
    if ((p.op === 'add' || p.op === 'update') && (!p.item || typeof p.item !== 'object' || Array.isArray(p.item))) {
      throw new EdlSchemaError(`Patch #${idx + 1} (${p.op}) requires an item object.`);
    }
    validated.push({
      op: p.op,
      track: p.track as EditableTrackName,
      id: typeof p.id === 'string' ? p.id : undefined,
      item: p.item && typeof p.item === 'object' ? (p.item as Record<string, unknown>) : undefined,
    });
  });

  return validated;
}

/**
 * Drops silence/dead_air cuts that overlap spoken word ranges and re-snaps them to the nearest silence gap >= 0.3s.
 */
export function snapSilenceCutsToWordGaps(
  cuts: CutItem[],
  words: TranscriptWord[],
  videoDuration: number
): CutItem[] {
  if (words.length === 0) return cuts;
  const sortedWords = [...words].sort((a, b) => a.start - b.start);

  // Build available silence gaps >= 0.3s
  const gaps: Array<{ start: number; end: number }> = [];
  if (sortedWords[0].start >= 0.3) {
    gaps.push({ start: 0, end: Number(sortedWords[0].start.toFixed(3)) });
  }
  for (let i = 0; i < sortedWords.length - 1; i += 1) {
    const gStart = sortedWords[i].end;
    const gEnd = sortedWords[i + 1].start;
    if (gEnd - gStart >= 0.3) {
      gaps.push({ start: Number(gStart.toFixed(3)), end: Number(gEnd.toFixed(3)) });
    }
  }
  const tailStart = sortedWords[sortedWords.length - 1].end;
  if (videoDuration - tailStart >= 0.3) {
    gaps.push({ start: Number(tailStart.toFixed(3)), end: Number(videoDuration.toFixed(3)) });
  }

  const out: CutItem[] = [];
  for (const cut of cuts) {
    if (cut.reason !== 'silence' && cut.reason !== 'dead_air') {
      out.push(cut);
      continue;
    }

    const overlapsWord = sortedWords.some(
      (w) => Math.min(cut.end, w.end) - Math.max(cut.start, w.start) > 0.05
    );

    if (!overlapsWord) {
      out.push(cut);
      continue;
    }

    // Find nearest silence gap edge within 2.5s of cut bounds
    const cutCenter = (cut.start + cut.end) / 2;
    const origDur = Math.max(0.35, cut.end - cut.start);
    let bestGap: { start: number; end: number } | null = null;
    let bestDist = Infinity;
    for (const gap of gaps) {
      const dist =
        cutCenter < gap.start
          ? gap.start - cutCenter
          : cutCenter > gap.end
            ? cutCenter - gap.end
            : 0;
      if (dist <= 2.5 && dist < bestDist) {
        bestDist = dist;
        bestGap = gap;
      }
    }

    if (bestGap) {
      const snappedStart = bestGap.start;
      const snappedEnd = Number(Math.min(bestGap.end, snappedStart + origDur).toFixed(3));
      if (snappedEnd - snappedStart >= 0.3) {
        out.push({
          ...cut,
          start: snappedStart,
          end: snappedEnd,
        });
      }
    }
    // Otherwise drop the silence cut because it overlapped speech with no nearby gap
  }

  return out;
}

/**
 * Drops same-type overlapping VFX keeping the higher-intensity one.
 */
export function dedupeOverlappingSameTypeVfx(vfx: VFXItem[]): VFXItem[] {
  const sorted = [...vfx].sort((a, b) => a.start - b.start || b.intensity - a.intensity);
  const out: VFXItem[] = [];

  for (const item of sorted) {
    const itemEnd = item.start + item.duration;
    const conflictIdx = out.findIndex(
      (prev) =>
        prev.effect === item.effect &&
        Math.min(prev.start + prev.duration, itemEnd) > Math.max(prev.start, item.start)
    );
    if (conflictIdx === -1) {
      out.push(item);
    } else if (item.intensity > out[conflictIdx].intensity) {
      out[conflictIdx] = item;
    }
  }
  return out;
}

const STYLE_MIN_VFX_GAP_SEC: Record<EditingStyle, number> = {
  hype: 3,
  fast_paced: 6,
  cinematic: 20,
  minimal: 45,
};

/**
 * Enforces editing style VFX density limits, keeping higher-intensity VFX when two fall closer than the style minimum interval.
 */
export function enforceVfxStyleDensity(vfx: VFXItem[], style: EditingStyle): VFXItem[] {
  const minGap = STYLE_MIN_VFX_GAP_SEC[style] ?? 6;
  const sorted = [...vfx].sort((a, b) => a.start - b.start);
  const kept: VFXItem[] = [];

  for (const item of sorted) {
    const last = kept[kept.length - 1];
    if (!last || item.start - last.start >= minGap) {
      kept.push(item);
    } else if (item.intensity > last.intensity) {
      kept[kept.length - 1] = item;
    }
  }
  return kept;
}

function dedupeScore(item: unknown): number {
  if (!item || typeof item !== 'object') return 0;
  const obj = item as Record<string, unknown>;
  if (typeof obj.confidence === 'number') return obj.confidence;
  if (typeof obj.importance === 'number') return obj.importance;
  if (typeof obj.intensity === 'number') return obj.intensity;
  if (typeof obj.energy === 'number') return obj.energy;
  return 0;
}

/**
 * Full Stage 2 merge & post-processing pipeline:
 * - Sorts all tracks chronologically
 * - Dedupes items in the 5s overlap (keeping higher confidence/score or earlier item)
 * - Clamps to [0, videoDuration]
 * - Drops silence cuts overlapping spoken words & re-snaps to nearest silence gap
 * - Merges adjacent cuts < 0.5s & applies Stage 1 guardrails (min kept 0.5s, min cut 0.3s)
 * - Drops same-type overlapping VFX keeping higher intensity & enforces style density limits
 * - Groups Gemini word timestamps with Stage 1 local subtitle grouper (including Arabic particle rule)
 */
export function mergeAndPostProcessEdl(
  chunks: CompletedChunkRecord[],
  options: {
    videoDuration: number;
    settings: Pick<ProjectSettings, 'editingStyle' | 'subtitleStyle' | 'videoType' | 'modules'>;
    existingTranscript?: TranscriptSegment[];
  }
): EditDecisionList {
  const ordered = [...chunks].sort((a, b) => a.provenance.chunkIndex - b.provenance.chunkIndex);
  const dur = Math.max(0.1, options.videoDuration);

  const dedupeRanges = <T extends { start: number; end: number }>(items: T[], tol = 0.8): T[] => {
    const sorted = [...items]
      .map((i) => ({
        ...i,
        start: clampToDuration(i.start, dur),
        end: clampToDuration(i.end, dur),
      }))
      .filter((i) => i.end > i.start)
      .sort((a, b) => a.start - b.start);

    const out: T[] = [];
    for (const item of sorted) {
      const dupIdx = out.findIndex(
        (prev) => Math.abs(prev.start - item.start) <= tol && Math.abs(prev.end - item.end) <= tol
      );
      if (dupIdx === -1) {
        out.push(item);
      } else if (dedupeScore(item) > dedupeScore(out[dupIdx])) {
        out[dupIdx] = item;
      }
    }
    return out;
  };

  const dedupePointEvents = <T extends { time: number }>(items: T[], tol = 0.6): T[] => {
    const sorted = [...items]
      .map((i) => ({ ...i, time: clampToDuration(i.time, dur) }))
      .sort((a, b) => a.time - b.time);
    const out: T[] = [];
    for (const item of sorted) {
      const dupIdx = out.findIndex((prev) => Math.abs(prev.time - item.time) <= tol);
      if (dupIdx === -1) {
        out.push(item);
      } else if (dedupeScore(item) > dedupeScore(out[dupIdx])) {
        out[dupIdx] = item;
      }
    }
    return out;
  };

  const dedupeDurationEvents = <T extends { start: number; duration: number }>(
    items: T[],
    tol = 0.6
  ): T[] => {
    const sorted = [...items]
      .map((i) => {
        const start = clampToDuration(i.start, dur);
        const duration = Number(Math.min(i.duration, Math.max(0.1, dur - start)).toFixed(3));
        return { ...i, start, duration };
      })
      .filter((i) => i.duration > 0)
      .sort((a, b) => a.start - b.start);

    const out: T[] = [];
    for (const item of sorted) {
      const dupIdx = out.findIndex((prev) => Math.abs(prev.start - item.start) <= tol);
      if (dupIdx === -1) {
        out.push(item);
      } else if (dedupeScore(item) > dedupeScore(out[dupIdx])) {
        out[dupIdx] = item;
      }
    }
    return out;
  };

  const mergedTranscript = dedupeRanges(ordered.flatMap((c) => c.transcript), 0.75);
  const finalTranscript =
    mergedTranscript.length > 0
      ? mergedTranscript
      : options.existingTranscript
        ? [...options.existingTranscript]
        : [];

  const allWords = finalTranscript.flatMap((s) => s.words);
  const rawCuts = dedupeRanges(ordered.flatMap((c) => c.cuts), 0.6);
  const snappedCuts = snapSilenceCutsToWordGaps(rawCuts, allWords, dur);
  const guardedCuts = normalizeAndGuardCuts(snappedCuts, dur).normalizedCuts;

  const highlights = dedupePointEvents(ordered.flatMap((c) => c.highlights), 1.0);

  const rawVfx = dedupeDurationEvents(ordered.flatMap((c) => c.vfx), 0.8);
  const nonOverlappingVfx = dedupeOverlappingSameTypeVfx(rawVfx);
  const finalVfx = enforceVfxStyleDensity(nonOverlappingVfx, options.settings.editingStyle);

  // Stage 2: Group Gemini word timestamps with Stage 1 local subtitle grouper
  const localGroupedSubtitles =
    options.settings.modules.subtitles && allWords.length > 0
      ? groupWordsIntoSubtitles(finalTranscript, {
          subtitleStyle: options.settings.subtitleStyle,
          videoType: options.settings.videoType,
          editingStyle: options.settings.editingStyle,
          highlights,
        })
      : dedupeRanges(ordered.flatMap((c) => c.subtitles), 0.5);

  return {
    transcript: finalTranscript,
    scenes: dedupeRanges(ordered.flatMap((c) => c.scenes), 1.5),
    cuts: guardedCuts,
    highlights,
    subtitles: localGroupedSubtitles,
    vfx: finalVfx,
    sfx: dedupePointEvents(ordered.flatMap((c) => c.sfx), 0.5),
    motionGraphics: dedupeDurationEvents(ordered.flatMap((c) => c.motionGraphics), 0.8),
    chunkSummaries: ordered.map((c) => c.summary).filter(Boolean),
  };
}

/**
 * Legacy simple chunk merger kept for direct unit tests.
 */
export function mergeChunksIntoEdl(
  chunks: CompletedChunkRecord[],
  existingTranscript?: TranscriptSegment[]
): EditDecisionList {
  const maxEnd = Math.max(1, ...chunks.map((c) => c.provenance.end));
  return mergeAndPostProcessEdl(chunks, {
    videoDuration: maxEnd,
    settings: {
      editingStyle: 'fast_paced',
      subtitleStyle: 'karaoke',
      videoType: 'vlog',
      modules: {
        autoCuts: true,
        subtitles: true,
        vfx: true,
        sfx: true,
        motionGraphics: true,
      },
    },
    existingTranscript,
  });
}
