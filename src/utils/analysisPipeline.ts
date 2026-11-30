import {
  ARABIC_LANGUAGE_GUIDANCE,
  DEFAULT_PATCH_REFINE_PROMPT,
  DEFAULT_TRANSCRIPT_ONLY_PROMPT,
  DEFAULT_VIDEO_CHUNK_PROMPT,
} from '../prompts/edlPrompts.ts';
import type {
  EDLPatchOperation,
  EditDecisionList,
  ProjectSettings,
  TranscriptSegment,
} from '../types/edl.ts';
import type {
  AnalysisInputMode,
  CompletedChunkRecord,
  DeveloperTestConfig,
  DiscoveredGeminiModel,
  ModelPoolConfig,
  OpenAICompatibleProvider,
  PoolChainEntry,
  PoolEventLogItem,
  QuotaRecord,
  SimulatedFault,
  StoredProjectRecord,
  TaskChainName,
  UploadPhaseState,
} from '../types/modelPool.ts';
import { validateAndNormalizeChunkEdl } from './edlValidation.ts';
import {
  applyQuotaErrorToMap,
  formatPacificResetTime,
  parseApiErrorDetails,
  pickNextReadyEntry,
  quotaKey,
  recordUsageInQuotaMap,
  refreshQuotaMap,
} from './quotaTracker.ts';

export interface ChunkWindow {
  chunkIndex: number;
  start: number;
  end: number;
}

export function buildAnalysisChunks(
  videoDuration: number,
  mode: AnalysisInputMode = 'video'
): ChunkWindow[] {
  const safeDuration = Math.max(1, videoDuration);
  const windowSize = mode === 'transcript_only' ? 1800 : 600;
  const overlap = 5;
  const step = windowSize - overlap;

  const windows: ChunkWindow[] = [];
  let start = 0;
  let idx = 0;
  while (start < safeDuration) {
    const end = Math.min(safeDuration, start + windowSize);
    windows.push({ chunkIndex: idx, start, end });
    if (end >= safeDuration) break;
    start += step;
    idx += 1;
  }
  return windows;
}

export function splitChunkWindowInHalf(
  win: ChunkWindow,
  nextChunkIndex: number
): [ChunkWindow, ChunkWindow] | null {
  const dur = win.end - win.start;
  if (dur <= 30) return null;
  const mid = Number(((win.start + win.end) / 2).toFixed(2));
  return [
    { chunkIndex: win.chunkIndex, start: win.start, end: Math.min(win.end, mid + 2.5) },
    { chunkIndex: nextChunkIndex, start: Math.max(win.start, mid - 2.5), end: win.end },
  ];
}

export function formatTranscriptWindowLines(
  transcript: TranscriptSegment[],
  startSec: number,
  endSec: number
): string {
  const matching = transcript.filter((seg) => seg.end >= startSec && seg.start <= endSec);
  if (matching.length === 0) {
    return '(No speech transcript lines in this time window.)';
  }
  return matching.map((seg) => `[${seg.start.toFixed(1)}] ${seg.text}`).join('\n');
}

export function buildChunkPrompt(
  template: string,
  settings: ProjectSettings,
  chunkStart: number,
  chunkEnd: number,
  prevSummary: string,
  transcriptLines?: string
): string {
  const enabledModules = Object.entries(settings.modules)
    .filter(([, v]) => v)
    .map(([k]) => k)
    .join(', ');

  const isArabic =
    settings.isRtl ||
    settings.language.startsWith('ar') ||
    settings.subtitleLanguageOption === 'auto';

  const silenceEngineOn = settings.silenceSettings?.enabled !== false;
  const cutReasonsLine = silenceEngineOn
    ? 'List ONLY semantic speech segments to REMOVE, with reason strictly one of: false_start, repeated_take, mistake, off_topic, filler. Do NOT return silence or dead_air cuts — the local Silence Engine detects silences directly from audio levels.'
    : 'List segments to REMOVE, with a reason: silence (> 0.6s), filler, false_start, repeated_take, mistake, dead_air, off_topic.';

  return template
    .replace(/\{\{VIDEO_TYPE\}\}/g, settings.videoType)
    .replace(/\{\{STYLE\}\}/g, settings.editingStyle)
    .replace(/\{\{ASPECT\}\}/g, settings.aspectRatio)
    .replace(/\{\{FPS\}\}/g, String(settings.fps))
    .replace(/\{\{SUB_LANG\}\}/g, settings.language || settings.subtitleLanguageOption)
    .replace(/\{\{SUB_STYLE\}\}/g, settings.subtitleStyle)
    .replace(/\{\{ENABLED_MODULES\}\}/g, enabledModules || 'none')
    .replace(/\{\{CHUNK_START\}\}/g, chunkStart.toFixed(1))
    .replace(/\{\{CHUNK_END\}\}/g, chunkEnd.toFixed(1))
    .replace(/\{\{PREV_SUMMARY\}\}/g, prevSummary || 'None (first chunk)')
    .replace(/\{\{USER_INSTRUCTIONS\}\}/g, settings.customInstructions || 'None')
    .replace(/\{\{CUT_REASONS_LINE\}\}/g, cutReasonsLine)
    .replace(/\{\{ARABIC_GUIDANCE\}\}/g, isArabic ? `\n${ARABIC_LANGUAGE_GUIDANCE}\n` : '')
    .replace(/\{\{TRANSCRIPT_LINES\}\}/g, transcriptLines || '');
}

const UPLOAD_CHUNK_BYTES = 8 * 1024 * 1024; // 8 MiB

// Per-(provider, model) mutex guaranteeing at most one in-flight request per model
const modelInFlightLocks = new Map<string, Promise<void>>();

async function withModelLock<T>(
  provider: string,
  model: string,
  fn: () => Promise<T>
): Promise<T> {
  const key = quotaKey(provider, model);
  const previous = modelInFlightLocks.get(key) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((res) => {
    release = res;
  });
  modelInFlightLocks.set(key, previous.then(() => current));
  await previous;
  try {
    return await fn();
  } finally {
    release();
    if (modelInFlightLocks.get(key) === current) {
      modelInFlightLocks.delete(key);
    }
  }
}

export interface UploadedGeminiFileInfo {
  geminiFileName: string;
  geminiFileUri: string;
  geminiFileMimeType: string;
  geminiUploadedAt: number;
}

export interface UploadProgressInfo {
  uploadState: UploadPhaseState;
  pct: number;
  uploadedBytes: number;
  totalBytes: number;
  message: string;
}

export async function uploadVideoToGeminiFilesApi(
  file: File,
  onProgress: (info: UploadProgressInfo) => void,
  signal?: AbortSignal,
  mockGemini = false
): Promise<UploadedGeminiFileInfo> {
  const mimeType = file.type || 'video/mp4';

  if (mockGemini) {
    onProgress({
      uploadState: 'uploading',
      pct: 40,
      uploadedBytes: Math.round(file.size * 0.4),
      totalBytes: file.size,
      message: `[Mock] Streaming "${file.name}" chunks...`,
    });
    await sleepWithAbort(250, signal);
    onProgress({
      uploadState: 'processing',
      pct: 85,
      uploadedBytes: file.size,
      totalBytes: file.size,
      message: '[Mock] PROCESSING → polling ACTIVE...',
    });
    await sleepWithAbort(250, signal);
    onProgress({
      uploadState: 'active',
      pct: 100,
      uploadedBytes: file.size,
      totalBytes: file.size,
      message: '[Mock] Gemini file ACTIVE (files/mock-video-session).',
    });
    return {
      geminiFileName: 'files/mock-video-session',
      geminiFileUri: 'https://generativelanguage.googleapis.com/v1beta/files/mock-video-session',
      geminiFileMimeType: mimeType,
      geminiUploadedAt: Date.now(),
    };
  }

  onProgress({
    uploadState: 'uploading',
    pct: 2,
    uploadedBytes: 0,
    totalBytes: file.size,
    message: `Initializing resumable upload for "${file.name}"...`,
  });

  const initResp = await fetch('/api/upload/init', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      fileName: file.name,
      mimeType,
      sizeBytes: file.size,
    }),
    signal,
  });

  if (!initResp.ok) {
    const errText = await initResp.text();
    throw new Error(`Upload init failed (${initResp.status}): ${errText}`);
  }

  const { uploadSessionId } = (await initResp.json()) as { uploadSessionId: string };
  let offset = 0;
  let finalizedFile: { name?: string; uri?: string; mimeType?: string } | null = null;

  while (offset < file.size) {
    if (signal?.aborted) throw new Error('Upload cancelled.');
    const end = Math.min(file.size, offset + UPLOAD_CHUNK_BYTES);
    const slice = file.slice(offset, end);
    const isFinal = end >= file.size;
    const command = isFinal ? 'upload, finalize' : 'upload';

    const chunkResp = await fetch('/api/upload/chunk', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/octet-stream',
        'x-upload-session-id': uploadSessionId,
        'x-upload-offset': String(offset),
        'x-upload-command': command,
      },
      body: slice,
      signal,
    });

    if (!chunkResp.ok) {
      const errText = await chunkResp.text();
      throw new Error(`Upload chunk failed at byte ${offset}: ${errText}`);
    }

    const chunkData = (await chunkResp.json()) as {
      file?: { name?: string; uri?: string; mimeType?: string };
    };
    if (isFinal) {
      finalizedFile = chunkData.file ?? null;
    }

    offset = end;
    const pct = Math.min(85, Math.round((offset / file.size) * 85));
    onProgress({
      uploadState: 'uploading',
      pct,
      uploadedBytes: offset,
      totalBytes: file.size,
      message: `UPLOADING: ${(offset / (1024 * 1024)).toFixed(1)} / ${(file.size / (1024 * 1024)).toFixed(1)} MiB`,
    });
  }

  const fileName = finalizedFile?.name;
  if (!fileName) {
    throw new Error('Gemini upload finalized without returning file name.');
  }

  onProgress({
    uploadState: 'processing',
    pct: 88,
    uploadedBytes: file.size,
    totalBytes: file.size,
    message: `PROCESSING: Waiting for ${fileName} to become ACTIVE...`,
  });

  for (let attempt = 0; attempt < 90; attempt += 1) {
    if (signal?.aborted) throw new Error('Upload polling cancelled.');
    const statusResp = await fetch(`/api/files/status?name=${encodeURIComponent(fileName)}`, {
      signal,
    });
    if (statusResp.ok) {
      const statusData = (await statusResp.json()) as {
        state?: string;
        name?: string;
        uri?: string;
        mimeType?: string;
      };
      if (statusData.state === 'ACTIVE' && statusData.uri) {
        onProgress({
          uploadState: 'active',
          pct: 100,
          uploadedBytes: file.size,
          totalBytes: file.size,
          message: `ACTIVE: ${fileName} ready and shared across all Gemini models.`,
        });
        return {
          geminiFileName: statusData.name || fileName,
          geminiFileUri: statusData.uri,
          geminiFileMimeType: statusData.mimeType || mimeType,
          geminiUploadedAt: Date.now(),
        };
      }
      if (statusData.state === 'FAILED') {
        throw new Error('Gemini file processing failed.');
      }
    }
    await sleepWithAbort(2000, signal);
  }

  throw new Error('Timed out waiting for Gemini file to become ACTIVE.');
}

export async function checkGeminiFileActive(fileName: string): Promise<boolean> {
  if (!/^files\/[a-z0-9-]+$/.test(fileName)) return false;
  if (fileName === 'files/mock-video-session') return true;
  try {
    const resp = await fetch(`/api/files/status?name=${encodeURIComponent(fileName)}`);
    if (!resp.ok) return false;
    const data = (await resp.json()) as { state?: string };
    return data.state === 'ACTIVE';
  } catch {
    return false;
  }
}

export async function deleteGeminiFile(fileName: string): Promise<boolean> {
  if (!/^files\/[a-z0-9-]+$/.test(fileName)) return false;
  if (fileName === 'files/mock-video-session') return true;
  try {
    const resp = await fetch('/api/files', {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: fileName }),
    });
    return resp.ok;
  } catch {
    return false;
  }
}

/**
 * Launch orphan sweep: deletes ONLY Gemini files belonging to closed/exported projects
 * or uploads older than 24h. Never deletes files of active/paused resumable projects.
 */
export async function sweepOrphanGeminiFiles(
  projects: StoredProjectRecord[],
  onUpdateProject: (proj: StoredProjectRecord) => Promise<void>
): Promise<number> {
  const now = Date.now();
  const maxAgeMs = 24 * 3600_000;
  let cleaned = 0;

  for (const proj of projects) {
    if (!proj.geminiFileName) continue;
    const isFinished = proj.status === 'closed' || proj.status === 'exported';
    const isStale = Boolean(proj.geminiUploadedAt && now - proj.geminiUploadedAt > maxAgeMs);

    if (isFinished || isStale) {
      const ok = await deleteGeminiFile(proj.geminiFileName);
      if (ok) {
        cleaned += 1;
        await onUpdateProject({
          ...proj,
          geminiFileName: undefined,
          geminiFileUri: undefined,
          geminiFileMimeType: undefined,
          geminiUploadedAt: undefined,
          updatedAt: now,
        });
      }
    }
  }
  return cleaned;
}

export const MOCK_DISCOVERED_MODELS: DiscoveredGeminiModel[] = [
  {
    id: 'gemini-2.5-flash',
    resourceName: 'models/gemini-2.5-flash',
    displayName: 'Gemini 2.5 Flash (Mock)',
    description: 'Mock Flash-class model for offline/quota-free testing',
    supportedActions: ['generateContent'],
    inputTokenLimit: 1_048_576,
    outputTokenLimit: 8192,
    tier: 'flash',
    supportsVideo: true,
    estimatedTpm: 250_000,
    estimatedRpd: 250,
  },
  {
    id: 'gemini-2.5-flash-lite',
    resourceName: 'models/gemini-2.5-flash-lite',
    displayName: 'Gemini 2.5 Flash-Lite (Mock)',
    description: 'Mock Flash-Lite fallback model',
    supportedActions: ['generateContent'],
    inputTokenLimit: 1_048_576,
    outputTokenLimit: 8192,
    tier: 'lite',
    supportsVideo: true,
    estimatedTpm: 250_000,
    estimatedRpd: 1000,
  },
  {
    id: 'gemini-2.5-pro',
    resourceName: 'models/gemini-2.5-pro',
    displayName: 'Gemini 2.5 Pro (Mock)',
    description: 'Mock Pro model (excluded from defaults)',
    supportedActions: ['generateContent'],
    inputTokenLimit: 1_048_576,
    outputTokenLimit: 8192,
    tier: 'pro',
    supportsVideo: true,
    estimatedTpm: 125_000,
    estimatedRpd: 50,
  },
];

function buildMockRawChunkJson(
  chunkStart: number,
  chunkEnd: number,
  settings: ProjectSettings
): Record<string, unknown> {
  const s = Number((chunkStart + 0.8).toFixed(2));
  const mid = Number(Math.min(chunkEnd - 1.5, chunkStart + Math.min(8, (chunkEnd - chunkStart) * 0.45)).toFixed(2));
  const e = Number(Math.min(chunkEnd - 0.5, mid + 3.2).toFixed(2));
  const cutEnd = Number(Math.min(chunkEnd - 0.2, s + 1.0).toFixed(2));

  const words = settings.isRtl
    ? [
        { word: 'أهلاً', start: s + 1.2, end: s + 1.6 },
        { word: 'بيكم', start: s + 1.65, end: s + 2.0 },
        { word: 'في', start: s + 2.05, end: s + 2.2 },
        { word: 'تجربة', start: s + 2.25, end: s + 2.7 },
        { word: 'الـWorkflow', start: s + 2.75, end: s + 3.3 },
        { word: 'الجديد!', start: s + 3.35, end: s + 3.8 },
      ]
    : [
        { word: 'Welcome', start: s + 1.2, end: s + 1.6 },
        { word: 'to', start: s + 1.65, end: s + 1.8 },
        { word: 'this', start: s + 1.85, end: s + 2.1 },
        { word: 'AutoCut', start: s + 2.15, end: s + 2.7 },
        { word: 'workflow', start: s + 2.75, end: s + 3.3 },
        { word: 'demo!', start: s + 3.35, end: s + 3.8 },
      ];

  return {
    transcript: [
      {
        start: words[0].start,
        end: words[words.length - 1].end,
        text: words.map((w) => w.word).join(' '),
        speaker: 'Host',
        words,
      },
    ],
    scenes: [
      {
        start: Number(chunkStart.toFixed(2)),
        end: Number(chunkEnd.toFixed(2)),
        description: settings.isRtl
          ? 'مقدمة سريعة عن تعديل الفيديو'
          : 'Main segment overview and pacing highlight',
        topic: settings.isRtl ? 'مقدمة' : 'Main Segment',
        energy: 8,
      },
    ],
    cuts:
      cutEnd > s + 0.35
        ? [{ start: s, end: cutEnd, reason: 'silence', note: 'Mock leading pause' }]
        : [],
    highlights: [
      {
        time: mid,
        type: 'key_point',
        importance: 9,
        description: settings.isRtl ? 'نقطة رئيسية' : 'Key visual moment',
      },
    ],
    vfx: [
      {
        start: mid,
        duration: 1.5,
        effect: 'punch_in',
        intensity: 0.75,
        reason: 'Mock emphasis punch-in',
      },
    ],
    sfx: [
      {
        time: mid,
        sound: 'whoosh',
        volume: 0.35,
        pairedWith: 'punch_in',
      },
    ],
    motionGraphics: [
      {
        start: mid,
        duration: Math.max(1.5, Number((e - mid).toFixed(2))),
        kind: 'callout',
        text: settings.isRtl ? 'تعديل تلقائي بـRemotion' : 'AutoCut Highlight',
        position: settings.isRtl ? 'top_left' : 'top_right',
        animation: 'spring_pop',
        colorHint: '#F59E0B',
      },
    ],
    chunkSummary: `Mock summary for window ${chunkStart.toFixed(0)}s-${chunkEnd.toFixed(0)}s.`,
  };
}

function buildSimulatedUpstreamFailure(fault: SimulatedFault, model: string): {
  status: number;
  body: unknown;
  isMaxTokens?: boolean;
} {
  if (fault.kind === 'max_tokens') {
    return { status: 200, body: { status: 'MAX_TOKENS', finishReason: 'MAX_TOKENS' }, isMaxTokens: true };
  }
  if (fault.kind === 'per_minute_429') {
    const delay = fault.retryDelaySec ?? 5;
    return {
      status: 429,
      body: {
        error: {
          code: 429,
          message: `Simulated per-minute rate limit for ${model}. Please retry in ${delay}s.`,
          details: [
            {
              '@type': 'type.googleapis.com/google.rpc.QuotaFailure',
              violations: [
                {
                  quotaId: 'GenerateRequestsPerMinutePerProjectPerModel-FreeTier',
                  quotaDimensions: { model },
                },
              ],
            },
            {
              '@type': 'type.googleapis.com/google.rpc.RetryInfo',
              retryDelay: `${delay}s`,
            },
          ],
        },
      },
    };
  }
  if (fault.kind === 'per_day_429') {
    return {
      status: 429,
      body: {
        error: {
          code: 429,
          message: `Simulated daily RPD quota exhausted for ${model}.`,
          details: [
            {
              '@type': 'type.googleapis.com/google.rpc.QuotaFailure',
              violations: [
                {
                  quotaId: 'GenerateRequestsPerDayPerProjectPerModel-FreeTier',
                  quotaDimensions: { model },
                },
              ],
            },
          ],
        },
      },
    };
  }
  if (fault.kind === 'service_503') {
    return {
      status: 503,
      body: { error: { code: 503, message: `Simulated 503 Service Unavailable on ${model}` } },
    };
  }
  return {
    status: 404,
    body: { error: { code: 404, message: `Simulated 404 Model ${model} not found` } },
  };
}

export interface PipelineCallbacks {
  getQuotaMap: () => Record<string, QuotaRecord>;
  setQuotaMap: (next: Record<string, QuotaRecord>) => void;
  appendEvent: (item: Omit<PoolEventLogItem, 'id' | 'timestamp'>) => void;
  onChunkCompleted: (chunk: CompletedChunkRecord, allChunks: CompletedChunkRecord[]) => void;
  consumeSimulatedFault?: (model: string) => SimulatedFault | null;
  onStatusUpdate: (status: {
    phase:
      | 'idle'
      | 'uploading'
      | 'counting'
      | 'analyzing'
      | 'waiting_cooldown'
      | 'paused_exhausted'
      | 'stopped_auth_error'
      | 'done'
      | 'error';
    message: string;
    uploadPct?: number;
    cooldownSeconds?: number;
    cooldownModel?: string;
    resetTimeLabel?: string;
    currentChunk?: number;
    totalChunks?: number;
    activeModel?: string;
  }) => void;
}

function findCustomProvider(
  pool: ModelPoolConfig,
  providerId: string
): OpenAICompatibleProvider | undefined {
  return pool.customProviders.find((p) => p.id === providerId);
}

async function countTokensForAttempt(
  entry: PoolChainEntry,
  promptText: string,
  mode: AnalysisInputMode,
  chunkStart: number,
  chunkEnd: number,
  fileUri?: string,
  mimeType?: string,
  mockGemini = false
): Promise<number> {
  if (mockGemini) {
    const videoTokens = mode === 'video' ? Math.round((chunkEnd - chunkStart) * 95) : 0;
    return videoTokens + Math.ceil(promptText.length / 4);
  }
  try {
    const resp = await fetch('/api/tokens/count', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        providerKind: entry.providerKind,
        model: entry.model,
        fileUri: mode === 'video' ? fileUri : undefined,
        mimeType: mode === 'video' ? mimeType : undefined,
        chunkStart,
        chunkEnd,
        promptText,
      }),
    });
    if (!resp.ok) return Math.ceil(promptText.length / 3.4);
    const data = (await resp.json()) as { totalTokens?: number };
    return data.totalTokens ?? 0;
  } catch {
    return Math.ceil(promptText.length / 3.4);
  }
}

function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error('Aborted'));
      return;
    }
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener(
      'abort',
      () => {
        clearTimeout(timer);
        reject(new Error('Aborted'));
      },
      { once: true }
    );
  });
}

export interface RunAnalysisParams {
  mode: AnalysisInputMode;
  settings: ProjectSettings;
  videoDuration: number;
  promptTemplate: string;
  pool: ModelPoolConfig;
  existingChunks: CompletedChunkRecord[];
  baseTranscript: TranscriptSegment[];
  geminiFileUri?: string;
  geminiFileMimeType?: string;
  targetChunkIndexes?: number[];
  devTest?: DeveloperTestConfig;
  signal?: AbortSignal;
  callbacks: PipelineCallbacks;
}

export async function runChunkedAnalysisPipeline(
  params: RunAnalysisParams
): Promise<{
  outcome: 'completed' | 'paused_exhausted' | 'stopped_auth_error' | 'aborted' | 'error';
  chunks: CompletedChunkRecord[];
  errorMessage?: string;
}> {
  const {
    mode,
    settings,
    videoDuration,
    promptTemplate,
    pool,
    baseTranscript,
    geminiFileUri,
    geminiFileMimeType,
    targetChunkIndexes,
    devTest,
    signal,
    callbacks,
  } = params;

  const taskChain: TaskChainName = mode === 'video' ? 'videoAnalysis' : 'textAnalysis';
  const rawChain = pool.chains[taskChain] ?? [];
  const chain =
    mode === 'video'
      ? rawChain.filter((e) => e.providerKind === 'gemini')
      : rawChain;

  if (chain.length === 0) {
    return {
      outcome: 'error',
      chunks: params.existingChunks,
      errorMessage: `No models configured in the "${taskChain}" chain. Add at least one model in Model Pool.`,
    };
  }

  let completedChunks = [...params.existingChunks];
  const baseWindows = buildAnalysisChunks(videoDuration, mode);
  const queue: ChunkWindow[] =
    targetChunkIndexes && targetChunkIndexes.length > 0
      ? baseWindows.filter((w) => targetChunkIndexes.includes(w.chunkIndex))
      : baseWindows.filter(
          (w) => !completedChunks.some((c) => c.provenance.chunkIndex === w.chunkIndex)
        );

  let nextDynamicChunkIndex =
    Math.max(
      baseWindows.length,
      ...completedChunks.map((c) => c.provenance.chunkIndex + 1),
      0
    ) + 1;

  for (let qi = 0; qi < queue.length; qi += 1) {
    if (signal?.aborted) {
      return { outcome: 'aborted', chunks: completedChunks };
    }

    const win = queue[qi];
    const prevSummary =
      completedChunks
        .slice(-2)
        .map((c) => c.summary)
        .filter(Boolean)
        .join(' ') || '';

    const transcriptLines =
      mode === 'transcript_only'
        ? formatTranscriptWindowLines(baseTranscript, win.start, win.end)
        : undefined;

    const template =
      promptTemplate ||
      (mode === 'video' ? DEFAULT_VIDEO_CHUNK_PROMPT : DEFAULT_TRANSCRIPT_ONLY_PROMPT);

    const promptText = buildChunkPrompt(
      template,
      settings,
      win.start,
      win.end,
      prevSummary,
      transcriptLines
    );

    const excludedForThisChunk = new Set<string>();
    let chunkDone = false;
    let lastAttemptedModel: string | null = null;
    let lastFailReason: string | null = null;

    while (!chunkDone) {
      if (signal?.aborted) {
        return { outcome: 'aborted', chunks: completedChunks };
      }

      const currentQuota = refreshQuotaMap(callbacks.getQuotaMap(), Date.now());
      callbacks.setQuotaMap(currentQuota);

      const selection = pickNextReadyEntry(chain, currentQuota, Date.now(), excludedForThisChunk);

      if (selection.kind === 'empty' || selection.kind === 'all_exhausted') {
        const resetMs =
          selection.kind === 'all_exhausted' ? selection.earliestResetMs : undefined;
        const resetLabel = resetMs ? formatPacificResetTime(resetMs) : 'Next midnight PT';
        callbacks.appendEvent({
          level: 'error',
          taskChain,
          message: `All models in ${taskChain} exhausted. Pipeline paused at chunk ${win.chunkIndex + 1}; saved chunks preserved. Resets at ${resetLabel}.`,
        });
        callbacks.onStatusUpdate({
          phase: 'paused_exhausted',
          message: `Daily quota exhausted across all models. Saved ${completedChunks.length} chunk(s). Resets at ${resetLabel}.`,
          resetTimeLabel: resetLabel,
          currentChunk: qi + 1,
          totalChunks: queue.length,
        });
        return { outcome: 'paused_exhausted', chunks: completedChunks };
      }

      if (selection.kind === 'all_cooling') {
        let remainingSec = Math.max(1, Math.ceil((selection.earliestUntilMs - Date.now()) / 1000));
        callbacks.appendEvent({
          level: 'warn',
          taskChain,
          message: `All models cooling. Waiting ${remainingSec}s for ${selection.entry.model} cooldown...`,
        });

        while (remainingSec > 0) {
          if (signal?.aborted) {
            return { outcome: 'aborted', chunks: completedChunks };
          }
          callbacks.onStatusUpdate({
            phase: 'waiting_cooldown',
            message: `Waiting for ${selection.entry.model} cooldown (${remainingSec}s)...`,
            cooldownSeconds: remainingSec,
            cooldownModel: selection.entry.model,
            currentChunk: qi + 1,
            totalChunks: queue.length,
          });
          await sleepWithAbort(1000, signal);
          remainingSec = Math.max(0, Math.ceil((selection.earliestUntilMs - Date.now()) / 1000));
        }
        continue;
      }

      const { entry, index: chainIdx } = selection;

      if (lastAttemptedModel && lastAttemptedModel !== entry.model && lastFailReason) {
        callbacks.appendEvent({
          level: 'warn',
          taskChain,
          fromModel: lastAttemptedModel,
          toModel: entry.model,
          message: `Switched from ${lastAttemptedModel} to ${entry.model}: ${lastFailReason}`,
        });
      }

      // Free pre-flight countTokens check
      callbacks.onStatusUpdate({
        phase: 'counting',
        message: `Counting tokens (free pre-flight) for chunk ${qi + 1}/${queue.length} with ${entry.model}...`,
        currentChunk: qi + 1,
        totalChunks: queue.length,
        activeModel: entry.model,
      });

      const tokenCount = await countTokensForAttempt(
        entry,
        promptText,
        mode,
        win.start,
        win.end,
        geminiFileUri,
        geminiFileMimeType,
        Boolean(devTest?.mockGemini)
      );

      if (entry.knownTpm > 0 && tokenCount > entry.knownTpm) {
        const splitPair = splitChunkWindowInHalf(win, nextDynamicChunkIndex);
        if (splitPair) {
          nextDynamicChunkIndex += 1;
          callbacks.appendEvent({
            level: 'warn',
            taskChain,
            message: `Chunk ${win.chunkIndex + 1} (${tokenCount.toLocaleString()} tokens) exceeds ${entry.model} known TPM (${entry.knownTpm.toLocaleString()}). Splitting window in half.`,
          });
          queue.splice(qi, 1, splitPair[0], splitPair[1]);
          qi -= 1;
          chunkDone = true;
          break;
        }
        callbacks.appendEvent({
          level: 'warn',
          taskChain,
          message: `Skipped ${entry.model} on chunk ${win.chunkIndex + 1}: ${tokenCount.toLocaleString()} tokens > TPM ${entry.knownTpm.toLocaleString()}.`,
        });
        excludedForThisChunk.add(quotaKey(entry.provider, entry.model));
        lastAttemptedModel = entry.model;
        lastFailReason = `token count (${tokenCount}) exceeded TPM (${entry.knownTpm})`;
        continue;
      }

      callbacks.onStatusUpdate({
        phase: 'analyzing',
        message: `${devTest?.mockGemini ? '[Mock] ' : ''}Analyzing ${win.start.toFixed(0)}s–${win.end.toFixed(0)}s with ${entry.model}${chainIdx > 0 ? ' (fallback)' : ''}...`,
        currentChunk: qi + 1,
        totalChunks: queue.length,
        activeModel: entry.model,
      });

      const customProv =
        entry.providerKind === 'openai_compatible'
          ? findCustomProvider(pool, entry.provider)
          : undefined;

      try {
        // Sequential per-model lock guarantees never >1 in-flight request per model
        const outcomeResponse = await withModelLock(entry.provider, entry.model, async () => {
          const injectedFault = callbacks.consumeSimulatedFault?.(entry.model) ?? null;
          if (injectedFault) {
            await sleepWithAbort(180, signal);
            const sim = buildSimulatedUpstreamFailure(injectedFault, entry.model);
            return {
              ok: sim.isMaxTokens ? true : false,
              status: sim.status,
              retryAfter: null as string | null,
              bodyJson: sim.body,
            };
          }

          if (devTest?.mockGemini) {
            await sleepWithAbort(220, signal);
            const rawMock = buildMockRawChunkJson(win.start, win.end, settings);
            const validated = validateAndNormalizeChunkEdl(rawMock, {
              chunkIndex: win.chunkIndex,
              chunkStart: win.start,
              chunkEnd: win.end,
              videoDuration,
              isTranscriptOnly: mode === 'transcript_only',
              producedByModel: entry.model,
            });
            return {
              ok: true,
              status: 200,
              retryAfter: null as string | null,
              bodyJson: { status: 'OK', finishReason: 'STOP', chunk: validated },
            };
          }

          const resp = await fetch('/api/analyze/chunk', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              providerKind: entry.providerKind,
              baseUrl: customProv?.baseUrl,
              envVarName: customProv?.envVarName,
              model: entry.model,
              analysisMode: mode,
              fileUri: mode === 'video' ? geminiFileUri : undefined,
              mimeType: mode === 'video' ? geminiFileMimeType : undefined,
              chunkIndex: win.chunkIndex,
              chunkStart: win.start,
              chunkEnd: win.end,
              videoDuration,
              promptText,
            }),
            signal,
          });

          const retryAfter = resp.headers.get('retry-after');
          const bodyText = await resp.text();
          let bodyJson: unknown = null;
          try {
            bodyJson = bodyText ? JSON.parse(bodyText) : null;
          } catch {
            bodyJson = bodyText;
          }
          return { ok: resp.ok, status: resp.status, retryAfter, bodyJson };
        });

        if (!outcomeResponse.ok) {
          const parsedErr = parseApiErrorDetails(
            outcomeResponse.status,
            outcomeResponse.bodyJson,
            entry.model,
            outcomeResponse.retryAfter,
            Date.now()
          );
          const updatedQuota = applyQuotaErrorToMap(
            callbacks.getQuotaMap(),
            entry.provider,
            entry.providerKind,
            entry.model,
            parsedErr,
            Date.now()
          );
          callbacks.setQuotaMap(updatedQuota);

          const modelNote =
            parsedErr.errorModel && parsedErr.errorModel !== entry.model
              ? ` [error named: ${parsedErr.errorModel}]`
              : '';

          if (parsedErr.stopPipeline) {
            const msg = `Authentication/key error (${outcomeResponse.status}) on ${entry.model}${modelNote}: ${parsedErr.message}. Please verify your API key in Settings > Secrets and try again.`;
            callbacks.appendEvent({
              level: 'error',
              taskChain,
              errorModel: parsedErr.errorModel,
              message: msg,
            });
            callbacks.onStatusUpdate({
              phase: 'stopped_auth_error',
              message: msg,
              currentChunk: qi + 1,
              totalChunks: queue.length,
            });
            return { outcome: 'stopped_auth_error', chunks: completedChunks, errorMessage: msg };
          }

          if (parsedErr.kind === 'not_found') {
            lastAttemptedModel = entry.model;
            lastFailReason = `404 model not found (disabled)${modelNote}`;
            callbacks.appendEvent({
              level: 'error',
              taskChain,
              errorModel: parsedErr.errorModel,
              message: `Disabled ${entry.model} after 404 Not Found${modelNote}: ${parsedErr.message}`,
            });
            continue;
          }

          if (parsedErr.kind === 'schema_error') {
            excludedForThisChunk.add(quotaKey(entry.provider, entry.model));
            lastAttemptedModel = entry.model;
            lastFailReason = `JSON schema validation failed (${parsedErr.message})`;
            callbacks.appendEvent({
              level: 'warn',
              taskChain,
              errorModel: parsedErr.errorModel,
              message: `${entry.model} returned invalid EDL JSON on chunk ${win.chunkIndex + 1}${modelNote}: ${parsedErr.message}`,
            });
            continue;
          }

          if (parsedErr.kind === 'rate_limit_minute') {
            const delaySec = Math.max(1, Math.round((parsedErr.cooldownMs ?? 60_000) / 1000));
            lastAttemptedModel = entry.model;
            lastFailReason = `per-minute limit, retry in ${delaySec}s${modelNote}`;
            continue;
          }

          if (parsedErr.kind === 'rate_limit_day') {
            const resetLabel = parsedErr.exhaustedUntilMs
              ? formatPacificResetTime(parsedErr.exhaustedUntilMs)
              : 'next midnight PT';
            lastAttemptedModel = entry.model;
            lastFailReason = `daily quota exhausted until ${resetLabel}${modelNote}`;
            continue;
          }

          if (parsedErr.kind === 'service_unavailable') {
            lastAttemptedModel = entry.model;
            lastFailReason = `503 unavailable, 30s cooldown${modelNote}`;
            continue;
          }

          lastAttemptedModel = entry.model;
          lastFailReason = `HTTP ${outcomeResponse.status} (${parsedErr.message})${modelNote}`;
          continue;
        }

        const result = outcomeResponse.bodyJson as {
          status?: string;
          chunk?: {
            transcript: TranscriptSegment[];
            scenes: CompletedChunkRecord['scenes'];
            cuts: CompletedChunkRecord['cuts'];
            highlights: CompletedChunkRecord['highlights'];
            subtitles: CompletedChunkRecord['subtitles'];
            vfx: CompletedChunkRecord['vfx'];
            sfx: CompletedChunkRecord['sfx'];
            motionGraphics: CompletedChunkRecord['motionGraphics'];
            summary: string;
          };
        };

        if (result.status === 'MAX_TOKENS') {
          const splitPair = splitChunkWindowInHalf(win, nextDynamicChunkIndex);
          if (splitPair) {
            nextDynamicChunkIndex += 1;
            callbacks.appendEvent({
              level: 'warn',
              taskChain,
              message: `${entry.model} hit MAX_TOKENS on chunk ${win.chunkIndex + 1} (${win.start.toFixed(0)}s–${win.end.toFixed(0)}s). Splitting chunk in half.`,
            });
            queue.splice(qi, 1, splitPair[0], splitPair[1]);
            qi -= 1;
            chunkDone = true;
            break;
          }
          excludedForThisChunk.add(quotaKey(entry.provider, entry.model));
          lastAttemptedModel = entry.model;
          lastFailReason = 'MAX_TOKENS on minimal window';
          continue;
        }

        if (!result.chunk) {
          throw new Error('Server returned empty chunk payload.');
        }

        callbacks.setQuotaMap(
          recordUsageInQuotaMap(
            callbacks.getQuotaMap(),
            entry.provider,
            entry.providerKind,
            entry.model,
            tokenCount,
            Date.now()
          )
        );

        const chunkRecord: CompletedChunkRecord = {
          provenance: {
            chunkIndex: win.chunkIndex,
            start: win.start,
            end: win.end,
            provider: entry.provider,
            providerKind: entry.providerKind,
            model: entry.model,
            tier: entry.tier,
            isFallback: chainIdx > 0,
            chainPosition: chainIdx,
            tokenCount,
            producedAt: Date.now(),
          },
          transcript: result.chunk.transcript,
          scenes: result.chunk.scenes,
          cuts: result.chunk.cuts,
          highlights: result.chunk.highlights,
          subtitles: result.chunk.subtitles,
          vfx: result.chunk.vfx,
          sfx: result.chunk.sfx,
          motionGraphics: result.chunk.motionGraphics,
          summary: result.chunk.summary,
        };

        const existingIdx = completedChunks.findIndex(
          (c) => c.provenance.chunkIndex === win.chunkIndex
        );
        if (existingIdx >= 0) {
          completedChunks[existingIdx] = chunkRecord;
        } else {
          completedChunks = [...completedChunks, chunkRecord];
        }

        callbacks.onChunkCompleted(chunkRecord, completedChunks);
        callbacks.appendEvent({
          level: chainIdx > 0 ? 'warn' : 'success',
          taskChain,
          message: `Chunk ${win.chunkIndex + 1} (${win.start.toFixed(0)}s–${win.end.toFixed(0)}s) completed by ${entry.model}${chainIdx > 0 ? ' [fallback]' : ''}.`,
        });

        chunkDone = true;
      } catch (err) {
        if (signal?.aborted) {
          return { outcome: 'aborted', chunks: completedChunks };
        }
        excludedForThisChunk.add(quotaKey(entry.provider, entry.model));
        lastAttemptedModel = entry.model;
        lastFailReason = err instanceof Error ? err.message : 'Network error';
        callbacks.appendEvent({
          level: 'warn',
          taskChain,
          message: `Request failed on ${entry.model}: ${lastFailReason}`,
        });
      }
    }
  }

  callbacks.onStatusUpdate({
    phase: 'done',
    message: `Analysis complete (${completedChunks.length} chunk(s) merged).`,
    currentChunk: queue.length,
    totalChunks: queue.length,
  });

  return { outcome: 'completed', chunks: completedChunks };
}

export function sliceEdlAroundTime(
  edl: EditDecisionList,
  centerSec: number,
  windowRadiusSec = 30
) {
  const minT = Math.max(0, centerSec - windowRadiusSec);
  const maxT = centerSec + windowRadiusSec;
  return {
    window: { start: minT, end: maxT },
    cuts: edl.cuts.filter((c) => c.end >= minT && c.start <= maxT),
    scenes: edl.scenes.filter((s) => s.end >= minT && s.start <= maxT),
    subtitles: edl.subtitles.filter((s) => s.end >= minT && s.start <= maxT),
    vfx: edl.vfx.filter((v) => v.start + v.duration >= minT && v.start <= maxT),
    sfx: edl.sfx.filter((s) => s.time >= minT && s.time <= maxT),
    motionGraphics: edl.motionGraphics.filter((m) => m.start + m.duration >= minT && m.start <= maxT),
    highlights: edl.highlights.filter((h) => h.time >= minT && h.time <= maxT),
  };
}

export async function runChatRefineWithFailover(params: {
  instruction: string;
  edl: EditDecisionList;
  centerTimeSec: number;
  windowRadiusSec?: number;
  promptTemplate: string;
  pool: ModelPoolConfig;
  mockGemini?: boolean;
  getQuotaMap: () => Record<string, QuotaRecord>;
  setQuotaMap: (next: Record<string, QuotaRecord>) => void;
  appendEvent: (item: Omit<PoolEventLogItem, 'id' | 'timestamp'>) => void;
}): Promise<{ patches: EDLPatchOperation[]; modelUsed: string }> {
  const chain = params.pool.chains.chatRefine ?? [];
  if (chain.length === 0) {
    throw new Error('No models configured in chatRefine chain.');
  }

  const radius = params.windowRadiusSec ?? 35;
  const slice = sliceEdlAroundTime(params.edl, params.centerTimeSec, radius);
  const fullPrompt = `${params.promptTemplate || DEFAULT_PATCH_REFINE_PROMPT}

USER REQUEST: ${params.instruction}
WINDOW: ${slice.window.start.toFixed(1)}s to ${slice.window.end.toFixed(1)}s (PLAYHEAD: ${params.centerTimeSec.toFixed(2)}s)
EDL SLICE JSON:
${JSON.stringify(slice)}`;

  const excluded = new Set<string>();
  let lastModel: string | null = null;

  while (true) {
    const quota = refreshQuotaMap(params.getQuotaMap(), Date.now());
    params.setQuotaMap(quota);

    const selection = pickNextReadyEntry(chain, quota, Date.now(), excluded);
    if (selection.kind !== 'ready') {
      throw new Error(
        selection.kind === 'all_cooling'
          ? `All chatRefine models are cooling (${selection.entry.model} ready soon).`
          : 'All chatRefine models are currently exhausted or unavailable.'
      );
    }

    const { entry } = selection;
    if (lastModel && lastModel !== entry.model) {
      params.appendEvent({
        level: 'warn',
        taskChain: 'chatRefine',
        fromModel: lastModel,
        toModel: entry.model,
        message: `Switched chatRefine from ${lastModel} to ${entry.model}`,
      });
    }

    const tokenCount = await countTokensForAttempt(
      entry,
      fullPrompt,
      'transcript_only',
      0,
      0,
      undefined,
      undefined,
      Boolean(params.mockGemini)
    );
    if (entry.knownTpm > 0 && tokenCount > entry.knownTpm) {
      excluded.add(quotaKey(entry.provider, entry.model));
      lastModel = entry.model;
      continue;
    }

    if (params.mockGemini) {
      const mockPatches: EDLPatchOperation[] = [
        {
          op: 'add',
          track: 'sfx',
          id: `mock-patch-sfx-${Date.now()}`,
          item: {
            time: Number(params.centerTimeSec.toFixed(2)),
            sound: 'pop',
            volume: 0.35,
            pairedWith: params.instruction.slice(0, 40),
          },
        },
      ];
      params.setQuotaMap(
        recordUsageInQuotaMap(
          params.getQuotaMap(),
          entry.provider,
          entry.providerKind,
          entry.model,
          tokenCount,
          Date.now()
        )
      );
      return { patches: mockPatches, modelUsed: `${entry.model} (mock)` };
    }

    const customProv =
      entry.providerKind === 'openai_compatible'
        ? findCustomProvider(params.pool, entry.provider)
        : undefined;

    const outcome = await withModelLock(entry.provider, entry.model, async () => {
      const resp = await fetch('/api/edl/refine', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          providerKind: entry.providerKind,
          baseUrl: customProv?.baseUrl,
          envVarName: customProv?.envVarName,
          model: entry.model,
          promptText: fullPrompt,
        }),
      });
      const retryAfter = resp.headers.get('retry-after');
      const txt = await resp.text();
      let parsedBody: unknown = null;
      try {
        parsedBody = txt ? JSON.parse(txt) : null;
      } catch {
        parsedBody = txt;
      }
      return { ok: resp.ok, status: resp.status, retryAfter, parsedBody };
    });

    if (!outcome.ok) {
      const parsedErr = parseApiErrorDetails(
        outcome.status,
        outcome.parsedBody,
        entry.model,
        outcome.retryAfter,
        Date.now()
      );
      params.setQuotaMap(
        applyQuotaErrorToMap(
          params.getQuotaMap(),
          entry.provider,
          entry.providerKind,
          entry.model,
          parsedErr,
          Date.now()
        )
      );
      if (parsedErr.stopPipeline) {
        throw new Error(`Invalid API key for ${entry.model}: ${parsedErr.message}`);
      }
      if (parsedErr.kind === 'schema_error') {
        excluded.add(quotaKey(entry.provider, entry.model));
      }
      lastModel = entry.model;
      continue;
    }

    params.setQuotaMap(
      recordUsageInQuotaMap(
        params.getQuotaMap(),
        entry.provider,
        entry.providerKind,
        entry.model,
        tokenCount,
        Date.now()
      )
    );

    const data = outcome.parsedBody as { patches?: EDLPatchOperation[] };
    return {
      patches: data.patches ?? [],
      modelUsed: entry.model,
    };
  }
}
