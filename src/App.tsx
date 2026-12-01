import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { CodeExportView } from './components/CodeExportView';
import { SetupWorkspace, type PipelineUiStatus } from './components/SetupWorkspace';
import { TimelineEditor } from './components/TimelineEditor';
import { TopBar, type PipelineStageStep, type StudioView } from './components/TopBar';
import { SAMPLE_PROJECTS } from './data/sampleProjects';
import {
  DEFAULT_PATCH_REFINE_PROMPT,
  DEFAULT_TRANSCRIPT_ONLY_PROMPT,
  DEFAULT_VIDEO_CHUNK_PROMPT,
} from './prompts/edlPrompts';
import type { EditDecisionList, LevelEnvelope, ProjectSettings, SilenceSettings } from './types/edl';
import type {
  CompletedChunkRecord,
  DeveloperTestConfig,
  DiscoveredGeminiModel,
  ModelPoolConfig,
  PoolEventLogItem,
  QuotaRecord,
  SimulatedFaultKind,
  StoredProjectRecord,
} from './types/modelPool';
import {
  MOCK_DISCOVERED_MODELS,
  checkGeminiFileActive,
  deleteGeminiFile,
  runChunkedAnalysisPipeline,
  sweepOrphanGeminiFiles,
  uploadVideoToGeminiFilesApi,
} from './utils/analysisPipeline';
import { mergeAndPostProcessEdl } from './utils/edlValidation';
import {
  deleteProjectEnvelope,
  loadAllProjects,
  loadModelPoolConfig,
  loadPoolEvents,
  loadProjectEnvelope,
  loadQuotaMap,
  saveModelPoolConfig,
  savePoolEvents,
  saveProjectEnvelope,
  saveProjectRecord,
  saveQuotaMap,
} from './utils/indexedDbStore';
import {
  buildDefaultPoolFromDiscovered,
  detectQualityDivergence,
  refreshQuotaMap,
} from './utils/quotaTracker';
import { downloadRemotionProjectZip, generateRemotionProject } from './utils/remotionGenerator';
import {
  DEFAULT_SILENCE_SETTINGS,
  generateSyntheticEnvelopeForProject,
  mergeAudioAndAiCuts,
  refineBoundaries,
} from './utils/silenceEngine';
import { computeTimelineMapping, isValidRemotionVersion } from './utils/time';

const EMPTY_POOL: ModelPoolConfig = {
  chains: { videoAnalysis: [], textAnalysis: [], chatRefine: [] },
  customProviders: [],
  updatedAt: 0,
};

export default function App() {
  const initialSample = SAMPLE_PROJECTS.en;

  const [projectId, setProjectId] = useState<string>(() => `proj-${Date.now()}`);
  const [activeView, setActiveView] = useState<StudioView>('setup');
  const [settings, setSettings] = useState<ProjectSettings>(initialSample.settings);
  const [edl, setEdl] = useState<EditDecisionList>(initialSample.edl);
  const [videoDuration, setVideoDuration] = useState<number>(initialSample.durationSeconds);
  const [videoUrl, setVideoUrl] = useState<string | null>(null);
  const [videoFile, setVideoFile] = useState<File | null>(null);
  const [videoFileName, setVideoFileName] = useState<string | null>(null);
  const [envelope, setEnvelope] = useState<LevelEnvelope | null>(() =>
    generateSyntheticEnvelopeForProject(initialSample.edl, initialSample.durationSeconds)
  );
  const envelopeRef = useRef<LevelEnvelope | null>(envelope);
  envelopeRef.current = envelope;

  const [geminiFileName, setGeminiFileName] = useState<string | undefined>(undefined);
  const [geminiFileUri, setGeminiFileUri] = useState<string | undefined>(undefined);
  const [geminiFileMimeType, setGeminiFileMimeType] = useState<string | undefined>(undefined);
  const [geminiUploadedAt, setGeminiUploadedAt] = useState<number | undefined>(undefined);
  const [completedChunks, setCompletedChunks] = useState<CompletedChunkRecord[]>([]);
  const [savedResumeProject, setSavedResumeProject] = useState<StoredProjectRecord | null>(null);
  const [needsResumeVideoRebind, setNeedsResumeVideoRebind] = useState(false);
  const [expectedResumeDuration, setExpectedResumeDuration] = useState<number | null>(null);
  const [durationMismatchWarning, setDurationMismatchWarning] = useState<string | null>(null);

  const [prompts, setPrompts] = useState({
    videoChunk: DEFAULT_VIDEO_CHUNK_PROMPT,
    transcriptOnly: DEFAULT_TRANSCRIPT_ONLY_PROMPT,
    patchRefine: DEFAULT_PATCH_REFINE_PROMPT,
  });

  // Model Pool & Discovery State
  const [discoveredModels, setDiscoveredModels] = useState<DiscoveredGeminiModel[]>([]);
  const [hasGeminiKey, setHasGeminiKey] = useState<boolean>(true);
  const [discoveryLoading, setDiscoveryLoading] = useState<boolean>(false);
  const [discoveryError, setDiscoveryError] = useState<string | null>(null);
  const [pool, setPool] = useState<ModelPoolConfig>(EMPTY_POOL);
  const [quotaMap, setQuotaMapState] = useState<Record<string, QuotaRecord>>({});
  const quotaMapRef = useRef<Record<string, QuotaRecord>>({});
  const [events, setEvents] = useState<PoolEventLogItem[]>([]);
  const [pipelineStatus, setPipelineStatus] = useState<PipelineUiStatus>({
    phase: 'idle',
    message: '',
  });
  const abortRef = useRef<AbortController | null>(null);

  // Developer Test Mode (Mock Gemini + Simulate Limit)
  const [devTest, setDevTest] = useState<DeveloperTestConfig>({
    mockGemini: false,
    simulatedFaultQueue: [],
  });
  const devTestRef = useRef<DeveloperTestConfig>(devTest);
  devTestRef.current = devTest;

  const setQuotaMap = useCallback((next: Record<string, QuotaRecord>) => {
    quotaMapRef.current = next;
    setQuotaMapState(next);
    void saveQuotaMap(next);
  }, []);

  const appendEvent = useCallback((item: Omit<PoolEventLogItem, 'id' | 'timestamp'>) => {
    const newItem: PoolEventLogItem = {
      ...item,
      id: `ev-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      timestamp: Date.now(),
    };
    setEvents((prev) => {
      const next = [newItem, ...prev].slice(0, 150);
      void savePoolEvents(next);
      return next;
    });
  }, []);

  const discoverModels = useCallback(
    async (savedPoolOverride?: ModelPoolConfig | null, allowMockFallback = false) => {
      setDiscoveryLoading(true);
      setDiscoveryError(null);
      try {
        const resp = await fetch('/api/models');
        const data = (await resp.json()) as {
          hasGeminiKey?: boolean;
          models?: DiscoveredGeminiModel[];
          error?: { message?: string };
        };

        setHasGeminiKey(data.hasGeminiKey !== false);
        const list =
          resp.ok && Array.isArray(data.models) && data.models.length > 0
            ? data.models
            : allowMockFallback || devTestRef.current.mockGemini
              ? MOCK_DISCOVERED_MODELS
              : null;

        if (!list) {
          setDiscoveryError(
            data.error?.message || `Model discovery returned HTTP ${resp.status}.`
          );
          return;
        }

        setDiscoveredModels(list);
        const targetPool = savedPoolOverride ?? pool;
        const hasConfiguredEntries =
          targetPool.chains.videoAnalysis.length > 0 ||
          targetPool.chains.textAnalysis.length > 0 ||
          targetPool.chains.chatRefine.length > 0;

        if (!hasConfiguredEntries && list.length > 0) {
          const suggested = buildDefaultPoolFromDiscovered(list);
          suggested.customProviders = targetPool.customProviders ?? [];
          setPool(suggested);
          await saveModelPoolConfig(suggested);
          if (suggested.chains.videoAnalysis[0]) {
            setSettings((prev) => ({
              ...prev,
              model: suggested.chains.videoAnalysis[0].model,
            }));
          }
          appendEvent({
            level: 'info',
            message: `Discovered ${list.length} Gemini model(s). Auto-suggested ${suggested.chains.videoAnalysis[0]?.model ?? 'Flash'} primary + ${suggested.chains.videoAnalysis[1]?.model ?? 'Flash-Lite'} fallback.`,
          });
        }
      } catch (err) {
        if (allowMockFallback || devTestRef.current.mockGemini) {
          setDiscoveredModels(MOCK_DISCOVERED_MODELS);
        } else {
          setDiscoveryError(
            err instanceof Error ? err.message : 'Failed to reach /api/models.'
          );
        }
      } finally {
        setDiscoveryLoading(false);
      }
    },
    [appendEvent, pool]
  );

  // Startup hydration from IndexedDB + orphan sweep + Gemini model discovery
  useEffect(() => {
    let mounted = true;
    (async () => {
      const [loadedPool, loadedQuota, loadedEvents, storedProjects] = await Promise.all([
        loadModelPoolConfig(),
        loadQuotaMap(),
        loadPoolEvents(),
        loadAllProjects(),
      ]);
      if (!mounted) return;

      const refreshed = refreshQuotaMap(loadedQuota, Date.now());
      quotaMapRef.current = refreshed;
      setQuotaMapState(refreshed);
      setEvents(loadedEvents);
      if (loadedPool) {
        setPool(loadedPool);
      }

      // Sweep orphan Gemini files ONLY from closed/exported projects or >24h old
      const cleanedCount = await sweepOrphanGeminiFiles(storedProjects, saveProjectRecord);
      if (cleanedCount > 0) {
        appendEvent({
          level: 'info',
          message: `Orphan sweep deleted ${cleanedCount} expired/closed Gemini Files API upload(s).`,
        });
      }

      const resumable = storedProjects.find(
        (p) =>
          (p.status === 'active' ||
            p.status === 'paused_exhausted' ||
            p.status === 'stopped_auth_error') &&
          p.completedChunks.length > 0
      );
      if (resumable) {
        setSavedResumeProject(resumable);
      }

      await discoverModels(loadedPool);
    })();
    return () => {
      mounted = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    const handleUnhandledRejection = (event: PromiseRejectionEvent) => {
      const reason = event.reason;
      const msg =
        reason instanceof Error
          ? reason.message
          : typeof reason === 'string'
            ? reason
            : '';
      if (msg.includes('WebSocket closed without opened')) {
        event.preventDefault();
      }
    };
    window.addEventListener('unhandledrejection', handleUnhandledRejection);
    return () => {
      window.removeEventListener('unhandledrejection', handleUnhandledRejection);
    };
  }, []);

  useEffect(() => {
    return () => {
      if (videoUrl) {
        URL.revokeObjectURL(videoUrl);
      }
    };
  }, [videoUrl]);

  const mapping = useMemo(
    () => computeTimelineMapping(videoDuration, edl.cuts, settings.fps),
    [videoDuration, edl.cuts, settings.fps]
  );

  const canExport = isValidRemotionVersion(settings.remotionVersion);

  const pipelineStage: PipelineStageStep = useMemo(() => {
    if (activeView === 'export') return 'generating';
    if (activeView === 'timeline') return 'planning';
    if (
      pipelineStatus.phase === 'counting' ||
      pipelineStatus.phase === 'analyzing' ||
      pipelineStatus.phase === 'waiting_cooldown'
    ) {
      return 'analyzing';
    }
    return 'uploading';
  }, [activeView, pipelineStatus.phase]);

  const persistActiveProject = useCallback(
    async (overrides?: Partial<StoredProjectRecord>) => {
      const rec: StoredProjectRecord = {
        id: projectId,
        status: overrides?.status ?? 'active',
        analysisMode: 'video',
        settings: overrides?.settings ?? settings,
        videoDuration: overrides?.videoDuration ?? videoDuration,
        videoFileName: overrides?.videoFileName ?? videoFileName,
        geminiFileName: overrides?.geminiFileName ?? geminiFileName,
        geminiFileUri: overrides?.geminiFileUri ?? geminiFileUri,
        geminiFileMimeType: overrides?.geminiFileMimeType ?? geminiFileMimeType,
        geminiUploadedAt: overrides?.geminiUploadedAt ?? geminiUploadedAt,
        fileHandle: overrides?.fileHandle,
        completedChunks: overrides?.completedChunks ?? completedChunks,
        edl: overrides?.edl ?? edl,
        updatedAt: Date.now(),
      };
      await saveProjectRecord(rec);
    },
    [
      completedChunks,
      edl,
      geminiFileMimeType,
      geminiFileName,
      geminiFileUri,
      geminiUploadedAt,
      projectId,
      settings,
      videoDuration,
      videoFileName,
    ]
  );

  const handleUpdatePool = (next: ModelPoolConfig) => {
    setPool(next);
    void saveModelPoolConfig(next);
    const primary = next.chains.videoAnalysis[0]?.model;
    if (primary) {
      setSettings((prev) => ({ ...prev, model: primary }));
    }
  };

  const handleResetDefaults = () => {
    const source = discoveredModels.length > 0 ? discoveredModels : MOCK_DISCOVERED_MODELS;
    const suggested = buildDefaultPoolFromDiscovered(source);
    suggested.customProviders = pool.customProviders;
    handleUpdatePool(suggested);
    appendEvent({
      level: 'info',
      message: 'Reset Model Pool chains to discovered Flash primary + Flash-Lite fallback.',
    });
  };

  const handleUpdateSettings = (patch: Partial<ProjectSettings>) => {
    setSettings((prev) => ({ ...prev, ...patch }));
  };

  const handleUpdateSilenceSettings = (patch: Partial<SilenceSettings>) => {
    setSettings((prev) => ({
      ...prev,
      silenceSettings: {
        ...(prev.silenceSettings ?? DEFAULT_SILENCE_SETTINGS),
        ...patch,
      },
    }));
  };

  const handleSetEnvelope = useCallback(
    (next: LevelEnvelope) => {
      setEnvelope(next);
      void saveProjectEnvelope(projectId, next);
    },
    [projectId]
  );

  const handleResetSyntheticEnvelope = useCallback(() => {
    const synth = generateSyntheticEnvelopeForProject(edl, videoDuration);
    setEnvelope(synth);
    void saveProjectEnvelope(projectId, synth);
  }, [edl, projectId, videoDuration]);

  const handleLoadSample = (key: 'en' | 'ar') => {
    const sample = SAMPLE_PROJECTS[key];
    const nextId = `sample-${key}-${Date.now()}`;
    setProjectId(nextId);
    setCompletedChunks([]);
    setGeminiFileName(undefined);
    setGeminiFileUri(undefined);
    setGeminiFileMimeType(undefined);
    setGeminiUploadedAt(undefined);
    setNeedsResumeVideoRebind(false);
    setExpectedResumeDuration(null);
    setDurationMismatchWarning(null);
    setSettings((prev) => ({
      ...sample.settings,
      model: pool.chains.videoAnalysis[0]?.model || sample.settings.model,
      remotionVersion: isValidRemotionVersion(prev.remotionVersion)
        ? prev.remotionVersion
        : sample.settings.remotionVersion,
    }));
    setEdl(sample.edl);
    setVideoDuration(sample.durationSeconds);
    const synth = generateSyntheticEnvelopeForProject(sample.edl, sample.durationSeconds);
    setEnvelope(synth);
    void saveProjectEnvelope(nextId, synth);
  };

  const handleVideoSelected = (
    file: File,
    objectUrl: string,
    duration: number,
    fileHandle?: unknown
  ) => {
    if (
      expectedResumeDuration !== null &&
      Math.abs(duration - expectedResumeDuration) > 2.5
    ) {
      URL.revokeObjectURL(objectUrl);
      setDurationMismatchWarning(
        `Duration mismatch: selected "${file.name}" is ${duration.toFixed(1)}s, but the saved project expects ${expectedResumeDuration.toFixed(1)}s. Please re-select the original video.`
      );
      return;
    }

    setDurationMismatchWarning(null);
    setNeedsResumeVideoRebind(false);
    setExpectedResumeDuration(null);

    if (videoUrl) {
      URL.revokeObjectURL(videoUrl);
    }
    setVideoUrl(objectUrl);
    setVideoFile(file);
    setVideoFileName(file.name);
    setVideoDuration(duration);
    setSettings((prev) => ({ ...prev, videoFileName: file.name }));

    if (file.name !== videoFileName && expectedResumeDuration === null) {
      setGeminiFileName(undefined);
      setGeminiFileUri(undefined);
      setGeminiFileMimeType(undefined);
      setGeminiUploadedAt(undefined);
      setCompletedChunks([]);
      const synth = generateSyntheticEnvelopeForProject(edl, duration);
      setEnvelope(synth);
      void saveProjectEnvelope(projectId, synth);
    } else if (fileHandle) {
      void persistActiveProject({ fileHandle });
    }
  };

  const handleResumeSavedProject = async () => {
    if (!savedResumeProject) return;
    setProjectId(savedResumeProject.id);
    setSettings(savedResumeProject.settings);
    setVideoDuration(savedResumeProject.videoDuration);
    setVideoFileName(savedResumeProject.videoFileName);
    setGeminiFileName(savedResumeProject.geminiFileName);
    setGeminiFileUri(savedResumeProject.geminiFileUri);
    setGeminiFileMimeType(savedResumeProject.geminiFileMimeType);
    setGeminiUploadedAt(savedResumeProject.geminiUploadedAt);
    setCompletedChunks(savedResumeProject.completedChunks);
    setEdl(savedResumeProject.edl);
    setSavedResumeProject(null);

    const savedEnv = await loadProjectEnvelope(savedResumeProject.id);
    setEnvelope(
      savedEnv ??
        generateSyntheticEnvelopeForProject(
          savedResumeProject.edl,
          savedResumeProject.videoDuration
        )
    );

    // Attempt persisted FileSystemFileHandle restore inside try/catch, else prompt re-selection
    let rebound = false;
    const handle = savedResumeProject.fileHandle as
      | { getFile?: () => Promise<File>; requestPermission?: (o: unknown) => Promise<string> }
      | undefined;
    if (handle && typeof handle.getFile === 'function') {
      try {
        if (typeof handle.requestPermission === 'function') {
          await handle.requestPermission({ mode: 'read' });
        }
        const f = await handle.getFile();
        const url = URL.createObjectURL(f);
        setVideoUrl(url);
        setVideoFile(f);
        rebound = true;
      } catch {
        rebound = false;
      }
    }

    if (!rebound) {
      setNeedsResumeVideoRebind(true);
      setExpectedResumeDuration(savedResumeProject.videoDuration);
    }

    appendEvent({
      level: 'info',
      message: `Resumed "${savedResumeProject.settings.projectName}" (${savedResumeProject.completedChunks.length} saved chunk(s)).`,
    });
  };

  const handleCloseProject = async () => {
    const targetName = geminiFileName || savedResumeProject?.geminiFileName;
    if (targetName) {
      await deleteGeminiFile(targetName);
      appendEvent({
        level: 'info',
        message: `Deleted Gemini Files API upload ${targetName} on project close.`,
      });
    }
    if (savedResumeProject) {
      await saveProjectRecord({
        ...savedResumeProject,
        status: 'closed',
        geminiFileName: undefined,
        geminiFileUri: undefined,
        updatedAt: Date.now(),
      });
      await deleteProjectEnvelope(savedResumeProject.id);
      setSavedResumeProject(null);
    }
    await deleteProjectEnvelope(projectId);
    setGeminiFileName(undefined);
    setGeminiFileUri(undefined);
    setGeminiFileMimeType(undefined);
    setGeminiUploadedAt(undefined);
    setCompletedChunks([]);
    setNeedsResumeVideoRebind(false);
    setExpectedResumeDuration(null);
    setPipelineStatus({ phase: 'idle', message: 'Project closed and Gemini upload cleaned.' });
  };

  const handleEnsureGeminiFileActive = async (): Promise<boolean> => {
    if (devTest.mockGemini) return true;
    if (geminiFileName && (await checkGeminiFileActive(geminiFileName))) {
      return true;
    }
    if (!videoFile) return false;
    const uploaded = await uploadVideoToGeminiFilesApi(
      videoFile,
      (info) =>
        setPipelineStatus({
          phase: 'uploading',
          uploadState: info.uploadState,
          uploadPct: info.pct,
          uploadedBytes: info.uploadedBytes,
          totalBytes: info.totalBytes,
          message: info.message,
        }),
      undefined,
      false
    );
    setGeminiFileName(uploaded.geminiFileName);
    setGeminiFileUri(uploaded.geminiFileUri);
    setGeminiFileMimeType(uploaded.geminiFileMimeType);
    setGeminiUploadedAt(uploaded.geminiUploadedAt);
    return true;
  };

  const executePipeline = async (targetChunkIndexes?: number[]) => {
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;

    let activeUri = geminiFileUri;
    let activeMime = geminiFileMimeType;
    let activeName = geminiFileName;
    let activeUploadedAt = geminiUploadedAt;

    try {
      // Check if existing Gemini upload expired (~48h) before running chunks
      if (activeName && !devTestRef.current.mockGemini) {
        const stillActive = await checkGeminiFileActive(activeName);
        if (!stillActive) {
          appendEvent({
            level: 'warn',
            message: `Previous Gemini file ${activeName} expired (~48h). Re-uploading local video...`,
          });
          activeUri = undefined;
          activeName = undefined;
        }
      }

      if (!activeUri) {
        const fileForUpload =
          videoFile ??
          (devTestRef.current.mockGemini
            ? new File([new Uint8Array(1024)], videoFileName || 'mock-demo.mp4', {
                type: 'video/mp4',
              })
            : null);

        if (!fileForUpload) {
          setPipelineStatus({
            phase: 'error',
            uploadState: 'error',
            message: 'Select a local video file first before running analysis.',
          });
          return;
        }

        const uploaded = await uploadVideoToGeminiFilesApi(
          fileForUpload,
          (info) =>
            setPipelineStatus({
              phase: 'uploading',
              uploadState: info.uploadState,
              uploadPct: info.pct,
              uploadedBytes: info.uploadedBytes,
              totalBytes: info.totalBytes,
              message: info.message,
            }),
          controller.signal,
          devTestRef.current.mockGemini
        );

        activeName = uploaded.geminiFileName;
        activeUri = uploaded.geminiFileUri;
        activeMime = uploaded.geminiFileMimeType;
        activeUploadedAt = uploaded.geminiUploadedAt;

        setGeminiFileName(activeName);
        setGeminiFileUri(activeUri);
        setGeminiFileMimeType(activeMime);
        setGeminiUploadedAt(activeUploadedAt);

        appendEvent({
          level: 'success',
          message: `Uploaded ${activeName} (${activeMime}). All Gemini models in videoAnalysis share this file without re-uploading.`,
        });
      }

      const result = await runChunkedAnalysisPipeline({
        mode: 'video',
        settings,
        videoDuration,
        promptTemplate: prompts.videoChunk,
        pool,
        existingChunks: completedChunks,
        baseTranscript: edl.transcript,
        geminiFileUri: activeUri,
        geminiFileMimeType: activeMime,
        targetChunkIndexes,
        devTest: devTestRef.current,
        signal: controller.signal,
        callbacks: {
          getQuotaMap: () => quotaMapRef.current,
          setQuotaMap,
          appendEvent,
          consumeSimulatedFault: (model) => {
            const q = devTestRef.current.simulatedFaultQueue;
            if (q.length === 0) return null;
            const idx = q.findIndex((f) => !f.targetModel || f.targetModel === model);
            if (idx === -1) return null;
            const chosen = q[idx];
            const rest = q.filter((_, i) => i !== idx);
            setDevTest((prev) => ({ ...prev, simulatedFaultQueue: rest }));
            return chosen;
          },
          onStatusUpdate: (s) =>
            setPipelineStatus({
              ...s,
              uploadState: activeUri ? 'active' : s.uploadPct ? 'uploading' : 'idle',
            }),
          onChunkCompleted: (_chunk, allChunks) => {
            setCompletedChunks(allChunks);
            let merged = mergeAndPostProcessEdl(allChunks, {
              videoDuration,
              settings,
              existingTranscript: edl.transcript,
            });
            const activeEnv = envelopeRef.current;
            if (activeEnv && activeEnv.source !== 'ffmpeg-silencedetect') {
              const allWords = merged.transcript.flatMap((seg) => seg.words);
              const existingAudioAndLocked = edl.cuts.filter(
                (c) => c.locked || c.source === 'audio'
              );
              const refinedAi = refineBoundaries(merged.cuts, activeEnv, settings.fps, 0.08);
              merged = {
                ...merged,
                cuts: mergeAudioAndAiCuts(
                  existingAudioAndLocked.filter((c) => !c.locked && c.source === 'audio'),
                  [
                    ...existingAudioAndLocked.filter((c) => c.locked),
                    ...refinedAi,
                  ],
                  videoDuration,
                  settings.silenceSettings?.protectWords ?? true,
                  allWords
                ),
              };
            }
            setEdl(merged);
            void persistActiveProject({
              status: 'active',
              geminiFileName: activeName,
              geminiFileUri: activeUri,
              geminiFileMimeType: activeMime,
              geminiUploadedAt: activeUploadedAt,
              completedChunks: allChunks,
              edl: merged,
            });
          },
        },
      });

      if (result.outcome === 'paused_exhausted' || result.outcome === 'stopped_auth_error') {
        await persistActiveProject({
          status: result.outcome,
          geminiFileName: activeName,
          geminiFileUri: activeUri,
          geminiFileMimeType: activeMime,
          geminiUploadedAt: activeUploadedAt,
          completedChunks: result.chunks,
        });
      } else if (result.outcome === 'error' && result.errorMessage) {
        setPipelineStatus({ phase: 'error', message: result.errorMessage });
      }
    } catch (err) {
      if (controller.signal.aborted) {
        setPipelineStatus({ phase: 'idle', message: 'Analysis run stopped.' });
      } else {
        setPipelineStatus({
          phase: 'error',
          uploadState: activeUri ? 'active' : 'error',
          message: err instanceof Error ? err.message : 'Pipeline error.',
        });
      }
    }
  };

  const handleRerunFallbackChunks = () => {
    const div = detectQualityDivergence(completedChunks);
    if (div.fallbackChunkIndexes.length === 0) return;
    void executePipeline(div.fallbackChunkIndexes);
  };

  const handleDownloadZip = async (overrideFiles?: Record<string, string>) => {
    if (!canExport) return;
    const files =
      overrideFiles ?? generateRemotionProject(settings, edl, videoDuration).files;
    await downloadRemotionProjectZip(settings.projectName, files);

    if (geminiFileName) {
      await deleteGeminiFile(geminiFileName);
      appendEvent({
        level: 'info',
        message: `Deleted Gemini Files API upload ${geminiFileName} on Remotion export.`,
      });
      setGeminiFileName(undefined);
      setGeminiFileUri(undefined);
      setGeminiFileMimeType(undefined);
      setGeminiUploadedAt(undefined);
      await persistActiveProject({
        status: 'exported',
        geminiFileName: undefined,
        geminiFileUri: undefined,
        geminiFileMimeType: undefined,
        geminiUploadedAt: undefined,
      });
    }
  };

  const handleToggleMockGemini = (enabled: boolean) => {
    setDevTest((prev) => ({ ...prev, mockGemini: enabled }));
    if (enabled) {
      if (discoveredModels.length === 0) {
        setDiscoveredModels(MOCK_DISCOVERED_MODELS);
      }
      if (pool.chains.videoAnalysis.length === 0) {
        const suggested = buildDefaultPoolFromDiscovered(
          discoveredModels.length > 0 ? discoveredModels : MOCK_DISCOVERED_MODELS
        );
        handleUpdatePool(suggested);
      }
      appendEvent({
        level: 'info',
        message: 'Developer Test Mode: Mock Gemini enabled (canned EDL responses, zero API quota used).',
      });
    }
  };

  const handleQueueSimulatedFault = (kind: SimulatedFaultKind, retryDelaySec?: number) => {
    setDevTest((prev) => ({
      ...prev,
      simulatedFaultQueue: [
        ...prev.simulatedFaultQueue,
        { id: `sim-${Date.now()}-${Math.random()}`, kind, retryDelaySec },
      ],
    }));
  };

  return (
    <div dir="ltr" className="h-screen w-screen flex flex-col bg-[#0B0D11] text-slate-100 overflow-hidden">
      <TopBar
        activeView={activeView}
        onSelectView={setActiveView}
        onDownloadZip={() => handleDownloadZip()}
        canExport={canExport}
        pipelineStage={pipelineStage}
      />

      {activeView === 'setup' && (
        <SetupWorkspace
          settings={settings}
          onUpdateSettings={handleUpdateSettings}
          onLoadSample={handleLoadSample}
          onVideoSelected={handleVideoSelected}
          videoFileName={videoFileName}
          videoDuration={videoDuration}
          hasVideoUrl={Boolean(videoUrl)}
          onOpenTimeline={() => setActiveView('timeline')}
          prompts={prompts}
          onUpdatePrompts={setPrompts}
          geminiFileName={geminiFileName}
          completedChunks={completedChunks}
          savedResumeProject={savedResumeProject}
          needsResumeVideoRebind={needsResumeVideoRebind}
          durationMismatchWarning={durationMismatchWarning}
          onResumeSavedProject={handleResumeSavedProject}
          onCloseProject={handleCloseProject}
          pipelineStatus={pipelineStatus}
          onStartAnalysis={() => executePipeline()}
          onRetryUpload={() => executePipeline()}
          onCancelAnalysis={() => abortRef.current?.abort()}
          onRerunFallbackChunks={handleRerunFallbackChunks}
          discoveredModels={discoveredModels}
          hasGeminiKey={hasGeminiKey}
          discoveryLoading={discoveryLoading}
          discoveryError={discoveryError}
          onRefreshModels={() => discoverModels()}
          pool={pool}
          onUpdatePool={handleUpdatePool}
          onResetDefaults={handleResetDefaults}
          quotaMap={quotaMap}
          onUpdateQuotaMap={setQuotaMap}
          events={events}
          onClearEvents={() => {
            setEvents([]);
            void savePoolEvents([]);
          }}
          devTest={devTest}
          onToggleMockGemini={handleToggleMockGemini}
          onQueueSimulatedFault={handleQueueSimulatedFault}
          onClearSimulatedFaults={() =>
            setDevTest((prev) => ({ ...prev, simulatedFaultQueue: [] }))
          }
        />
      )}

      {activeView === 'timeline' && (
        <TimelineEditor
          settings={settings}
          edl={edl}
          videoDuration={videoDuration}
          videoUrl={videoUrl}
          videoFile={videoFile}
          videoFileName={videoFileName}
          envelope={envelope}
          onSetEnvelope={handleSetEnvelope}
          onResetSyntheticEnvelope={handleResetSyntheticEnvelope}
          onUpdateSilenceSettings={handleUpdateSilenceSettings}
          geminiFileName={geminiFileName}
          onEnsureGeminiFileActive={handleEnsureGeminiFileActive}
          mockGemini={devTest.mockGemini}
          mapping={mapping}
          onUpdateEdl={setEdl}
          onVideoSelected={handleVideoSelected}
          pool={pool}
          patchPromptTemplate={prompts.patchRefine}
          getQuotaMap={() => quotaMapRef.current}
          setQuotaMap={setQuotaMap}
          appendEvent={appendEvent}
        />
      )}

      {activeView === 'export' && (
        <CodeExportView
          settings={settings}
          edl={edl}
          videoDuration={videoDuration}
          onDownloadZip={(files) => handleDownloadZip(files)}
        />
      )}
    </div>
  );
}
