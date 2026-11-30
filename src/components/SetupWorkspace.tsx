import React, { useRef, useState } from 'react';
import {
  AlertTriangle,
  Bug,
  CheckCircle2,
  Clock,
  Copy,
  FileVideo,
  Film,
  Languages,
  Play,
  RefreshCw,
  RotateCcw,
  ShieldAlert,
  Sparkles,
  Square,
  Trash2,
  Upload,
} from 'lucide-react';
import { SAMPLE_PROJECTS } from '../data/sampleProjects';
import {
  DEFAULT_PATCH_REFINE_PROMPT,
  DEFAULT_TRANSCRIPT_ONLY_PROMPT,
  DEFAULT_VIDEO_CHUNK_PROMPT,
} from '../prompts/edlPrompts';
import type {
  ArabicFontOption,
  AspectRatio,
  EditingStyle,
  ProjectSettings,
  SubtitleLanguageOption,
  SubtitleStyle,
  TargetFps,
  VideoType,
} from '../types/edl';
import type {
  CompletedChunkRecord,
  DeveloperTestConfig,
  DiscoveredGeminiModel,
  ModelPoolConfig,
  PoolEventLogItem,
  QuotaRecord,
  SimulatedFaultKind,
  StoredProjectRecord,
  UploadPhaseState,
} from '../types/modelPool';
import { detectQualityDivergence, quotaKey, refreshQuotaMap } from '../utils/quotaTracker';
import { isValidRemotionVersion } from '../utils/time';
import { BudgetEstimatorCard } from './BudgetEstimatorCard';
import { ModelPoolPanel } from './ModelPoolPanel';

export interface PipelineUiStatus {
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
  uploadState?: UploadPhaseState;
  uploadPct?: number;
  uploadedBytes?: number;
  totalBytes?: number;
  cooldownSeconds?: number;
  cooldownModel?: string;
  resetTimeLabel?: string;
  currentChunk?: number;
  totalChunks?: number;
  activeModel?: string;
}

interface SetupWorkspaceProps {
  settings: ProjectSettings;
  onUpdateSettings: (patch: Partial<ProjectSettings>) => void;
  onLoadSample: (key: 'en' | 'ar') => void;
  onVideoSelected: (
    file: File,
    objectUrl: string,
    duration: number,
    fileHandle?: unknown
  ) => void;
  videoFileName: string | null;
  videoDuration: number;
  hasVideoUrl: boolean;
  onOpenTimeline: () => void;
  prompts: {
    videoChunk: string;
    transcriptOnly: string;
    patchRefine: string;
  };
  onUpdatePrompts: (prompts: {
    videoChunk: string;
    transcriptOnly: string;
    patchRefine: string;
  }) => void;
  geminiFileName?: string;
  completedChunks: CompletedChunkRecord[];
  savedResumeProject: StoredProjectRecord | null;
  needsResumeVideoRebind: boolean;
  durationMismatchWarning: string | null;
  onResumeSavedProject: () => void;
  onCloseProject: () => void;
  pipelineStatus: PipelineUiStatus;
  onStartAnalysis: () => void;
  onRetryUpload: () => void;
  onCancelAnalysis: () => void;
  onRerunFallbackChunks: () => void;
  discoveredModels: DiscoveredGeminiModel[];
  hasGeminiKey: boolean;
  discoveryLoading: boolean;
  discoveryError: string | null;
  onRefreshModels: () => void;
  pool: ModelPoolConfig;
  onUpdatePool: (next: ModelPoolConfig) => void;
  onResetDefaults: () => void;
  quotaMap: Record<string, QuotaRecord>;
  onUpdateQuotaMap: (next: Record<string, QuotaRecord>) => void;
  events: PoolEventLogItem[];
  onClearEvents: () => void;
  devTest: DeveloperTestConfig;
  onToggleMockGemini: (enabled: boolean) => void;
  onQueueSimulatedFault: (kind: SimulatedFaultKind, retryDelaySec?: number) => void;
  onClearSimulatedFaults: () => void;
}

export const SetupWorkspace: React.FC<SetupWorkspaceProps> = ({
  settings,
  onUpdateSettings,
  onLoadSample,
  onVideoSelected,
  videoFileName,
  videoDuration,
  hasVideoUrl,
  onOpenTimeline,
  prompts,
  onUpdatePrompts,
  geminiFileName,
  completedChunks,
  savedResumeProject,
  needsResumeVideoRebind,
  durationMismatchWarning,
  onResumeSavedProject,
  onCloseProject,
  pipelineStatus,
  onStartAnalysis,
  onRetryUpload,
  onCancelAnalysis,
  onRerunFallbackChunks,
  discoveredModels,
  hasGeminiKey,
  discoveryLoading,
  discoveryError,
  onRefreshModels,
  pool,
  onUpdatePool,
  onResetDefaults,
  quotaMap,
  onUpdateQuotaMap,
  events,
  onClearEvents,
  devTest,
  onToggleMockGemini,
  onQueueSimulatedFault,
  onClearSimulatedFaults,
}) => {
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [pickerNotice, setPickerNotice] = useState<string | null>(null);
  const [activePromptTab, setActivePromptTab] = useState<'video' | 'transcript' | 'patch'>('video');
  const [copiedCli, setCopiedCli] = useState(false);
  const [simRetryDelaySec, setSimRetryDelaySec] = useState(5);

  const remotionValid = isValidRemotionVersion(settings.remotionVersion);
  const isRunning =
    pipelineStatus.phase === 'uploading' ||
    pipelineStatus.phase === 'counting' ||
    pipelineStatus.phase === 'analyzing' ||
    pipelineStatus.phase === 'waiting_cooldown';

  const activeChain = pool.chains.videoAnalysis ?? [];
  const primaryEntry = activeChain[0];
  const refreshedQuota = refreshQuotaMap(quotaMap, Date.now());
  const isPrimaryReady = primaryEntry
    ? (refreshedQuota[quotaKey(primaryEntry.provider, primaryEntry.model)]?.status ?? 'ready') ===
      'ready'
    : false;

  const divergence = detectQualityDivergence(completedChunks);
  const canRunAnalysis =
    !isRunning &&
    activeChain.length > 0 &&
    (hasVideoUrl || Boolean(geminiFileName) || devTest.mockGemini);

  const proxyFfmpegCmd = videoFileName
    ? `ffmpeg -i "${videoFileName}" -vf "fps=1,scale=640:360:force_original_aspect_ratio=decrease" -c:v libx264 -preset veryfast -crf 30 -c:a aac -b:a 64k proxy_360p_1fps.mp4`
    : `ffmpeg -i input.mp4 -vf "fps=1,scale=640:360:force_original_aspect_ratio=decrease" -c:v libx264 -preset veryfast -crf 30 -c:a aac -b:a 64k proxy_360p_1fps.mp4`;

  const uploadStateLabel: UploadPhaseState =
    pipelineStatus.uploadState ?? (geminiFileName ? 'active' : 'idle');

  const handleFileObject = (file: File, handle?: unknown) => {
    const objectUrl = URL.createObjectURL(file);
    const probe = document.createElement('video');
    probe.preload = 'metadata';
    probe.src = objectUrl;
    probe.onloadedmetadata = () => {
      const dur = Number.isFinite(probe.duration) && probe.duration > 0 ? probe.duration : 60;
      onVideoSelected(file, objectUrl, dur, handle);
      setPickerNotice(`Bound local video "${file.name}" (${dur.toFixed(1)}s) to preview player.`);
    };
    probe.onerror = () => {
      onVideoSelected(file, objectUrl, videoDuration || 60, handle);
      setPickerNotice(
        `Selected "${file.name}" — browser could not probe metadata (codec may require local Remotion render).`
      );
    };
  };

  const handlePickVideo = async () => {
    setPickerNotice(null);
    const win = window as unknown as {
      showOpenFilePicker?: (opts?: unknown) => Promise<Array<{ getFile: () => Promise<File> }>>;
    };

    if (typeof win.showOpenFilePicker === 'function') {
      try {
        const handles = await win.showOpenFilePicker({
          multiple: false,
          types: [
            {
              description: 'Video files',
              accept: {
                'video/*': ['.mp4', '.mov', '.webm', '.mkv', '.m4v'],
              },
            },
          ],
        });
        if (handles[0]) {
          const file = await handles[0].getFile();
          handleFileObject(file, handles[0]);
          return;
        }
      } catch (err) {
        if (err instanceof DOMException && err.name === 'AbortError') {
          return;
        }
      }
    }

    fileInputRef.current?.click();
  };

  const handleSubtitleLanguageChange = (opt: SubtitleLanguageOption) => {
    if (opt === 'ar-EG') {
      onUpdateSettings({
        subtitleLanguageOption: opt,
        language: 'ar-EG',
        isRtl: true,
        whisperLanguage: 'arabic',
      });
    } else if (opt === 'ar-MSA') {
      onUpdateSettings({
        subtitleLanguageOption: opt,
        language: 'ar',
        isRtl: true,
        whisperLanguage: 'arabic',
      });
    } else if (opt === 'en') {
      onUpdateSettings({
        subtitleLanguageOption: opt,
        language: 'en',
        isRtl: false,
        whisperLanguage: 'english',
      });
    } else if (opt === 'auto') {
      onUpdateSettings({
        subtitleLanguageOption: 'auto',
        language: 'auto',
      });
    } else {
      onUpdateSettings({
        subtitleLanguageOption: 'other',
        language:
          settings.language === 'en' || settings.language.startsWith('ar')
            ? 'other'
            : settings.language,
      });
    }
  };

  return (
    <div className="flex-1 overflow-y-auto px-6 py-6">
      <div className="max-w-[1360px] mx-auto space-y-6">
        {/* Saved Project Resume Banner */}
        {savedResumeProject && (
          <div className="bg-[#13161D] border border-teal-500/35 rounded-xl px-5 py-3.5 flex items-center justify-between gap-4 flex-wrap">
            <div className="text-xs space-y-0.5">
              <div className="font-semibold text-teal-300">
                Resumable Session Saved in IndexedDB ({savedResumeProject.settings.projectName})
              </div>
              <div className="text-slate-400 font-mono">
                {savedResumeProject.completedChunks.length} completed chunk(s) · expected duration{' '}
                {savedResumeProject.videoDuration.toFixed(1)}s ·{' '}
                {savedResumeProject.geminiFileName
                  ? `Shared Gemini file: ${savedResumeProject.geminiFileName}`
                  : 'Re-select video on resume'}
              </div>
            </div>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={onResumeSavedProject}
                className="px-3.5 py-1.5 rounded-lg text-xs font-semibold bg-teal-500 text-slate-950 hover:bg-teal-400 cursor-pointer"
              >
                Resume from Chunk {savedResumeProject.completedChunks.length + 1}
              </button>
              <button
                type="button"
                onClick={onCloseProject}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs text-red-300 border border-red-500/30 hover:bg-red-500/10 cursor-pointer"
              >
                <Trash2 className="w-3.5 h-3.5" />
                Close &amp; Clean File
              </button>
            </div>
          </div>
        )}

        {/* Resume / Reload Video Re-selection & Duration Verification Prompt */}
        {needsResumeVideoRebind && !hasVideoUrl && (
          <div className="bg-[#13161D] border border-amber-500/40 rounded-xl px-5 py-3.5 flex items-center justify-between gap-4 flex-wrap">
            <div className="text-xs space-y-0.5">
              <div className="font-semibold text-amber-300">
                Re-select original video ({videoFileName || `${videoDuration.toFixed(1)}s`}) to verify duration and rebind Object URL
              </div>
              <div className="text-slate-400">
                Browsers do not persist raw video Object URLs across reloads. Select the matching original video file to preview and continue.
              </div>
            </div>
            <button
              type="button"
              onClick={handlePickVideo}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg text-xs font-semibold bg-amber-500 text-slate-950 hover:bg-amber-400 cursor-pointer"
            >
              <Upload className="w-3.5 h-3.5" />
              Re-select Original Video
            </button>
          </div>
        )}

        {durationMismatchWarning && (
          <div className="flex items-start gap-2.5 text-xs text-red-200 bg-red-500/10 border border-red-500/35 rounded-xl px-4 py-3">
            <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5 text-red-400" />
            <span>{durationMismatchWarning}</span>
          </div>
        )}

        {/* Top Row: Source Video & Analysis Runner + Sample Loader */}
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-stretch">
          {/* Left: Local Video Picker + Stage 2 Video Pipeline */}
          <div className="lg:col-span-6 bg-[#13161D] border border-white/10 rounded-xl p-5 flex flex-col justify-between gap-4">
            <div className="space-y-3">
              <div className="flex items-center justify-between gap-4 flex-wrap">
                <h1 className="text-base font-semibold text-slate-100">
                  Source Video &amp; Gemini Pipeline
                </h1>
                {/* Upload State Stepper: UPLOADING -> PROCESSING -> ACTIVE */}
                <div className="flex items-center gap-1.5 text-[11px] font-mono bg-[#0B0D11] border border-white/10 rounded-md px-2.5 py-1">
                  {(['uploading', 'processing', 'active'] as const).map((st, idx) => (
                    <React.Fragment key={st}>
                      <span
                        className={
                          uploadStateLabel === st
                            ? st === 'active'
                              ? 'text-teal-400 font-semibold'
                              : 'text-amber-400 font-semibold'
                            : uploadStateLabel === 'active'
                              ? 'text-teal-400/70'
                              : 'text-slate-500'
                        }
                      >
                        {st.toUpperCase()}
                      </span>
                      {idx < 2 && <span className="text-slate-600">→</span>}
                    </React.Fragment>
                  ))}
                </div>
              </div>

              <div className="border border-dashed border-white/15 rounded-lg bg-[#0B0D11] p-4 text-center">
                <FileVideo className="w-7 h-7 text-amber-400 mx-auto mb-2" />
                <div className="text-sm font-medium text-slate-200 mb-0.5">
                  {videoFileName ? videoFileName : 'No local video file bound'}
                </div>
                <div className="text-xs text-slate-400 font-mono mb-3">
                  {hasVideoUrl
                    ? `Active Object URL · ${videoDuration.toFixed(1)}s`
                    : 'Placeholder scene cards active until a file is bound'}
                  {geminiFileName ? ` · Shared Files API: ${geminiFileName}` : ''}
                </div>

                <input
                  ref={fileInputRef}
                  type="file"
                  accept="video/*"
                  className="hidden"
                  onChange={(e) => {
                    const file = e.target.files?.[0];
                    if (file) handleFileObject(file);
                  }}
                />

                <div className="flex items-center justify-center gap-2.5 flex-wrap">
                  <button
                    type="button"
                    onClick={handlePickVideo}
                    className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg text-xs font-semibold bg-[#1A1E28] border border-white/15 text-slate-100 hover:border-amber-500/50 cursor-pointer"
                  >
                    <Upload className="w-3.5 h-3.5 text-amber-400" />
                    Select Local Video
                  </button>

                  {!isRunning ? (
                    <button
                      type="button"
                      disabled={!canRunAnalysis}
                      onClick={onStartAnalysis}
                      className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg text-xs font-semibold bg-amber-500 text-slate-950 hover:bg-amber-400 disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer"
                    >
                      <Play className="w-3.5 h-3.5" />
                      {completedChunks.length > 0
                        ? `Resume from Chunk ${completedChunks.length + 1}`
                        : 'Run Video Analysis'}
                    </button>
                  ) : (
                    <button
                      type="button"
                      onClick={onCancelAnalysis}
                      className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg text-xs font-semibold bg-red-500/20 border border-red-500/40 text-red-200 hover:bg-red-500/30 cursor-pointer"
                    >
                      <Square className="w-3.5 h-3.5" />
                      Cancel
                    </button>
                  )}

                  {!isRunning && pipelineStatus.phase === 'error' && hasVideoUrl && (
                    <button
                      type="button"
                      onClick={onRetryUpload}
                      className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg text-xs font-medium border border-amber-500/40 text-amber-300 hover:bg-amber-500/10 cursor-pointer"
                    >
                      <RefreshCw className="w-3.5 h-3.5" />
                      Retry
                    </button>
                  )}

                  <button
                    type="button"
                    onClick={onOpenTimeline}
                    className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg text-xs font-medium border border-white/15 text-slate-200 hover:bg-white/5 cursor-pointer"
                  >
                    <Film className="w-3.5 h-3.5" />
                    Open Timeline
                  </button>
                </div>
              </div>

              {/* Local ffmpeg CLI hint for > 1 GB files */}
              <div className="bg-[#0B0D11] border border-white/10 rounded-lg px-3 py-2 flex items-center justify-between gap-2 text-[11px]">
                <span className="text-slate-400 font-mono truncate">
                  For files &gt;1 GB, shrink locally first (in-browser proxy arrives in Stage 3):{' '}
                  {proxyFfmpegCmd}
                </span>
                <button
                  type="button"
                  onClick={() => {
                    navigator.clipboard?.writeText(proxyFfmpegCmd);
                    setCopiedCli(true);
                    setTimeout(() => setCopiedCli(false), 1800);
                  }}
                  className="inline-flex items-center gap-1 px-2 py-1 rounded bg-[#13161D] border border-white/10 text-slate-300 hover:text-white shrink-0 cursor-pointer"
                >
                  <Copy className="w-3 h-3" />
                  {copiedCli ? 'Copied' : 'Copy'}
                </button>
              </div>
            </div>

            {/* Live Pipeline Status / Cooldown / Exhausted / Auth Error */}
            {(pipelineStatus.phase !== 'idle' || pickerNotice) && (
              <div
                className={`text-xs rounded-lg px-3.5 py-2.5 border space-y-1.5 ${
                  pipelineStatus.phase === 'stopped_auth_error' ||
                  pipelineStatus.phase === 'paused_exhausted' ||
                  pipelineStatus.phase === 'error'
                    ? 'bg-red-500/10 border-red-500/30 text-red-200'
                    : pipelineStatus.phase === 'waiting_cooldown'
                      ? 'bg-amber-500/10 border-amber-500/30 text-amber-200'
                      : 'bg-teal-500/10 border-teal-500/25 text-teal-200'
                }`}
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="font-medium flex items-center gap-1.5">
                    {pipelineStatus.phase === 'waiting_cooldown' && (
                      <Clock className="w-3.5 h-3.5 text-amber-400 animate-pulse" />
                    )}
                    {pipelineStatus.phase !== 'idle' ? pipelineStatus.message : pickerNotice}
                  </span>
                  {pipelineStatus.currentChunk && pipelineStatus.totalChunks && (
                    <span className="font-mono text-[11px]">
                      Chunk {pipelineStatus.currentChunk}/{pipelineStatus.totalChunks}
                    </span>
                  )}
                </div>
                {pipelineStatus.phase === 'uploading' &&
                  typeof pipelineStatus.uploadPct === 'number' && (
                    <div className="space-y-1">
                      <div className="w-full h-1.5 bg-[#0B0D11] rounded overflow-hidden">
                        <div
                          className="h-full bg-amber-400 transition-all"
                          style={{ width: `${pipelineStatus.uploadPct}%` }}
                        />
                      </div>
                      {typeof pipelineStatus.uploadedBytes === 'number' &&
                        typeof pipelineStatus.totalBytes === 'number' && (
                          <div className="text-[11px] font-mono text-slate-300">
                            {(pipelineStatus.uploadedBytes / (1024 * 1024)).toFixed(1)} MiB /{' '}
                            {(pipelineStatus.totalBytes / (1024 * 1024)).toFixed(1)} MiB (
                            {pipelineStatus.uploadPct}%)
                          </div>
                        )}
                    </div>
                  )}
                <div className="text-[11px] text-slate-400">
                  Gemini Files API uploads expire after ~48h; chunks and EDL are saved locally in IndexedDB and deleted only on Export or Close.
                </div>
              </div>
            )}
          </div>

          {/* Right: Load Sample Project (English & Arabic) */}
          <div className="lg:col-span-6 bg-[#13161D] border border-white/10 rounded-xl p-5 flex flex-col justify-between">
            <div>
              <div className="flex items-center justify-between gap-4 mb-2">
                <h2 className="text-base font-semibold text-slate-100">
                  Load Sample Project (Works Offline)
                </h2>
                <span className="text-xs text-slate-400">
                  Cuts · Subtitles · VFX · SFX · Motion Graphics
                </span>
              </div>
              <p className="text-xs text-slate-400 mb-4">
                Test the multi-track timeline, local subtitle grouping, RTL Arabic shaping, live
                @remotion/player preview, and ZIP export offline at any time.
              </p>

              <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                {(['en', 'ar'] as const).map((key) => {
                  const preset = SAMPLE_PROJECTS[key];
                  const isArabic = key === 'ar';
                  return (
                    <div
                      key={key}
                      className="border border-white/10 bg-[#0B0D11] rounded-lg p-4 flex flex-col justify-between gap-3"
                    >
                      <div>
                        <div className="flex items-center justify-between gap-2 mb-1.5">
                          <span className="text-xs font-mono text-amber-400">
                            {isArabic ? 'AR-EG + EN · RTL' : 'EN · LTR'}
                          </span>
                          <span className="text-xs font-mono text-slate-500">
                            {preset.durationSeconds}s · {preset.settings.fps}fps
                          </span>
                        </div>
                        <div dir="auto" className="text-sm font-semibold text-slate-100 mb-1">
                          {preset.title}
                        </div>
                        <div dir="auto" className="text-xs text-slate-400 leading-relaxed">
                          {preset.subtitle}
                        </div>
                      </div>

                      <button
                        type="button"
                        onClick={() => {
                          onLoadSample(key);
                          onOpenTimeline();
                        }}
                        className="w-full inline-flex items-center justify-center gap-2 px-3 py-2 rounded-lg text-xs font-semibold bg-[#1A1E28] hover:bg-teal-500/20 text-teal-300 border border-teal-500/30 transition-colors whitespace-nowrap cursor-pointer"
                      >
                        <Sparkles className="w-3.5 h-3.5" />
                        Load {isArabic ? 'Arabic' : 'English'} Sample
                      </button>
                    </div>
                  );
                })}
              </div>
            </div>

            <div className="mt-4 pt-3 border-t border-white/10 flex items-center justify-between text-xs text-slate-400 flex-wrap gap-2">
              <span>
                Active project: <strong className="text-slate-200">{settings.projectName}</strong>
              </span>
              <div className="flex items-center gap-3">
                <span className="font-mono">
                  {settings.aspectRatio} · {settings.fps}fps ·{' '}
                  {settings.isRtl ? `RTL (${settings.arabicFont})` : 'LTR'}
                </span>
                {geminiFileName && (
                  <button
                    type="button"
                    onClick={onCloseProject}
                    className="text-red-300 hover:underline cursor-pointer"
                  >
                    Close Project &amp; Delete Upload
                  </button>
                )}
              </div>
            </div>
          </div>
        </div>

        {/* Developer Test Mode: Mock Gemini & Simulate Limit Injector */}
        <div className="bg-[#13161D] border border-white/10 rounded-xl p-5 space-y-3">
          <div className="flex items-center justify-between gap-4 flex-wrap">
            <div className="flex items-center gap-2">
              <Bug className="w-4 h-4 text-teal-400" />
              <h2 className="text-sm font-semibold text-slate-100">
                Developer Test Mode (Zero-Quota Failover &amp; Split Testing)
              </h2>
            </div>

            <label className="inline-flex items-center gap-2.5 px-3 py-1.5 rounded-lg bg-[#0B0D11] border border-white/10 text-xs cursor-pointer">
              <input
                type="checkbox"
                checked={devTest.mockGemini}
                onChange={(e) => onToggleMockGemini(e.target.checked)}
                className="accent-teal-500 w-4 h-4"
              />
              <span className="font-medium text-slate-200">
                Mock Gemini (returns canned EDL without burning quota)
              </span>
            </label>
          </div>

          <div className="flex items-center justify-between gap-3 flex-wrap pt-2 border-t border-white/10">
            <div className="flex items-center gap-2 flex-wrap">
              <span className="text-xs text-slate-400 font-medium">Simulate Limit on Next Request:</span>
              <label className="inline-flex items-center gap-1 text-[11px] font-mono text-slate-300 bg-[#0B0D11] border border-white/10 rounded px-2 py-1">
                <span>retryDelay(s)</span>
                <input
                  type="number"
                  min={1}
                  max={120}
                  value={simRetryDelaySec}
                  onChange={(e) => setSimRetryDelaySec(Math.max(1, Number(e.target.value)))}
                  className="w-12 bg-transparent text-amber-300 focus:outline-none"
                />
              </label>

              <button
                type="button"
                onClick={() => onQueueSimulatedFault('per_minute_429', simRetryDelaySec)}
                className="px-2.5 py-1 rounded text-xs font-mono bg-amber-500/15 border border-amber-500/35 text-amber-300 hover:bg-amber-500/25 cursor-pointer"
              >
                + Per-Minute 429
              </button>
              <button
                type="button"
                onClick={() => onQueueSimulatedFault('per_day_429')}
                className="px-2.5 py-1 rounded text-xs font-mono bg-red-500/15 border border-red-500/35 text-red-300 hover:bg-red-500/25 cursor-pointer"
              >
                + Per-Day 429
              </button>
              <button
                type="button"
                onClick={() => onQueueSimulatedFault('service_503')}
                className="px-2.5 py-1 rounded text-xs font-mono bg-[#0B0D11] border border-white/15 text-slate-200 hover:border-amber-400 cursor-pointer"
              >
                + 503
              </button>
              <button
                type="button"
                onClick={() => onQueueSimulatedFault('not_found_404')}
                className="px-2.5 py-1 rounded text-xs font-mono bg-[#0B0D11] border border-white/15 text-slate-200 hover:border-red-400 cursor-pointer"
              >
                + 404
              </button>
              <button
                type="button"
                onClick={() => onQueueSimulatedFault('max_tokens')}
                className="px-2.5 py-1 rounded text-xs font-mono bg-teal-500/15 border border-teal-500/35 text-teal-300 hover:bg-teal-500/25 cursor-pointer"
              >
                + MAX_TOKENS (Split)
              </button>
            </div>

            {devTest.simulatedFaultQueue.length > 0 && (
              <div className="flex items-center gap-2 text-xs font-mono">
                <span className="text-amber-300">
                  Queued ({devTest.simulatedFaultQueue.length}):{' '}
                  {devTest.simulatedFaultQueue.map((f) => f.kind).join(' → ')}
                </span>
                <button
                  type="button"
                  onClick={onClearSimulatedFaults}
                  className="text-slate-400 hover:text-slate-200 underline cursor-pointer"
                >
                  Clear
                </button>
              </div>
            )}
          </div>
        </div>

        {/* Chunk Provenance & Fallback Quality Panel */}
        {completedChunks.length > 0 && (
          <div className="bg-[#13161D] border border-white/10 rounded-xl p-5 space-y-3">
            <div className="flex items-center justify-between gap-3 flex-wrap">
              <div>
                <h2 className="text-sm font-semibold text-slate-100">
                  Analyzed Chunk Provenance ({completedChunks.length} chunk(s))
                </h2>
                <p className="text-xs text-slate-400">
                  Tracks which provider and model generated each chunk; fallback chunks are marked for optional primary re-run.
                </p>
              </div>
              {divergence.fallbackChunkIndexes.length > 0 && (
                <button
                  type="button"
                  disabled={!isPrimaryReady || isRunning}
                  onClick={onRerunFallbackChunks}
                  className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg text-xs font-semibold bg-amber-500 text-slate-950 hover:bg-amber-400 disabled:opacity-40 cursor-pointer"
                >
                  <RefreshCw className="w-3.5 h-3.5" />
                  Re-run fallback chunks with primary model ({divergence.fallbackChunkIndexes.length})
                </button>
              )}
            </div>

            {divergence.hasDivergence && divergence.message && (
              <div className="flex items-start gap-2 text-xs text-amber-200 bg-amber-500/10 border border-amber-500/30 rounded-lg px-3 py-2">
                <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5 text-amber-400" />
                <span>{divergence.message}</span>
              </div>
            )}

            <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 lg:grid-cols-4 gap-2.5">
              {completedChunks.map((ch) => (
                <div
                  key={ch.provenance.chunkIndex}
                  className="bg-[#0B0D11] border border-white/10 rounded-lg px-3 py-2 text-xs space-y-1"
                >
                  <div className="flex items-center justify-between gap-2 font-mono">
                    <span className="text-slate-200 font-semibold">
                      Chunk #{ch.provenance.chunkIndex + 1}
                    </span>
                    {ch.provenance.isFallback ? (
                      <span className="px-1.5 py-0.5 rounded bg-amber-500/15 border border-amber-500/40 text-amber-300 text-[10px]">
                        fallback
                      </span>
                    ) : (
                      <span className="px-1.5 py-0.5 rounded bg-teal-500/15 border border-teal-500/30 text-teal-300 text-[10px]">
                        primary
                      </span>
                    )}
                  </div>
                  <div className="text-[11px] font-mono text-slate-400">
                    {ch.provenance.start.toFixed(0)}s–{ch.provenance.end.toFixed(0)}s ·{' '}
                    {ch.provenance.model}
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}

        {/* Settings Grid + Right Column (Budget Estimator & Free Stack) */}
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
          {/* Core Video & Language Settings */}
          <div className="lg:col-span-8 bg-[#13161D] border border-white/10 rounded-xl p-5 space-y-5">
            <div className="flex items-center justify-between border-b border-white/10 pb-3">
              <h2 className="text-base font-semibold text-slate-100">
                Project, Language &amp; Export Settings
              </h2>
              <span className="text-xs text-slate-400 font-mono">
                language: {settings.language} · isRtl: {String(settings.isRtl)}
              </span>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 gap-4">
              <label className="block">
                <span className="block text-xs font-medium text-slate-300 mb-1.5">Project Name</span>
                <input
                  type="text"
                  dir="auto"
                  value={settings.projectName}
                  onChange={(e) => onUpdateSettings({ projectName: e.target.value })}
                  className="w-full px-3 py-2 rounded-lg bg-[#0B0D11] border border-white/10 text-sm text-slate-100 focus:outline-none focus:border-amber-500"
                />
              </label>

              <label className="block">
                <span className="block text-xs font-medium text-slate-300 mb-1.5">Video Type</span>
                <select
                  value={settings.videoType}
                  onChange={(e) => onUpdateSettings({ videoType: e.target.value as VideoType })}
                  className="w-full px-3 py-2 rounded-lg bg-[#0B0D11] border border-white/10 text-sm text-slate-100 focus:outline-none focus:border-amber-500"
                >
                  <option value="vlog">YouTube Vlog</option>
                  <option value="tutorial">Tutorial</option>
                  <option value="podcast">Podcast</option>
                  <option value="short_form">Short-Form / Reels / TikTok</option>
                  <option value="ad">Ad / Promo</option>
                  <option value="gaming">Gaming</option>
                </select>
              </label>

              <label className="block">
                <span className="block text-xs font-medium text-slate-300 mb-1.5">Editing Style</span>
                <select
                  value={settings.editingStyle}
                  onChange={(e) =>
                    onUpdateSettings({ editingStyle: e.target.value as EditingStyle })
                  }
                  className="w-full px-3 py-2 rounded-lg bg-[#0B0D11] border border-white/10 text-sm text-slate-100 focus:outline-none focus:border-amber-500"
                >
                  <option value="fast_paced">Fast-Paced</option>
                  <option value="cinematic">Cinematic</option>
                  <option value="minimal">Minimal</option>
                  <option value="hype">Hype / Meme</option>
                </select>
              </label>

              <label className="block">
                <span className="block text-xs font-medium text-slate-300 mb-1.5">Aspect Ratio</span>
                <select
                  value={settings.aspectRatio}
                  onChange={(e) => onUpdateSettings({ aspectRatio: e.target.value as AspectRatio })}
                  className="w-full px-3 py-2 rounded-lg bg-[#0B0D11] border border-white/10 text-sm text-slate-100 focus:outline-none focus:border-amber-500"
                >
                  <option value="16:9">16:9 Landscape (1920x1080)</option>
                  <option value="9:16">9:16 Vertical (1080x1920)</option>
                  <option value="1:1">1:1 Square (1080x1080)</option>
                </select>
              </label>

              <label className="block">
                <span className="block text-xs font-medium text-slate-300 mb-1.5">Target FPS</span>
                <select
                  value={settings.fps}
                  onChange={(e) =>
                    onUpdateSettings({ fps: Number(e.target.value) as TargetFps })
                  }
                  className="w-full px-3 py-2 rounded-lg bg-[#0B0D11] border border-white/10 text-sm text-slate-100 focus:outline-none focus:border-amber-500"
                >
                  <option value={24}>24 fps</option>
                  <option value={30}>30 fps</option>
                  <option value={60}>60 fps</option>
                </select>
              </label>

              <label className="block">
                <span className="block text-xs font-medium text-slate-300 mb-1.5">Subtitle Style</span>
                <select
                  value={settings.subtitleStyle}
                  onChange={(e) =>
                    onUpdateSettings({ subtitleStyle: e.target.value as SubtitleStyle })
                  }
                  className="w-full px-3 py-2 rounded-lg bg-[#0B0D11] border border-white/10 text-sm text-slate-100 focus:outline-none focus:border-amber-500"
                >
                  <option value="karaoke">Karaoke Word-by-Word</option>
                  <option value="classic_bottom">Classic Bottom</option>
                  <option value="bold_center">Bold Center</option>
                </select>
              </label>
            </div>

            {/* Language & RTL Section */}
            <div className="pt-4 border-t border-white/10 space-y-4">
              <div className="flex items-center gap-2 text-sm font-semibold text-slate-100">
                <Languages className="w-4 h-4 text-teal-400" />
                <span>Language, Arabic Fonts &amp; RTL Configuration</span>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 gap-4">
                <label className="block">
                  <span className="block text-xs font-medium text-slate-300 mb-1.5">
                    Subtitle Language
                  </span>
                  <select
                    value={settings.subtitleLanguageOption}
                    onChange={(e) =>
                      handleSubtitleLanguageChange(e.target.value as SubtitleLanguageOption)
                    }
                    className="w-full px-3 py-2 rounded-lg bg-[#0B0D11] border border-white/10 text-sm text-slate-100 focus:outline-none focus:border-amber-500"
                  >
                    <option value="auto">Auto-detect</option>
                    <option value="ar-EG">Arabic (Egyptian)</option>
                    <option value="ar-MSA">Arabic (Modern Standard)</option>
                    <option value="en">English</option>
                    <option value="other">Other</option>
                  </select>
                </label>

                <label className="block">
                  <span className="block text-xs font-medium text-slate-300 mb-1.5">
                    Arabic Subtitle Font
                  </span>
                  <select
                    value={settings.arabicFont}
                    onChange={(e) =>
                      onUpdateSettings({ arabicFont: e.target.value as ArabicFontOption })
                    }
                    className="w-full px-3 py-2 rounded-lg bg-[#0B0D11] border border-white/10 text-sm text-slate-100 focus:outline-none focus:border-amber-500"
                  >
                    <option value="Cairo">Cairo (Default · Arabic subset)</option>
                    <option value="Tajawal">Tajawal (Arabic subset)</option>
                    <option value="NotoNaskhArabic">Noto Naskh Arabic (Arabic subset)</option>
                    <option value="system">System Arabic Fallback</option>
                  </select>
                </label>

                <div className="flex flex-col justify-end">
                  <label className="flex items-center justify-between gap-3 px-3 py-2 rounded-lg bg-[#0B0D11] border border-white/10 cursor-pointer">
                    <span className="text-xs font-medium text-slate-200">
                      RTL Layout (<code>isRtl</code>)
                    </span>
                    <input
                      type="checkbox"
                      checked={settings.isRtl}
                      onChange={(e) => onUpdateSettings({ isRtl: e.target.checked })}
                      className="accent-teal-500 w-4 h-4"
                    />
                  </label>
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <label className="block">
                  <span className="block text-xs font-medium text-slate-300 mb-1.5">
                    Whisper Language (Stage 3 Ready)
                  </span>
                  <input
                    type="text"
                    value={settings.whisperLanguage}
                    onChange={(e) => onUpdateSettings({ whisperLanguage: e.target.value })}
                    placeholder="e.g. arabic, english"
                    className="w-full px-3 py-2 rounded-lg bg-[#0B0D11] border border-white/10 text-sm font-mono text-slate-100 focus:outline-none focus:border-amber-500"
                  />
                </label>

                <label className="block">
                  <span className="block text-xs font-medium text-slate-300 mb-1.5">
                    Target Remotion Version (Pinned in Export)
                  </span>
                  <input
                    type="text"
                    value={settings.remotionVersion}
                    onChange={(e) => onUpdateSettings({ remotionVersion: e.target.value })}
                    placeholder="4.0.547"
                    className={`w-full px-3 py-2 rounded-lg bg-[#0B0D11] border text-sm font-mono text-slate-100 focus:outline-none ${
                      remotionValid
                        ? 'border-white/10 focus:border-amber-500'
                        : 'border-red-500/70 focus:border-red-400'
                    }`}
                  />
                  <div className="mt-1.5 flex items-center justify-between gap-2 text-xs">
                    <span className="text-slate-400">
                      Check the latest with: <code className="text-teal-300">npm view remotion version</code>
                    </span>
                    {!remotionValid && (
                      <span className="text-red-400 font-medium">Must match 4.x.y</span>
                    )}
                  </div>
                </label>
              </div>
            </div>

            {/* Enabled Modules & Instructions */}
            <div className="pt-4 border-t border-white/10 space-y-4">
              <div className="text-xs font-medium text-slate-300">Active Pipeline Modules</div>
              <div className="grid grid-cols-2 sm:grid-cols-5 gap-2.5">
                {(
                  [
                    ['autoCuts', 'Auto-Cuts'],
                    ['subtitles', 'Subtitles'],
                    ['vfx', 'VFX'],
                    ['sfx', 'SFX'],
                    ['motionGraphics', 'Motion Graphics'],
                  ] as const
                ).map(([key, label]) => (
                  <label
                    key={key}
                    className="flex items-center gap-2 px-3 py-2 rounded-lg bg-[#0B0D11] border border-white/10 text-xs text-slate-200 cursor-pointer hover:border-white/20"
                  >
                    <input
                      type="checkbox"
                      checked={settings.modules[key]}
                      onChange={(e) =>
                        onUpdateSettings({
                          modules: { ...settings.modules, [key]: e.target.checked },
                        })
                      }
                      className="accent-amber-500 w-3.5 h-3.5"
                    />
                    <span className="whitespace-nowrap">{label}</span>
                  </label>
                ))}
              </div>

              <label className="block">
                <span className="block text-xs font-medium text-slate-300 mb-1.5">
                  Editing Instructions (Optional)
                </span>
                <textarea
                  rows={2}
                  dir="auto"
                  value={settings.customInstructions}
                  onChange={(e) => onUpdateSettings({ customInstructions: e.target.value })}
                  placeholder="e.g. Remove silences longer than 0.7s, keep the jokes, never split Arabic conjunctions..."
                  className="w-full px-3 py-2 rounded-lg bg-[#0B0D11] border border-white/10 text-sm text-slate-100 focus:outline-none focus:border-amber-500"
                />
              </label>
            </div>
          </div>

          {/* Right Column: Budget Estimator + Free Stack */}
          <div className="lg:col-span-4 space-y-6">
            <BudgetEstimatorCard
              videoDuration={videoDuration}
              analysisMode="video"
              pool={pool}
              quotaMap={quotaMap}
            />

            <div className="bg-[#13161D] border border-white/10 rounded-xl p-5 space-y-3.5">
              <div className="flex items-center gap-2 text-sm font-semibold text-slate-100">
                <ShieldAlert className="w-4 h-4 text-amber-400" />
                <span>Free Stack &amp; Licensing</span>
              </div>

              <ul className="space-y-2.5 text-xs text-slate-300 leading-relaxed">
                <li className="flex items-start gap-2">
                  <CheckCircle2 className="w-3.5 h-3.5 text-teal-400 shrink-0 mt-0.5" />
                  <span>
                    <strong className="text-slate-100">Remotion Free License:</strong> Free for individuals and teams up to 3 people. Renders locally via Node + FFmpeg.
                  </span>
                </li>
                <li className="flex items-start gap-2">
                  <CheckCircle2 className="w-3.5 h-3.5 text-teal-400 shrink-0 mt-0.5" />
                  <span>
                    <strong className="text-slate-100">Gemini API Free Tier:</strong> Uses <code className="font-mono">MEDIA_RESOLUTION_LOW</code>, free <code className="font-mono">countTokens</code> pre-flight checks, and automatic Flash → Flash-Lite failover.
                  </span>
                </li>
                <li className="flex items-start gap-2 text-amber-300">
                  <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
                  <span>
                    <strong>Do not enable billing</strong> on your Google Cloud project to stay strictly within the free tier.
                  </span>
                </li>
              </ul>

              <div className="pt-3 border-t border-white/10 text-xs text-slate-400 leading-relaxed">
                Privacy notice: Free-tier Gemini and free external providers may use prompts and media to improve their models.
              </div>
            </div>
          </div>
        </div>

        {/* Model Pool Panel */}
        <ModelPoolPanel
          discoveredModels={discoveredModels}
          hasGeminiKey={hasGeminiKey}
          discoveryLoading={discoveryLoading}
          discoveryError={discoveryError}
          onRefreshModels={onRefreshModels}
          pool={pool}
          onUpdatePool={onUpdatePool}
          onResetDefaults={onResetDefaults}
          quotaMap={quotaMap}
          onUpdateQuotaMap={onUpdateQuotaMap}
          events={events}
          onClearEvents={onClearEvents}
        />

        {/* Prompt Tuner UI */}
        <div className="bg-[#13161D] border border-white/10 rounded-xl p-5 space-y-4">
          <div className="flex items-center justify-between flex-wrap gap-3">
            <div>
              <h2 className="text-sm font-semibold text-slate-100">
                Prompt Tuner
              </h2>
              <p className="text-xs text-slate-400">
                Edit all Gemini prompt templates used for video chunk analysis, text analysis, and patch refinement.
              </p>
            </div>

            <div className="flex items-center gap-2">
              <div className="flex items-center gap-1 p-1 bg-[#0B0D11] rounded-lg border border-white/10">
                {(
                  [
                    ['video', 'Video Chunk'],
                    ['transcript', 'Text Analysis'],
                    ['patch', 'Patch Refine'],
                  ] as const
                ).map(([tab, label]) => (
                  <button
                    key={tab}
                    type="button"
                    onClick={() => setActivePromptTab(tab)}
                    className={`px-3 py-1.5 rounded-md text-xs font-medium transition-colors whitespace-nowrap cursor-pointer ${
                      activePromptTab === tab
                        ? 'bg-[#1A1E28] text-amber-400'
                        : 'text-slate-400 hover:text-slate-200'
                    }`}
                  >
                    {label}
                  </button>
                ))}
              </div>

              <button
                type="button"
                onClick={() =>
                  onUpdatePrompts({
                    videoChunk: DEFAULT_VIDEO_CHUNK_PROMPT,
                    transcriptOnly: DEFAULT_TRANSCRIPT_ONLY_PROMPT,
                    patchRefine: DEFAULT_PATCH_REFINE_PROMPT,
                  })
                }
                className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg text-xs text-slate-300 border border-white/10 hover:bg-white/5 whitespace-nowrap cursor-pointer"
              >
                <RotateCcw className="w-3.5 h-3.5" />
                Reset Prompts
              </button>
            </div>
          </div>

          <textarea
            rows={8}
            value={
              activePromptTab === 'video'
                ? prompts.videoChunk
                : activePromptTab === 'transcript'
                  ? prompts.transcriptOnly
                  : prompts.patchRefine
            }
            onChange={(e) => {
              const val = e.target.value;
              if (activePromptTab === 'video') {
                onUpdatePrompts({ ...prompts, videoChunk: val });
              } else if (activePromptTab === 'transcript') {
                onUpdatePrompts({ ...prompts, transcriptOnly: val });
              } else {
                onUpdatePrompts({ ...prompts, patchRefine: val });
              }
            }}
            className="w-full px-3.5 py-3 rounded-lg bg-[#0B0D11] border border-white/10 text-xs font-mono text-slate-200 leading-relaxed focus:outline-none focus:border-amber-500"
          />
        </div>
      </div>
    </div>
  );
};
