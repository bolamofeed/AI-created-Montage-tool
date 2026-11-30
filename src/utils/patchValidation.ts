import type {
  CutItem,
  EDLPatchOperation,
  EditableTrackName,
  EditDecisionList,
  HighlightItem,
  MotionGraphicItem,
  SFXItem,
  SceneItem,
  SubtitleItem,
  VFXItem,
} from '../types/edl';

const VALID_TRACKS = new Set<EditableTrackName>([
  'cuts',
  'subtitles',
  'vfx',
  'sfx',
  'motionGraphics',
  'scenes',
  'highlights',
]);

export interface PatchValidationResult {
  nextEdl: EditDecisionList;
  appliedCount: number;
  errors: string[];
}

function isFiniteNumber(val: unknown): val is number {
  return typeof val === 'number' && Number.isFinite(val);
}

function validateItemBounds(
  track: EditableTrackName,
  item: Record<string, unknown>,
  videoDuration: number
): string | null {
  if (track === 'sfx' || track === 'highlights') {
    if (!isFiniteNumber(item.time) || item.time < 0 || item.time > videoDuration) {
      return `Invalid "time" (${String(item.time)}) for track "${track}"`;
    }
    if (track === 'sfx' && (!isFiniteNumber(item.volume) || item.volume < 0 || item.volume > 1)) {
      return `Invalid SFX volume (${String(item.volume)})`;
    }
    return null;
  }

  if (!isFiniteNumber(item.start) || item.start < 0 || item.start > videoDuration) {
    return `Invalid "start" (${String(item.start)}) for track "${track}"`;
  }

  if (track === 'vfx' || track === 'motionGraphics') {
    if (!isFiniteNumber(item.duration) || item.duration <= 0) {
      return `Invalid "duration" (${String(item.duration)}) for track "${track}"`;
    }
    return null;
  }

  if (!isFiniteNumber(item.end) || item.end <= item.start || item.end > videoDuration + 0.05) {
    return `Invalid "end" (${String(item.end)}) for track "${track}"`;
  }

  return null;
}

export function applyValidatedPatches(
  edl: EditDecisionList,
  patches: unknown,
  videoDuration: number
): PatchValidationResult {
  if (!Array.isArray(patches)) {
    return {
      nextEdl: edl,
      appliedCount: 0,
      errors: ['Patch payload must be a JSON array of patch operations.'],
    };
  }

  const nextEdl: EditDecisionList = {
    transcript: [...edl.transcript],
    scenes: [...edl.scenes],
    cuts: [...edl.cuts],
    highlights: [...edl.highlights],
    subtitles: [...edl.subtitles],
    vfx: [...edl.vfx],
    sfx: [...edl.sfx],
    motionGraphics: [...edl.motionGraphics],
    chunkSummaries: [...edl.chunkSummaries],
  };

  let appliedCount = 0;
  const errors: string[] = [];

  patches.forEach((rawPatch, index) => {
    if (!rawPatch || typeof rawPatch !== 'object') {
      errors.push(`Patch #${index + 1}: must be an object.`);
      return;
    }

    const patch = rawPatch as EDLPatchOperation;
    if (!VALID_TRACKS.has(patch.track)) {
      errors.push(`Patch #${index + 1}: unknown track "${String(patch.track)}".`);
      return;
    }

    const list = nextEdl[patch.track] as Array<
      CutItem | SubtitleItem | VFXItem | SFXItem | MotionGraphicItem | SceneItem | HighlightItem
    >;

    if (patch.op === 'remove') {
      if (!patch.id || typeof patch.id !== 'string') {
        errors.push(`Patch #${index + 1}: remove operation requires a string "id".`);
        return;
      }
      const before = list.length;
      const filtered = list.filter((entry) => entry.id !== patch.id);
      if (filtered.length === before) {
        errors.push(`Patch #${index + 1}: id "${patch.id}" not found in "${patch.track}".`);
        return;
      }
      (nextEdl[patch.track] as typeof list) = filtered;
      appliedCount += 1;
      return;
    }

    if (patch.op === 'update') {
      if (!patch.id || typeof patch.id !== 'string') {
        errors.push(`Patch #${index + 1}: update operation requires a string "id".`);
        return;
      }
      if (!patch.item || typeof patch.item !== 'object') {
        errors.push(`Patch #${index + 1}: update operation requires an "item" object.`);
        return;
      }
      const idx = list.findIndex((entry) => entry.id === patch.id);
      if (idx === -1) {
        errors.push(`Patch #${index + 1}: id "${patch.id}" not found in "${patch.track}".`);
        return;
      }
      const merged = { ...list[idx], ...patch.item, id: list[idx].id };
      const err = validateItemBounds(patch.track, merged as Record<string, unknown>, videoDuration);
      if (err) {
        errors.push(`Patch #${index + 1}: ${err}`);
        return;
      }
      list[idx] = merged;
      appliedCount += 1;
      return;
    }

    if (patch.op === 'add') {
      if (!patch.item || typeof patch.item !== 'object') {
        errors.push(`Patch #${index + 1}: add operation requires an "item" object.`);
        return;
      }
      const newId =
        typeof patch.id === 'string' && patch.id.trim().length > 0
          ? patch.id.trim()
          : typeof patch.item.id === 'string' && patch.item.id.trim().length > 0
            ? patch.item.id.trim()
            : `patch-${patch.track}-${Date.now()}-${index}`;

      if (list.some((entry) => entry.id === newId)) {
        errors.push(`Patch #${index + 1}: duplicate id "${newId}" in "${patch.track}".`);
        return;
      }

      const candidate = {
        ...patch.item,
        id: newId,
        enabled: typeof patch.item.enabled === 'boolean' ? patch.item.enabled : true,
      };
      const err = validateItemBounds(patch.track, candidate, videoDuration);
      if (err) {
        errors.push(`Patch #${index + 1}: ${err}`);
        return;
      }
      list.push(candidate as (typeof list)[number]);
      appliedCount += 1;
      return;
    }

    errors.push(`Patch #${index + 1}: unsupported op "${String(patch.op)}".`);
  });

  return { nextEdl, appliedCount, errors };
}
