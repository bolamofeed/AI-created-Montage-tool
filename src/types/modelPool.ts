import type {
  CutItem,
  EditDecisionList,
  HighlightItem,
  MotionGraphicItem,
  ProjectSettings,
  SFXItem,
  SceneItem,
  SubtitleItem,
  TranscriptSegment,
  VFXItem,
} from './edl.ts';

export type ModelPoolProviderKind = 'gemini' | 'openai_compatible';
export type TaskChainName = 'videoAnalysis' | 'textAnalysis' | 'chatRefine';
export type QuotaStatus = 'ready' | 'cooling' | 'exhausted' | 'disabled';
export type ModelTier = 'flash' | 'lite' | 'pro' | 'custom' | 'other';
export type AnalysisInputMode = 'video' | 'transcript_only';
export type UploadPhaseState = 'idle' | 'uploading' | 'processing' | 'active' | 'error';

export type SimulatedFaultKind =
  | 'per_minute_429'
  | 'per_day_429'
  | 'service_503'
  | 'not_found_404'
  | 'max_tokens';

export interface SimulatedFault {
  id: string;
  kind: SimulatedFaultKind;
  retryDelaySec?: number;
  targetModel?: string;
}

export interface DeveloperTestConfig {
  mockGemini: boolean;
  simulatedFaultQueue: SimulatedFault[];
}

export interface DiscoveredGeminiModel {
  id: string;
  resourceName: string;
  displayName: string;
  description: string;
  supportedActions: string[];
  inputTokenLimit: number;
  outputTokenLimit: number;
  tier: ModelTier;
  supportsVideo: boolean;
  estimatedTpm: number;
  estimatedRpd: number;
}

export interface OpenAICompatibleProvider {
  id: string;
  name: string;
  baseUrl: string;
  modelName: string;
  envVarName: string;
  knownTpm: number;
  knownRpd: number;
}

export interface PoolChainEntry {
  id: string;
  provider: string; // 'gemini' or OpenAICompatibleProvider.id
  providerKind: ModelPoolProviderKind;
  model: string; // Gemini model id or OpenAI-compatible modelName
  label: string;
  tier: ModelTier;
  knownTpm: number;
  knownRpd: number;
}

export interface ModelPoolConfig {
  chains: Record<TaskChainName, PoolChainEntry[]>;
  customProviders: OpenAICompatibleProvider[];
  updatedAt: number;
}

export interface QuotaRecord {
  key: string; // `${provider}::${model}`
  provider: string;
  providerKind: ModelPoolProviderKind;
  model: string;
  status: QuotaStatus;
  untilMs?: number;
  lastError?: string;
  errorModel?: string;
  quotaId?: string;
  requestsToday: number;
  tokensToday: number;
  dayKeyPT: string;
  updatedAt: number;
}

export interface PoolEventLogItem {
  id: string;
  timestamp: number;
  level: 'info' | 'warn' | 'error' | 'success';
  taskChain?: TaskChainName;
  fromModel?: string;
  toModel?: string;
  errorModel?: string;
  message: string;
}

export interface ChunkProvenance {
  chunkIndex: number;
  start: number;
  end: number;
  provider: string;
  providerKind: ModelPoolProviderKind;
  model: string;
  tier: ModelTier;
  isFallback: boolean;
  chainPosition: number;
  tokenCount: number;
  producedAt: number;
}

export interface CompletedChunkRecord {
  provenance: ChunkProvenance;
  transcript: TranscriptSegment[];
  scenes: SceneItem[];
  cuts: CutItem[];
  highlights: HighlightItem[];
  subtitles: SubtitleItem[];
  vfx: VFXItem[];
  sfx: SFXItem[];
  motionGraphics: MotionGraphicItem[];
  summary: string;
}

export type ProjectLifecycleStatus =
  | 'active'
  | 'paused_exhausted'
  | 'stopped_auth_error'
  | 'exported'
  | 'closed';

export interface StoredProjectRecord {
  id: string;
  status: ProjectLifecycleStatus;
  analysisMode: AnalysisInputMode;
  settings: ProjectSettings;
  videoDuration: number;
  videoFileName: string | null;
  geminiFileName?: string;
  geminiFileUri?: string;
  geminiFileMimeType?: string;
  geminiUploadedAt?: number;
  fileHandle?: unknown;
  completedChunks: CompletedChunkRecord[];
  edl: EditDecisionList;
  updatedAt: number;
}
