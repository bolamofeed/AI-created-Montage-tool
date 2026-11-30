export type VideoType = 'vlog' | 'tutorial' | 'podcast' | 'short_form' | 'ad' | 'gaming';
export type AspectRatio = '16:9' | '9:16' | '1:1';
export type TargetFps = 24 | 30 | 60;
export type EditingStyle = 'fast_paced' | 'cinematic' | 'minimal' | 'hype';
export type SubtitleStyle = 'karaoke' | 'classic_bottom' | 'bold_center';
export type SubtitleLanguageOption = 'auto' | 'ar-EG' | 'ar-MSA' | 'en' | 'other';
export type ArabicFontOption = 'Cairo' | 'Tajawal' | 'NotoNaskhArabic' | 'system';
export type AnalysisModel = string;

export interface EnabledModules {
  autoCuts: boolean;
  subtitles: boolean;
  vfx: boolean;
  sfx: boolean;
  motionGraphics: boolean;
}

export type LevelEnvelopeSource =
  | 'ffmpeg-import'
  | 'ffmpeg-silencedetect'
  | 'browser-extract'
  | 'synthetic';

export interface LevelEnvelope {
  hopSec: number; // default 0.01
  startTime: number;
  levelsDb: Float32Array;
  source: LevelEnvelopeSource;
  duration?: number;
  detectedSilences?: Array<{ start: number; end: number }>;
}

export type SilenceMode = 'remove_all' | 'shorten_pauses';

export interface SilenceSettings {
  enabled: boolean;
  dbRange: { minDb: number; maxDb: number };
  hysteresisDb: number;
  minSilenceSec: number;
  padBeforeSpeechSec: number;
  padAfterSpeechSec: number;
  mode: SilenceMode;
  keepPauseSec: number;
  protectWords: boolean;
  protectPunchlinePauses: boolean;
  snapToQuietPoint: boolean;
  crossfadeFrames: number;
}

export interface ProjectSettings {
  projectName: string;
  videoFileName: string;
  videoType: VideoType;
  aspectRatio: AspectRatio;
  fps: TargetFps;
  editingStyle: EditingStyle;
  subtitleLanguageOption: SubtitleLanguageOption;
  language: string;
  isRtl: boolean;
  arabicFont: ArabicFontOption;
  subtitleStyle: SubtitleStyle;
  whisperLanguage: string;
  remotionVersion: string;
  model: AnalysisModel;
  modules: EnabledModules;
  customInstructions: string;
  silenceSettings?: SilenceSettings;
}

export interface EDLItemBase {
  id: string;
  enabled: boolean;
  sourceChunkIndex?: number;
  producedByModel?: string;
}

export interface TranscriptWord {
  word: string;
  start: number;
  end: number;
  confidence?: number;
}

export interface TranscriptSegment {
  id: string;
  start: number;
  end: number;
  text: string;
  speaker?: string;
  words: TranscriptWord[];
}

export interface SceneItem extends EDLItemBase {
  start: number;
  end: number;
  description: string;
  topic?: string;
  energy: number;
}

export type CutReason =
  | 'silence'
  | 'filler'
  | 'false_start'
  | 'repeated_take'
  | 'mistake'
  | 'dead_air'
  | 'off_topic';

export type CutSource = 'audio' | 'ai' | 'manual';

export interface CutItem extends EDLItemBase {
  start: number;
  end: number;
  reason: CutReason;
  source?: CutSource;
  avgDb?: number;
  maxDb?: number;
  locked?: boolean;
  needsReview?: boolean;
  note?: string;
}

export type HighlightType =
  | 'joke'
  | 'reveal'
  | 'key_point'
  | 'punchline'
  | 'emotional_peak'
  | 'call_to_action';

export interface HighlightItem extends EDLItemBase {
  time: number;
  type: HighlightType;
  importance: number;
  description?: string;
}

export interface SubtitleWord {
  word: string;
  start: number;
  end: number;
  emphasis?: boolean;
}

export interface SubtitleItem extends EDLItemBase {
  start: number;
  end: number;
  words: SubtitleWord[];
}

export type VFXEffect =
  | 'zoom_in'
  | 'punch_in'
  | 'zoom_out'
  | 'shake'
  | 'glitch'
  | 'flash'
  | 'blur_transition'
  | 'color_grade'
  | 'vignette'
  | 'rgb_split';

export type VFXColorGrade = 'warm' | 'cool' | 'bw' | 'teal_orange' | 'vintage' | 'high_contrast';

export interface VFXItem extends EDLItemBase {
  start: number;
  duration: number;
  effect: VFXEffect;
  intensity: number;
  params?: {
    scaleTo?: number;
    speed?: number;
    grade?: VFXColorGrade;
    focusX?: number;
    focusY?: number;
  };
  reason: string;
}

export type SFXSound =
  | 'whoosh'
  | 'pop'
  | 'ding'
  | 'riser'
  | 'impact'
  | 'swoosh_transition'
  | 'click'
  | 'typing'
  | 'camera_shutter'
  | 'laugh'
  | 'applause'
  | 'record_scratch'
  | 'bass_drop';

export interface SFXItem extends EDLItemBase {
  time: number;
  sound: SFXSound;
  volume: number;
  pairedWith?: string;
}

export type MotionGraphicKind =
  | 'title'
  | 'lower_third'
  | 'callout'
  | 'emoji_pop'
  | 'progress_bar'
  | 'keyword_highlight'
  | 'arrow'
  | 'counter'
  | 'chapter_card';

export type MotionGraphicPosition =
  | 'top_left'
  | 'top_center'
  | 'top_right'
  | 'center'
  | 'bottom_left'
  | 'bottom_right'
  | 'upper_third'
  | 'lower_third_zone';

export type MotionGraphicAnimation =
  | 'fade_up'
  | 'slide_left'
  | 'slide_right'
  | 'spring_pop'
  | 'typewriter'
  | 'scale_bounce'
  | 'wipe_reveal';

export interface MotionGraphicItem extends EDLItemBase {
  start: number;
  duration: number;
  kind: MotionGraphicKind;
  text: string;
  subtext?: string;
  emoji?: string;
  position: MotionGraphicPosition;
  animation: MotionGraphicAnimation;
  colorHint?: string;
}

export interface EditDecisionList {
  transcript: TranscriptSegment[];
  scenes: SceneItem[];
  cuts: CutItem[];
  highlights: HighlightItem[];
  subtitles: SubtitleItem[];
  vfx: VFXItem[];
  sfx: SFXItem[];
  motionGraphics: MotionGraphicItem[];
  chunkSummaries: string[];
}

export type EditableTrackName = 'cuts' | 'subtitles' | 'vfx' | 'sfx' | 'motionGraphics' | 'scenes' | 'highlights';

export interface EDLPatchOperation {
  op: 'add' | 'update' | 'remove';
  track: EditableTrackName;
  id?: string;
  item?: Record<string, unknown>;
}

export interface KeptSegment {
  index: number;
  originalStart: number;
  originalEnd: number;
  outputStart: number;
  outputEnd: number;
  duration: number;
  startFrame: number;
  endFrame: number;
  durationFrames: number;
}

export interface TimelineGuardrailStats {
  inputCutCount: number;
  appliedCutCount: number;
  droppedShortCuts: number;
  mergedAdjacentCuts: number;
  adjustedShortKeptGaps: number;
  sequenceCount: number;
  exceedsSequenceWarning: boolean;
}

export interface TimelineMapping {
  videoDuration: number;
  fps: number;
  keptSegments: KeptSegment[];
  normalizedCuts: CutItem[];
  totalOutputDuration: number;
  totalOutputFrames: number;
  stats: TimelineGuardrailStats;
}
