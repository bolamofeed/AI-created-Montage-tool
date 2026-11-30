import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Player, type PlayerRef } from '@remotion/player';
import {
  AlertTriangle,
  Check,
  Eye,
  EyeOff,
  Film,
  Lock,
  Play,
  Plus,
  RefreshCw,
  Scissors,
  Send,
  Sliders,
  Sparkles,
  Trash2,
  Upload,
  Wand2,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import { MainVideo, type MainVideoProps } from '../remotion/MainVideo';
import { AudioEnvelopeLane } from './AudioEnvelopeLane';
import { SilenceEnginePanel } from './SilenceEnginePanel';
import type {
  CutItem,
  CutReason,
  CutSource,
  EDLPatchOperation,
  EditableTrackName,
  EditDecisionList,
  LevelEnvelope,
  MotionGraphicAnimation,
  MotionGraphicItem,
  MotionGraphicKind,
  MotionGraphicPosition,
  ProjectSettings,
  SFXItem,
  SFXSound,
  SceneItem,
  SilenceSettings,
  SubtitleItem,
  TimelineMapping,
  VFXEffect,
  VFXItem,
} from '../types/edl';
import { applyValidatedPatches } from '../utils/patchValidation';
import {
  DEFAULT_SILENCE_SETTINGS,
  computeSilenceCuts,
  detectRepeatedTakes,
  mergeAudioAndAiCuts,
  refineBoundaries,
  type RepeatCandidate,
} from '../utils/silenceEngine';
import { groupWordsIntoSubtitles } from '../utils/subtitleGrouping';
import {
  formatTimecode,
  getDimensionsForAspectRatio,
  remapOriginalTimeToOutputFrame,
  remapOutputTimeToOriginalSeconds,
} from '../utils/time';

import type {
  ModelPoolConfig,
  PoolEventLogItem,
  QuotaRecord,
} from '../types/modelPool';
import {
  checkGeminiFileActive,
  runChatRefineWithFailover,
} from '../utils/analysisPipeline';

interface TimelineEditorProps {
  settings: ProjectSettings;
  edl: EditDecisionList;
  videoDuration: number;
  videoUrl: string | null;
  videoFile: File | null;
  videoFileName: string | null;
  envelope: LevelEnvelope | null;
  onSetEnvelope: (next: LevelEnvelope) => void;
  onResetSyntheticEnvelope: () => void;
  onUpdateSilenceSettings: (patch: Partial<SilenceSettings>) => void;
  geminiFileName?: string;
  onEnsureGeminiFileActive?: () => Promise<boolean>;
  mockGemini?: boolean;
  mapping: TimelineMapping;
  onUpdateEdl: (nextEdl: EditDecisionList) => void;
  onVideoSelected: (file: File, objectUrl: string, duration: number) => void;
  pool: ModelPoolConfig;
  patchPromptTemplate: string;
  getQuotaMap: () => Record<string, QuotaRecord>;
  setQuotaMap: (next: Record<string, QuotaRecord>) => void;
  appendEvent: (item: Omit<PoolEventLogItem, 'id' | 'timestamp'>) => void;
}

type SelectedItemRef = {
  track: EditableTrackName;
  id: string;
} | null;

export const TimelineEditor: React.FC<TimelineEditorProps> = ({
  settings,
  edl,
  videoDuration,
  videoUrl,
  videoFile,
  videoFileName,
  envelope,
  onSetEnvelope,
  onResetSyntheticEnvelope,
  onUpdateSilenceSettings,
  geminiFileName,
  onEnsureGeminiFileActive,
  mockGemini,
  mapping,
  onUpdateEdl,
  onVideoSelected,
  pool,
  patchPromptTemplate,
  getQuotaMap,
  setQuotaMap,
  appendEvent,
}) => {
  const playerRef = useRef<PlayerRef | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const joinPreviewTimerRef = useRef<number | null>(null);

  const [currentOutputFrame, setCurrentOutputFrame] = useState(0);
  const [selected, setSelected] = useState<SelectedItemRef>(null);
  const [inspectorTab, setInspectorTab] = useState<'item' | 'silence' | 'patch'>('item');
  const [zoomPxPerSec, setZoomPxPerSec] = useState(22);
  const [chatInstruction, setChatInstruction] = useState('');
  const [chatBusy, setChatBusy] = useState(false);
  const [sectionBusy, setSectionBusy] = useState(false);

  const silenceSettings: SilenceSettings = settings.silenceSettings ?? DEFAULT_SILENCE_SETTINGS;
  const allWords = useMemo(
    () => edl.transcript.flatMap((seg) => seg.words),
    [edl.transcript]
  );

  const [previewCuts, setPreviewCuts] = useState<CutItem[]>(() =>
    envelope
      ? computeSilenceCuts(envelope, silenceSettings, allWords, edl.highlights, settings.fps)
      : []
  );

  const [markIn, setMarkIn] = useState<number | null>(null);
  const [markOut, setMarkOut] = useState<number | null>(null);
  const [repeatCandidates, setRepeatCandidates] = useState<RepeatCandidate[]>([]);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      if (!envelope) {
        setPreviewCuts([]);
        return;
      }
      setPreviewCuts(
        computeSilenceCuts(envelope, silenceSettings, allWords, edl.highlights, settings.fps)
      );
    }, 60);
    return () => window.clearTimeout(timer);
  }, [allWords, edl.highlights, envelope, settings.fps, silenceSettings]);

  useEffect(() => {
    return () => {
      if (joinPreviewTimerRef.current !== null) {
        window.clearTimeout(joinPreviewTimerRef.current);
      }
    };
  }, []);

  const [patchText, setPatchText] = useState<string>(() =>
    JSON.stringify(
      [
        {
          op: 'add',
          track: 'sfx',
          item: {
            time: 2.0,
            sound: 'pop',
            volume: 0.35,
            pairedWith: 'Manual test SFX',
          },
        },
      ],
      null,
      2
    )
  );
  const [patchFeedback, setPatchFeedback] = useState<{
    ok: boolean;
    message: string;
  } | null>(null);

  const { width, height } = getDimensionsForAspectRatio(settings.aspectRatio);

  useEffect(() => {
    const player = playerRef.current;
    if (!player) return;

    const handleFrameUpdate = (e: { detail: { frame: number } }) => {
      setCurrentOutputFrame(e.detail.frame);
    };

    player.addEventListener('frameupdate', handleFrameUpdate);
    return () => {
      player.removeEventListener('frameupdate', handleFrameUpdate);
    };
  }, [mapping.totalOutputFrames]);

  const inputProps: MainVideoProps = useMemo(
    () => ({
      videoUrl,
      edl,
      settings,
      mapping,
    }),
    [videoUrl, edl, settings, mapping]
  );

  const currentOutputSeconds = currentOutputFrame / settings.fps;
  const currentOriginalSeconds = remapOutputTimeToOriginalSeconds(
    currentOutputSeconds,
    mapping.keptSegments
  );

  const seekToOriginalTime = (origTime: number) => {
    const outFrame = remapOriginalTimeToOutputFrame(
      origTime,
      mapping.keptSegments,
      settings.fps,
      true
    );
    if (outFrame !== null && playerRef.current) {
      playerRef.current.seekTo(outFrame);
      setCurrentOutputFrame(outFrame);
    }
  };

  const handleBindVideoClick = async () => {
    const win = window as unknown as {
      showOpenFilePicker?: (opts?: unknown) => Promise<Array<{ getFile: () => Promise<File> }>>;
    };
    const processFile = (file: File) => {
      const url = URL.createObjectURL(file);
      const probe = document.createElement('video');
      probe.preload = 'metadata';
      probe.src = url;
      probe.onloadedmetadata = () => {
        const dur = Number.isFinite(probe.duration) && probe.duration > 0 ? probe.duration : videoDuration;
        onVideoSelected(file, url, dur);
      };
      probe.onerror = () => onVideoSelected(file, url, videoDuration);
    };

    if (typeof win.showOpenFilePicker === 'function') {
      try {
        const handles = await win.showOpenFilePicker({
          multiple: false,
          types: [{ description: 'Video files', accept: { 'video/*': ['.mp4', '.mov', '.webm', '.mkv'] } }],
        });
        if (handles[0]) {
          processFile(await handles[0].getFile());
          return;
        }
      } catch (err) {
        if (err instanceof DOMException && err.name === 'AbortError') return;
      }
    }
    fileInputRef.current?.click();
  };

  const handleRegenerateSubtitles = () => {
    const grouped = groupWordsIntoSubtitles(edl.transcript, {
      subtitleStyle: settings.subtitleStyle,
      videoType: settings.videoType,
      editingStyle: settings.editingStyle,
      highlights: edl.highlights,
    });
    onUpdateEdl({ ...edl, subtitles: grouped });
    setPatchFeedback({
      ok: true,
      message: `Regenerated ${grouped.length} caption chunks from transcript using local rules.`,
    });
  };

  const handleToggleItem = (track: EditableTrackName, id: string) => {
    const list = edl[track] as Array<{ id: string; enabled: boolean }>;
    const target = list.find((i) => i.id === id);
    if (!target) return;
    const res = applyValidatedPatches(
      edl,
      [{ op: 'update', track, id, item: { enabled: !target.enabled } }],
      videoDuration
    );
    if (res.appliedCount > 0) {
      onUpdateEdl(res.nextEdl);
    }
  };

  const handleUpdateSelected = (patchItem: Record<string, unknown>) => {
    if (!selected) return;
    const res = applyValidatedPatches(
      edl,
      [{ op: 'update', track: selected.track, id: selected.id, item: patchItem }],
      videoDuration
    );
    if (res.appliedCount > 0) {
      onUpdateEdl(res.nextEdl);
      setPatchFeedback(null);
    } else if (res.errors.length > 0) {
      setPatchFeedback({ ok: false, message: res.errors[0] });
    }
  };

  const handleDeleteSelected = () => {
    if (!selected) return;
    const res = applyValidatedPatches(
      edl,
      [{ op: 'remove', track: selected.track, id: selected.id }],
      videoDuration
    );
    if (res.appliedCount > 0) {
      onUpdateEdl(res.nextEdl);
      setSelected(null);
    }
  };

  const handleQuickAdd = (track: 'cuts' | 'vfx' | 'sfx' | 'motionGraphics') => {
    const t = Number(Math.min(Math.max(0, currentOriginalSeconds), Math.max(0, videoDuration - 1.5)).toFixed(2));
    let op: EDLPatchOperation;
    const newId = `manual-${track}-${Date.now()}`;

    if (track === 'cuts') {
      op = {
        op: 'add',
        track: 'cuts',
        id: newId,
        item: {
          start: t,
          end: Math.min(videoDuration, t + 1.0),
          reason: 'silence',
          source: 'manual',
          locked: true,
          note: 'Manual cut',
        },
      };
    } else if (track === 'vfx') {
      op = {
        op: 'add',
        track: 'vfx',
        id: newId,
        item: {
          start: t,
          duration: 1.5,
          effect: 'zoom_in',
          intensity: 0.7,
          reason: 'Manual zoom emphasis',
        },
      };
    } else if (track === 'sfx') {
      op = {
        op: 'add',
        track: 'sfx',
        id: newId,
        item: { time: t, sound: 'whoosh', volume: 0.35, pairedWith: 'Manual marker' },
      };
    } else {
      op = {
        op: 'add',
        track: 'motionGraphics',
        id: newId,
        item: {
          start: t,
          duration: 2.5,
          kind: 'callout',
          text: settings.isRtl ? 'نقطة مهمة' : 'Key Highlight',
          position: settings.isRtl ? 'top_left' : 'top_right',
          animation: 'spring_pop',
          colorHint: '#F59E0B',
        },
      };
    }

    const res = applyValidatedPatches(edl, [op], videoDuration);
    if (res.appliedCount > 0) {
      onUpdateEdl(res.nextEdl);
      setSelected({ track, id: newId });
      setInspectorTab('item');
    }
  };

  const handleApplyPatchJson = () => {
    try {
      const parsed = JSON.parse(patchText);
      const res = applyValidatedPatches(edl, parsed, videoDuration);
      if (res.appliedCount > 0) {
        onUpdateEdl(res.nextEdl);
      }
      setPatchFeedback({
        ok: res.errors.length === 0,
        message:
          res.errors.length > 0
            ? `Applied ${res.appliedCount}, rejected ${res.errors.length}: ${res.errors[0]}`
            : `Validated and applied ${res.appliedCount} patch operation(s).`,
      });
    } catch (err) {
      setPatchFeedback({
        ok: false,
        message: err instanceof Error ? err.message : 'Invalid JSON patch payload.',
      });
    }
  };

  const handleChatRefineSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!chatInstruction.trim() || chatBusy) return;
    setChatBusy(true);
    setPatchFeedback(null);
    try {
      const { patches, modelUsed } = await runChatRefineWithFailover({
        instruction: chatInstruction.trim(),
        edl,
        centerTimeSec: currentOriginalSeconds,
        promptTemplate: patchPromptTemplate,
        pool,
        mockGemini,
        getQuotaMap,
        setQuotaMap,
        appendEvent,
      });
      const res = applyValidatedPatches(edl, patches, videoDuration);
      if (res.appliedCount > 0) {
        onUpdateEdl(res.nextEdl);
      }
      setPatchText(JSON.stringify(patches, null, 2));
      setPatchFeedback({
        ok: res.errors.length === 0,
        message:
          res.errors.length > 0
            ? `${modelUsed}: applied ${res.appliedCount}, rejected ${res.errors.length}: ${res.errors[0]}`
            : `${modelUsed} applied ${res.appliedCount} validated patch(es) around ${currentOriginalSeconds.toFixed(1)}s.`,
      });
      setChatInstruction('');
    } catch (err) {
      setPatchFeedback({
        ok: false,
        message: err instanceof Error ? err.message : 'AI chat refine failed.',
      });
    } finally {
      setChatBusy(false);
    }
  };

  const handleSectionReanalyze = async () => {
    if (sectionBusy) return;
    setSectionBusy(true);
    setPatchFeedback(null);
    try {
      let fileNotice = '';
      if (geminiFileName && !mockGemini) {
        const stillActive = await checkGeminiFileActive(geminiFileName);
        if (!stillActive) {
          const reuploaded = onEnsureGeminiFileActive ? await onEnsureGeminiFileActive() : false;
          fileNotice = reuploaded
            ? 'Expired Gemini file re-uploaded. '
            : 'Gemini file expired (~48h) — re-analyzing from local EDL slice via chatRefine chain. ';
        }
      }
      const { patches, modelUsed } = await runChatRefineWithFailover({
        instruction: `Re-analyze and refine cuts, VFX, SFX, and callouts inside the 30s window centered at ${currentOriginalSeconds.toFixed(1)}s. Return patch operations (add/update/remove by id).`,
        edl,
        centerTimeSec: currentOriginalSeconds,
        windowRadiusSec: 15,
        promptTemplate: patchPromptTemplate,
        pool,
        mockGemini,
        getQuotaMap,
        setQuotaMap,
        appendEvent,
      });
      const res = applyValidatedPatches(edl, patches, videoDuration);
      if (res.appliedCount > 0) {
        onUpdateEdl(res.nextEdl);
      }
      setPatchText(JSON.stringify(patches, null, 2));
      setPatchFeedback({
        ok: res.errors.length === 0,
        message: `${fileNotice}${modelUsed} section re-analysis applied ${res.appliedCount} patch(es).`,
      });
    } catch (err) {
      setPatchFeedback({
        ok: false,
        message: err instanceof Error ? err.message : 'Section re-analysis failed.',
      });
    } finally {
      setSectionBusy(false);
    }
  };

  const handleApplySilenceToTimeline = () => {
    if (!envelope) return;
    const baseExisting =
      envelope.source !== 'ffmpeg-silencedetect'
        ? refineBoundaries(edl.cuts, envelope, settings.fps, 0.08)
        : edl.cuts;
    const mergedCuts = mergeAudioAndAiCuts(
      previewCuts,
      baseExisting,
      videoDuration,
      silenceSettings.protectWords,
      allWords
    );
    onUpdateEdl({ ...edl, cuts: mergedCuts });
    setPatchFeedback({
      ok: true,
      message: `Applied ${previewCuts.length} silence cut(s) while preserving AI & locked cuts.`,
    });
  };

  const handleForceRange = (kind: 'keep' | 'remove') => {
    const hasRange = markIn !== null && markOut !== null && markOut > markIn + 0.1;
    const start = Number(
      (hasRange ? markIn! : Math.max(0, currentOriginalSeconds - 0.5)).toFixed(2)
    );
    const end = Number(
      (hasRange ? markOut! : Math.min(videoDuration, start + 1.0)).toFixed(2)
    );
    if (end <= start + 0.05) return;

    const newId = `manual-${kind}-${Date.now()}`;
    const nextCut: CutItem = {
      id: newId,
      enabled: kind === 'remove',
      start,
      end,
      reason: kind === 'remove' ? 'dead_air' : 'silence',
      source: 'manual',
      locked: true,
      note: kind === 'keep' ? 'Force keep' : 'Force remove',
    };

    // When Force Keep is applied, remove/trim any overlapping non-locked cuts
    const updatedCuts: CutItem[] = [];
    for (const c of edl.cuts) {
      if (kind === 'keep' && !c.locked && c.end > start && c.start < end) {
        if (c.start < start - 0.3) {
          updatedCuts.push({ ...c, end: start });
        }
        if (c.end > end + 0.3) {
          updatedCuts.push({
            ...c,
            id: `${c.id}-tail`,
            start: end,
          });
        }
        continue;
      }
      updatedCuts.push(c);
    }
    updatedCuts.push(nextCut);
    updatedCuts.sort((a, b) => a.start - b.start || a.end - b.end);

    onUpdateEdl({ ...edl, cuts: updatedCuts });
    setSelected({ track: 'cuts', id: newId });
    setInspectorTab('item');
    setPatchFeedback({
      ok: true,
      message: `Added locked ${kind === 'keep' ? 'Force Keep' : 'Force Remove'} [${start.toFixed(1)}s–${end.toFixed(1)}s].`,
    });
  };

  const handlePreviewCutJoin = (cut: CutItem) => {
    const player = playerRef.current;
    if (!player) return;
    if (joinPreviewTimerRef.current !== null) {
      window.clearTimeout(joinPreviewTimerRef.current);
      joinPreviewTimerRef.current = null;
    }
    const seekOrig = Math.max(0, cut.start - 1.0);
    const outFrame = remapOriginalTimeToOutputFrame(
      seekOrig,
      mapping.keptSegments,
      settings.fps,
      true
    );
    if (outFrame === null) return;
    player.seekTo(outFrame);
    setCurrentOutputFrame(outFrame);
    player.play();
    joinPreviewTimerRef.current = window.setTimeout(() => {
      player.pause();
      joinPreviewTimerRef.current = null;
    }, 2100);
  };

  const handleScanRepeats = () => {
    const found = detectRepeatedTakes(edl.transcript, 15);
    setRepeatCandidates(found);
  };

  const handleAcceptRepeatCandidate = (cand: RepeatCandidate) => {
    const newId = `repeat-cut-${Date.now()}`;
    const newCut: CutItem = {
      id: newId,
      enabled: true,
      start: cand.start,
      end: cand.end,
      reason: 'repeated_take',
      source: 'ai',
      needsReview: false,
      note: `Repeated take (${cand.firstThreeWords})`,
    };
    onUpdateEdl({
      ...edl,
      cuts: [...edl.cuts, newCut].sort((a, b) => a.start - b.start),
    });
    setRepeatCandidates((prev) => prev.filter((c) => c.id !== cand.id));
  };

  const handleDismissRepeatCandidate = (id: string) => {
    setRepeatCandidates((prev) => prev.filter((c) => c.id !== id));
  };

  const selectedEntity = useMemo(() => {
    if (!selected) return null;
    const list = edl[selected.track] as Array<{ id: string; enabled: boolean }>;
    return list.find((item) => item.id === selected.id) ?? null;
  }, [edl, selected]);

  const timelineWidthPx = Math.max(760, Math.ceil(videoDuration * zoomPxPerSec));
  const rulerStepSec = zoomPxPerSec >= 30 ? 2 : zoomPxPerSec >= 16 ? 5 : 10;
  const rulerTicks = useMemo(() => {
    const ticks: number[] = [];
    for (let s = 0; s <= Math.ceil(videoDuration); s += rulerStepSec) {
      ticks.push(s);
    }
    return ticks;
  }, [videoDuration, rulerStepSec]);

  return (
    <div className="flex-1 flex flex-col min-h-0 overflow-hidden bg-[#0B0D11]">
      {/* Upper Workspace: Preview Stage + Right Inspector */}
      <div className="flex-1 min-h-0 grid grid-cols-1 lg:grid-cols-12 border-b border-white/10">
        {/* Center Stage: @remotion/player */}
        <div className="lg:col-span-8 flex flex-col min-h-0 bg-[#0B0D11] p-4 gap-3 overflow-y-auto">
          <div className="flex items-center justify-between gap-4 flex-wrap">
            <div className="flex items-center gap-3 text-xs text-slate-300">
              <span className="font-semibold text-slate-100 flex items-center gap-1.5">
                <Film className="w-3.5 h-3.5 text-amber-400" />
                Live Remotion Preview
              </span>
              <span aria-hidden="true" className="text-slate-600">·</span>
              <span className="font-mono text-slate-400" dir="ltr">
                {width}x{height} · {settings.fps}fps
              </span>
              <span aria-hidden="true" className="text-slate-600">·</span>
              <span className="font-mono text-teal-400" dir="ltr">
                OUT {formatTimecode(currentOutputSeconds, settings.fps)} / {formatTimecode(mapping.totalOutputDuration, settings.fps)}
              </span>
              <span aria-hidden="true" className="text-slate-600">·</span>
              <span className="font-mono text-slate-400" dir="ltr">
                ORIG {formatTimecode(currentOriginalSeconds, settings.fps)}
              </span>
            </div>

            <div className="flex items-center gap-2">
              <input
                ref={fileInputRef}
                type="file"
                accept="video/*"
                className="hidden"
                onChange={(e) => {
                  const file = e.target.files?.[0];
                  if (file) {
                    const url = URL.createObjectURL(file);
                    const probe = document.createElement('video');
                    probe.preload = 'metadata';
                    probe.src = url;
                    probe.onloadedmetadata = () => {
                      const dur = Number.isFinite(probe.duration) && probe.duration > 0 ? probe.duration : videoDuration;
                      onVideoSelected(file, url, dur);
                    };
                    probe.onerror = () => onVideoSelected(file, url, videoDuration);
                  }
                }}
              />
              <button
                type="button"
                onClick={handleBindVideoClick}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md text-xs font-medium bg-[#13161D] border border-white/10 text-slate-200 hover:border-amber-500/40 whitespace-nowrap cursor-pointer"
              >
                <Upload className="w-3.5 h-3.5 text-amber-400" />
                {videoUrl ? `Video: ${videoFileName}` : 'Attach Local Video'}
              </button>
            </div>
          </div>

          {/* Player Frame */}
          <div className="flex-1 min-h-[260px] flex items-center justify-center bg-[#07090C] border border-white/10 rounded-xl p-3 overflow-hidden">
            <div
              className="relative w-full h-full flex items-center justify-center"
              style={{
                maxWidth:
                  settings.aspectRatio === '9:16'
                    ? '290px'
                    : settings.aspectRatio === '1:1'
                      ? '420px'
                      : '760px',
                aspectRatio:
                  settings.aspectRatio === '9:16'
                    ? '9 / 16'
                    : settings.aspectRatio === '1:1'
                      ? '1 / 1'
                      : '16 / 9',
              }}
            >
              <Player
                ref={playerRef}
                component={MainVideo}
                inputProps={inputProps}
                durationInFrames={mapping.totalOutputFrames}
                compositionWidth={width}
                compositionHeight={height}
                fps={settings.fps}
                controls
                style={{
                  width: '100%',
                  height: '100%',
                  borderRadius: 8,
                  overflow: 'hidden',
                }}
              />
            </div>
          </div>

          {/* RTL Preview Check Bar */}
          {settings.isRtl && (
            <div className="flex items-center justify-between gap-4 px-3.5 py-2 rounded-lg bg-[#13161D] border border-teal-500/30 text-xs flex-wrap">
              <div className="flex items-center gap-2 text-teal-300">
                <Check className="w-3.5 h-3.5 shrink-0" />
                <span>
                  RTL Preview Check: <code className="font-mono">{settings.arabicFont}</code> ·{' '}
                  <code className="font-mono">unicode-bidi: plaintext</code> · line-height 1.55
                </span>
              </div>
              <div className="flex items-center gap-3">
                <span dir="rtl" className="text-slate-200 text-xs">
                  اختبار الاتصال: أهلاً بيكم في Workflow ٢٠٢٦
                </span>
                {edl.subtitles.length > 0 && (
                  <button
                    type="button"
                    onClick={() => seekToOriginalTime(edl.subtitles[0].start)}
                    className="px-2.5 py-1 rounded bg-teal-500/20 text-teal-200 hover:bg-teal-500/30 text-xs font-medium whitespace-nowrap cursor-pointer"
                  >
                    Jump to First Caption
                  </button>
                )}
              </div>
            </div>
          )}
        </div>

        {/* Right Inspector */}
        <aside className="lg:col-span-4 border-t lg:border-t-0 lg:border-l border-white/10 bg-[#13161D] flex flex-col min-h-0">
          <div className="px-4 py-2.5 border-b border-white/10 flex items-center justify-between gap-3">
            <div className="flex items-center gap-1 bg-[#0B0D11] p-1 rounded-lg border border-white/10">
              <button
                type="button"
                onClick={() => setInspectorTab('item')}
                className={`px-2.5 py-1 rounded text-xs font-medium whitespace-nowrap cursor-pointer ${
                  inspectorTab === 'item'
                    ? 'bg-[#1A1E28] text-amber-400'
                    : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                Inspector
              </button>
              <button
                type="button"
                onClick={() => setInspectorTab('silence')}
                className={`inline-flex items-center gap-1 px-2.5 py-1 rounded text-xs font-medium whitespace-nowrap cursor-pointer ${
                  inspectorTab === 'silence'
                    ? 'bg-[#1A1E28] text-teal-300'
                    : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                <Sliders className="w-3 h-3" />
                Silence Engine
              </button>
              <button
                type="button"
                onClick={() => setInspectorTab('patch')}
                className={`px-2.5 py-1 rounded text-xs font-medium whitespace-nowrap cursor-pointer ${
                  inspectorTab === 'patch'
                    ? 'bg-[#1A1E28] text-amber-400'
                    : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                Add &amp; Patch
              </button>
            </div>

            {selected && (
              <span className="text-xs font-mono text-slate-400 truncate" dir="ltr">
                {selected.track} · {selected.id}
              </span>
            )}
          </div>

          <div className="flex-1 overflow-y-auto p-4 space-y-4">
            {inspectorTab === 'silence' ? (
              <SilenceEnginePanel
                envelope={envelope}
                silenceSettings={silenceSettings}
                videoDuration={videoDuration}
                videoFile={videoFile}
                previewCuts={previewCuts}
                repeatCandidates={repeatCandidates}
                hasTranscript={edl.transcript.length > 0}
                onUpdateSilenceSettings={onUpdateSilenceSettings}
                onSetEnvelope={onSetEnvelope}
                onResetSyntheticEnvelope={onResetSyntheticEnvelope}
                onApplyToTimeline={handleApplySilenceToTimeline}
                onScanRepeats={handleScanRepeats}
                onAcceptRepeatCandidate={handleAcceptRepeatCandidate}
                onDismissRepeatCandidate={handleDismissRepeatCandidate}
                onSeekOriginalTime={seekToOriginalTime}
              />
            ) : inspectorTab === 'item' ? (
              selected && selectedEntity ? (
                <div className="space-y-4">
                  <div className="flex items-center justify-between gap-2 pb-3 border-b border-white/10">
                    <label className="flex items-center gap-2 text-xs font-medium text-slate-200 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={(selectedEntity as { enabled: boolean }).enabled}
                        onChange={() => handleToggleItem(selected.track, selected.id)}
                        className="accent-amber-500 w-4 h-4"
                      />
                      <span>Enabled in Timeline &amp; Export</span>
                    </label>
                    <button
                      type="button"
                      onClick={handleDeleteSelected}
                      className="inline-flex items-center gap-1 px-2.5 py-1 rounded text-xs text-red-300 bg-red-500/10 border border-red-500/25 hover:bg-red-500/20 cursor-pointer"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                      Delete
                    </button>
                  </div>

                  {/* Track-specific fields */}
                  {selected.track === 'cuts' && (
                    <CutInspectorForm
                      item={selectedEntity as CutItem}
                      onChange={handleUpdateSelected}
                      onPreviewCutJoin={() => handlePreviewCutJoin(selectedEntity as CutItem)}
                    />
                  )}
                  {selected.track === 'subtitles' && (
                    <SubtitleInspectorForm
                      item={selectedEntity as SubtitleItem}
                      onChange={handleUpdateSelected}
                    />
                  )}
                  {selected.track === 'vfx' && (
                    <VFXInspectorForm
                      item={selectedEntity as VFXItem}
                      onChange={handleUpdateSelected}
                    />
                  )}
                  {selected.track === 'sfx' && (
                    <SFXInspectorForm
                      item={selectedEntity as SFXItem}
                      onChange={handleUpdateSelected}
                    />
                  )}
                  {selected.track === 'motionGraphics' && (
                    <MotionGraphicInspectorForm
                      item={selectedEntity as MotionGraphicItem}
                      onChange={handleUpdateSelected}
                    />
                  )}
                  {selected.track === 'scenes' && (
                    <SceneInspectorForm
                      item={selectedEntity as SceneItem}
                      onChange={handleUpdateSelected}
                    />
                  )}

                  {patchFeedback && (
                    <div
                      className={`text-xs rounded-lg px-3 py-2 border ${
                        patchFeedback.ok
                          ? 'bg-teal-500/10 border-teal-500/25 text-teal-300'
                          : 'bg-red-500/10 border-red-500/25 text-red-300'
                      }`}
                    >
                      {patchFeedback.message}
                    </div>
                  )}
                </div>
              ) : (
                <div className="text-center py-10 px-4 space-y-3">
                  <Wand2 className="w-7 h-7 text-slate-500 mx-auto" />
                  <div className="text-sm font-medium text-slate-300">No clip selected</div>
                  <p className="text-xs text-slate-400 leading-relaxed">
                    Click any item in the multi-track timeline below to edit its timestamps,
                    RTL/LTR text, effect parameters, or enabled status.
                  </p>
                </div>
              )
            ) : (
              <div className="space-y-4">
                <div>
                  <div className="text-xs font-medium text-slate-300 mb-2">
                    Quick Add at Playhead ({currentOriginalSeconds.toFixed(1)}s)
                  </div>
                  <div className="grid grid-cols-2 gap-2">
                    {(
                      [
                        ['cuts', 'Add Cut'],
                        ['vfx', 'Add VFX'],
                        ['sfx', 'Add SFX'],
                        ['motionGraphics', 'Add Graphic'],
                      ] as const
                    ).map(([track, label]) => (
                      <button
                        key={track}
                        type="button"
                        onClick={() => handleQuickAdd(track)}
                        className="inline-flex items-center justify-center gap-1.5 px-3 py-2 rounded-lg text-xs font-medium bg-[#0B0D11] border border-white/10 text-slate-200 hover:border-amber-500/40 cursor-pointer"
                      >
                        <Plus className="w-3.5 h-3.5 text-amber-400" />
                        {label}
                      </button>
                    ))}
                  </div>
                </div>

                {/* AI Chat Refine (chatRefine Model Pool Chain) */}
                <form onSubmit={handleChatRefineSubmit} className="pt-3 border-t border-white/10 space-y-2">
                  <div className="flex items-center justify-between text-xs">
                    <span className="font-medium text-slate-200 flex items-center gap-1.5">
                      <Sparkles className="w-3.5 h-3.5 text-teal-400" />
                      AI Edit Chat (Slice Around Playhead)
                    </span>
                    <span className="font-mono text-[10px] text-slate-400">
                      {pool.chains.chatRefine?.[0]?.model ?? 'no model'}
                    </span>
                  </div>
                  <div className="flex gap-2">
                    <input
                      type="text"
                      dir="auto"
                      value={chatInstruction}
                      onChange={(e) => setChatInstruction(e.target.value)}
                      placeholder="e.g. Add a pop SFX and callout at 12s..."
                      className="flex-1 px-2.5 py-1.5 rounded-lg bg-[#0B0D11] border border-white/10 text-xs text-slate-100 focus:outline-none focus:border-teal-400"
                    />
                    <button
                      type="submit"
                      disabled={chatBusy || !chatInstruction.trim()}
                      className="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg text-xs font-semibold bg-teal-500 text-slate-950 hover:bg-teal-400 disabled:opacity-40 cursor-pointer"
                    >
                      <Send className="w-3 h-3" />
                      {chatBusy ? '...' : 'Ask'}
                    </button>
                  </div>
                  <button
                    type="button"
                    disabled={sectionBusy || chatBusy}
                    onClick={handleSectionReanalyze}
                    className="w-full inline-flex items-center justify-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium bg-[#0B0D11] border border-white/10 text-amber-300 hover:border-amber-400/50 disabled:opacity-40 cursor-pointer"
                  >
                    <RefreshCw className={`w-3 h-3 ${sectionBusy ? 'animate-spin' : ''}`} />
                    {sectionBusy
                      ? 'Re-analyzing section...'
                      : `Section Re-Analyze ±15s at ${currentOriginalSeconds.toFixed(1)}s`}
                  </button>
                </form>

                <div className="pt-3 border-t border-white/10 space-y-2">
                  <div className="text-xs font-medium text-slate-300">
                    Apply Validated EDL Patch Operations
                  </div>
                  <textarea
                    rows={9}
                    dir="ltr"
                    value={patchText}
                    onChange={(e) => setPatchText(e.target.value)}
                    className="w-full px-3 py-2 rounded-lg bg-[#0B0D11] border border-white/10 text-xs font-mono text-slate-200 focus:outline-none focus:border-amber-500"
                  />
                  <button
                    type="button"
                    onClick={handleApplyPatchJson}
                    className="w-full py-2 rounded-lg text-xs font-semibold bg-amber-500 text-slate-950 hover:bg-amber-400 cursor-pointer"
                  >
                    Validate &amp; Apply Patch
                  </button>
                  {patchFeedback && (
                    <div
                      className={`text-xs rounded-lg px-3 py-2 border ${
                        patchFeedback.ok
                          ? 'bg-teal-500/10 border-teal-500/25 text-teal-300'
                          : 'bg-red-500/10 border-red-500/25 text-red-300'
                      }`}
                    >
                      {patchFeedback.message}
                    </div>
                  )}
                </div>
              </div>
            )}
          </div>
        </aside>
      </div>

      {/* Bottom Multi-Track Timeline (Always LTR for timecodes & bars) */}
      <section dir="ltr" className="h-[310px] bg-[#0F1218] flex flex-col shrink-0">
        {/* Timeline Toolbar */}
        <div className="px-4 py-2 border-b border-white/10 bg-[#13161D] flex items-center justify-between gap-4 flex-wrap">
          <div className="flex items-center gap-3 text-xs">
            <span className="font-semibold text-slate-200 flex items-center gap-1.5">
              <Scissors className="w-3.5 h-3.5 text-amber-400" />
              Edit Decision List
            </span>
            <span className="text-slate-600">·</span>
            <span className="font-mono text-slate-400">
              Raw {videoDuration.toFixed(1)}s → Output {mapping.totalOutputDuration.toFixed(1)}s ({mapping.keptSegments.length} sequences)
            </span>
            {mapping.stats.mergedAdjacentCuts > 0 && (
              <>
                <span className="text-slate-600">·</span>
                <span className="text-amber-300 font-mono">
                  Merged {mapping.stats.mergedAdjacentCuts} adjacent cut(s)
                </span>
              </>
            )}
          </div>

          <div className="flex items-center gap-2 flex-wrap">
            {/* Range Tools: Mark In / Out + Force Keep / Force Remove */}
            <div className="flex items-center gap-1 bg-[#0B0D11] px-2 py-1 rounded-md border border-white/10 text-[11px]">
              <button
                type="button"
                onClick={() => setMarkIn(Number(currentOriginalSeconds.toFixed(2)))}
                className="px-1.5 py-0.5 rounded bg-[#13161D] text-slate-300 hover:text-amber-300 font-mono tabular-nums cursor-pointer"
                title="Set Mark In at playhead"
              >
                In{markIn !== null ? ` ${markIn.toFixed(1)}s` : ''}
              </button>
              <button
                type="button"
                onClick={() => setMarkOut(Number(currentOriginalSeconds.toFixed(2)))}
                className="px-1.5 py-0.5 rounded bg-[#13161D] text-slate-300 hover:text-amber-300 font-mono tabular-nums cursor-pointer"
                title="Set Mark Out at playhead"
              >
                Out{markOut !== null ? ` ${markOut.toFixed(1)}s` : ''}
              </button>
              <button
                type="button"
                onClick={() => handleForceRange('keep')}
                className="px-2 py-0.5 rounded bg-teal-500/15 border border-teal-500/35 text-teal-300 hover:bg-teal-500/25 whitespace-nowrap cursor-pointer"
              >
                Force Keep
              </button>
              <button
                type="button"
                onClick={() => handleForceRange('remove')}
                className="px-2 py-0.5 rounded bg-red-500/15 border border-red-500/35 text-red-300 hover:bg-red-500/25 whitespace-nowrap cursor-pointer"
              >
                Force Remove
              </button>
            </div>

            <button
              type="button"
              onClick={handleRegenerateSubtitles}
              disabled={edl.transcript.length === 0}
              className="inline-flex items-center gap-1.5 px-3 py-1 rounded-md text-xs font-medium bg-[#0B0D11] border border-white/10 text-sky-300 hover:border-sky-400/50 disabled:opacity-40 whitespace-nowrap cursor-pointer"
            >
              <RefreshCw className="w-3 h-3" />
              Regenerate Subtitles
            </button>

            <div className="flex items-center gap-1.5 bg-[#0B0D11] px-2 py-1 rounded-md border border-white/10">
              <button
                type="button"
                aria-label="Zoom out timeline"
                onClick={() => setZoomPxPerSec((z) => Math.max(8, z - 4))}
                className="text-slate-400 hover:text-slate-100 cursor-pointer"
              >
                <ZoomOut className="w-3.5 h-3.5" />
              </button>
              <span className="text-xs font-mono text-slate-400 w-12 text-center">
                {zoomPxPerSec}px/s
              </span>
              <button
                type="button"
                aria-label="Zoom in timeline"
                onClick={() => setZoomPxPerSec((z) => Math.min(60, z + 4))}
                className="text-slate-400 hover:text-slate-100 cursor-pointer"
              >
                <ZoomIn className="w-3.5 h-3.5" />
              </button>
            </div>
          </div>
        </div>

        {/* >150 Sequence Guardrail Warning */}
        {mapping.stats.exceedsSequenceWarning && (
          <div className="px-4 py-1.5 bg-amber-500/15 border-b border-amber-500/30 flex items-center gap-2 text-xs text-amber-200">
            <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
            <span>
              High sequence count warning: {mapping.keptSegments.length} video sequences (&gt;150). Disable minor cuts before exporting to keep local FFmpeg rendering fast.
            </span>
          </div>
        )}

        {/* Scrollable Track Grid */}
        <div className="flex-1 overflow-auto relative">
          <div style={{ width: timelineWidthPx + 140 }} className="min-w-full">
            {/* Time Ruler */}
            <div className="sticky top-0 z-20 flex bg-[#13161D] border-b border-white/10 h-7">
              <div className="w-[140px] shrink-0 px-3 flex items-center text-[11px] font-mono text-slate-400 border-r border-white/10">
                ORIG TIME (LTR)
              </div>
              <div
                className="relative flex-1 cursor-pointer"
                onClick={(e) => {
                  const rect = e.currentTarget.getBoundingClientRect();
                  const clickX = e.clientX - rect.left;
                  const origTime = Math.max(0, Math.min(videoDuration, clickX / zoomPxPerSec));
                  seekToOriginalTime(origTime);
                }}
              >
                {markIn !== null && markOut !== null && markOut > markIn && (
                  <div
                    style={{
                      left: markIn * zoomPxPerSec,
                      width: (markOut - markIn) * zoomPxPerSec,
                    }}
                    className="absolute top-0 bottom-0 bg-teal-500/20 border-x border-teal-400/70 pointer-events-none"
                  />
                )}
                {rulerTicks.map((s) => (
                  <div
                    key={s}
                    style={{ left: s * zoomPxPerSec }}
                    className="absolute top-0 bottom-0 border-l border-white/15 pl-1 flex items-center text-[10px] font-mono text-slate-400 select-none"
                  >
                    {s}s
                  </div>
                ))}
                {/* Playhead marker on ruler */}
                <div
                  style={{ left: currentOriginalSeconds * zoomPxPerSec }}
                  className="absolute top-0 bottom-0 w-0.5 bg-amber-400 pointer-events-none"
                />
              </div>
            </div>

            {/* Waveform / Audio Levels Lane */}
            <AudioEnvelopeLane
              envelope={envelope}
              silenceSettings={silenceSettings}
              previewCuts={previewCuts}
              videoDuration={videoDuration}
              widthPx={timelineWidthPx}
              playheadPx={currentOriginalSeconds * zoomPxPerSec}
              zoomPxPerSec={zoomPxPerSec}
              onSeekOriginalTime={seekToOriginalTime}
            />

            {/* Track Rows */}
            <TrackRow
              label="Cuts (Remove)"
              accentClass="text-red-400"
              widthPx={timelineWidthPx}
              playheadPx={currentOriginalSeconds * zoomPxPerSec}
            >
              {edl.cuts.map((cut) => {
                const isForceKeep = Boolean(cut.locked && !cut.enabled);
                return (
                  <TimelineClip
                    key={cut.id}
                    left={cut.start * zoomPxPerSec}
                    width={Math.max(10, (cut.end - cut.start) * zoomPxPerSec)}
                    label={isForceKeep ? 'Keep (locked)' : `${cut.reason}`}
                    enabled={isForceKeep ? true : cut.enabled}
                    locked={cut.locked}
                    selected={selected?.track === 'cuts' && selected.id === cut.id}
                    colorClasses={
                      isForceKeep
                        ? 'bg-teal-500/15 border-dashed border-teal-400/70 text-teal-200'
                        : 'bg-red-500/25 border-red-500/60 text-red-200'
                    }
                    onSelect={() => {
                      setSelected({ track: 'cuts', id: cut.id });
                      setInspectorTab('item');
                    }}
                    onToggle={() => handleToggleItem('cuts', cut.id)}
                  />
                );
              })}
            </TrackRow>

            <TrackRow
              label="Scenes"
              accentClass="text-teal-400"
              widthPx={timelineWidthPx}
              playheadPx={currentOriginalSeconds * zoomPxPerSec}
            >
              {edl.scenes.map((scene) => (
                <TimelineClip
                  key={scene.id}
                  left={scene.start * zoomPxPerSec}
                  width={Math.max(16, (scene.end - scene.start) * zoomPxPerSec)}
                  label={scene.topic || scene.description}
                  enabled={scene.enabled}
                  selected={selected?.track === 'scenes' && selected.id === scene.id}
                  colorClasses="bg-teal-500/20 border-teal-500/50 text-teal-100"
                  onSelect={() => {
                    setSelected({ track: 'scenes', id: scene.id });
                    setInspectorTab('item');
                    seekToOriginalTime(scene.start);
                  }}
                  onToggle={() => handleToggleItem('scenes', scene.id)}
                />
              ))}
            </TrackRow>

            <TrackRow
              label="Subtitles"
              accentClass="text-sky-400"
              widthPx={timelineWidthPx}
              playheadPx={currentOriginalSeconds * zoomPxPerSec}
            >
              {edl.subtitles.map((sub) => (
                <TimelineClip
                  key={sub.id}
                  left={sub.start * zoomPxPerSec}
                  width={Math.max(14, (sub.end - sub.start) * zoomPxPerSec)}
                  label={sub.words.map((w) => w.word).join(' ')}
                  enabled={sub.enabled}
                  selected={selected?.track === 'subtitles' && selected.id === sub.id}
                  colorClasses="bg-sky-500/20 border-sky-500/50 text-sky-100"
                  onSelect={() => {
                    setSelected({ track: 'subtitles', id: sub.id });
                    setInspectorTab('item');
                    seekToOriginalTime(sub.start);
                  }}
                  onToggle={() => handleToggleItem('subtitles', sub.id)}
                />
              ))}
            </TrackRow>

            <TrackRow
              label="VFX"
              accentClass="text-violet-400"
              widthPx={timelineWidthPx}
              playheadPx={currentOriginalSeconds * zoomPxPerSec}
            >
              {edl.vfx.map((item) => (
                <TimelineClip
                  key={item.id}
                  left={item.start * zoomPxPerSec}
                  width={Math.max(14, item.duration * zoomPxPerSec)}
                  label={item.effect}
                  enabled={item.enabled}
                  selected={selected?.track === 'vfx' && selected.id === item.id}
                  colorClasses="bg-violet-500/20 border-violet-500/50 text-violet-100"
                  onSelect={() => {
                    setSelected({ track: 'vfx', id: item.id });
                    setInspectorTab('item');
                    seekToOriginalTime(item.start);
                  }}
                  onToggle={() => handleToggleItem('vfx', item.id)}
                />
              ))}
            </TrackRow>

            <TrackRow
              label="SFX"
              accentClass="text-emerald-400"
              widthPx={timelineWidthPx}
              playheadPx={currentOriginalSeconds * zoomPxPerSec}
            >
              {edl.sfx.map((item) => (
                <TimelineClip
                  key={item.id}
                  left={item.time * zoomPxPerSec}
                  width={Math.max(54, 0.8 * zoomPxPerSec)}
                  label={item.sound}
                  enabled={item.enabled}
                  selected={selected?.track === 'sfx' && selected.id === item.id}
                  colorClasses="bg-emerald-500/20 border-emerald-500/50 text-emerald-100"
                  onSelect={() => {
                    setSelected({ track: 'sfx', id: item.id });
                    setInspectorTab('item');
                    seekToOriginalTime(item.time);
                  }}
                  onToggle={() => handleToggleItem('sfx', item.id)}
                />
              ))}
            </TrackRow>

            <TrackRow
              label="Graphics"
              accentClass="text-amber-400"
              widthPx={timelineWidthPx}
              playheadPx={currentOriginalSeconds * zoomPxPerSec}
            >
              {edl.motionGraphics.map((mg) => (
                <TimelineClip
                  key={mg.id}
                  left={mg.start * zoomPxPerSec}
                  width={Math.max(18, mg.duration * zoomPxPerSec)}
                  label={mg.text}
                  enabled={mg.enabled}
                  selected={selected?.track === 'motionGraphics' && selected.id === mg.id}
                  colorClasses="bg-amber-500/20 border-amber-500/50 text-amber-100"
                  onSelect={() => {
                    setSelected({ track: 'motionGraphics', id: mg.id });
                    setInspectorTab('item');
                    seekToOriginalTime(mg.start);
                  }}
                  onToggle={() => handleToggleItem('motionGraphics', mg.id)}
                />
              ))}
            </TrackRow>
          </div>
        </div>
      </section>
    </div>
  );
};

const TrackRow: React.FC<{
  label: string;
  accentClass: string;
  widthPx: number;
  playheadPx: number;
  children: React.ReactNode;
}> = ({ label, accentClass, widthPx, playheadPx, children }) => (
  <div className="flex border-b border-white/5 h-10 hover:bg-white/[0.02]">
    <div className={`w-[140px] shrink-0 px-3 flex items-center text-xs font-medium border-r border-white/10 bg-[#13161D] ${accentClass}`}>
      {label}
    </div>
    <div style={{ width: widthPx }} className="relative h-full bg-[#0F1218]">
      {children}
      <div
        style={{ left: playheadPx }}
        className="absolute top-0 bottom-0 w-px bg-amber-400/70 pointer-events-none z-10"
      />
    </div>
  </div>
);

const TimelineClip: React.FC<{
  left: number;
  width: number;
  label: string;
  enabled: boolean;
  locked?: boolean;
  selected: boolean;
  colorClasses: string;
  onSelect: () => void;
  onToggle: () => void;
}> = ({ left, width, label, enabled, locked, selected, colorClasses, onSelect, onToggle }) => (
  <div
    style={{ left, width }}
    onClick={onSelect}
    className={`absolute top-1.5 bottom-1.5 rounded border px-1.5 flex items-center justify-between gap-1 text-[11px] cursor-pointer transition-opacity select-none overflow-hidden ${colorClasses} ${
      enabled ? 'opacity-100' : 'opacity-35 line-through'
    } ${selected ? 'ring-2 ring-amber-400 z-10' : ''}`}
  >
    <span dir="auto" className="truncate font-medium inline-flex items-center gap-1">
      {locked && <Lock className="w-2.5 h-2.5 shrink-0 text-amber-300" />}
      <span className="truncate">{label}</span>
    </span>
    <button
      type="button"
      title={enabled ? 'Disable item' : 'Enable item'}
      onClick={(e) => {
        e.stopPropagation();
        onToggle();
      }}
      className="shrink-0 opacity-75 hover:opacity-100 cursor-pointer"
    >
      {enabled ? <Eye className="w-3 h-3" /> : <EyeOff className="w-3 h-3" />}
    </button>
  </div>
);

/* --- Inspector Sub-Forms --- */

const CutInspectorForm: React.FC<{
  item: CutItem;
  onChange: (patch: Record<string, unknown>) => void;
  onPreviewCutJoin: () => void;
}> = ({ item, onChange, onPreviewCutJoin }) => {
  const resolvedSource: CutSource =
    item.source ?? (item.reason === 'silence' || item.reason === 'dead_air' ? 'audio' : 'ai');

  return (
    <div className="space-y-3">
      <div className="flex items-center justify-between gap-2 p-2 rounded bg-[#0B0D11] border border-white/10 text-[11px] font-mono tabular-nums">
        <span className="text-slate-300">
          Source:{' '}
          <strong className="text-amber-300 uppercase">{resolvedSource}</strong>
        </span>
        {typeof item.avgDb === 'number' && typeof item.maxDb === 'number' ? (
          <span className="text-teal-300">
            avg {item.avgDb.toFixed(1)} dB · peak {item.maxDb.toFixed(1)} dB
          </span>
        ) : (
          <span className="text-slate-500">no dB stats</span>
        )}
      </div>

      <div className="grid grid-cols-2 gap-3">
        <label className="block">
          <span className="block text-xs text-slate-400 mb-1">Start (s)</span>
          <input
            type="number"
            step="0.05"
            dir="ltr"
            value={item.start}
            onChange={(e) => onChange({ start: Number(e.target.value) })}
            className="w-full px-2.5 py-1.5 rounded bg-[#0B0D11] border border-white/10 text-xs font-mono text-slate-100"
          />
        </label>
        <label className="block">
          <span className="block text-xs text-slate-400 mb-1">End (s)</span>
          <input
            type="number"
            step="0.05"
            dir="ltr"
            value={item.end}
            onChange={(e) => onChange({ end: Number(e.target.value) })}
            className="w-full px-2.5 py-1.5 rounded bg-[#0B0D11] border border-white/10 text-xs font-mono text-slate-100"
          />
        </label>
      </div>

      <div className="grid grid-cols-2 gap-3">
        <label className="block">
          <span className="block text-xs text-slate-400 mb-1">Reason</span>
          <select
            value={item.reason}
            onChange={(e) => onChange({ reason: e.target.value as CutReason })}
            className="w-full px-2.5 py-1.5 rounded bg-[#0B0D11] border border-white/10 text-xs text-slate-100"
          >
            <option value="silence">silence</option>
            <option value="filler">filler</option>
            <option value="false_start">false_start</option>
            <option value="repeated_take">repeated_take</option>
            <option value="mistake">mistake</option>
            <option value="dead_air">dead_air</option>
            <option value="off_topic">off_topic</option>
          </select>
        </label>
        <label className="block">
          <span className="block text-xs text-slate-400 mb-1">Source Tag</span>
          <select
            value={resolvedSource}
            onChange={(e) => onChange({ source: e.target.value as CutSource })}
            className="w-full px-2.5 py-1.5 rounded bg-[#0B0D11] border border-white/10 text-xs text-slate-100"
          >
            <option value="audio">audio</option>
            <option value="ai">ai</option>
            <option value="manual">manual</option>
          </select>
        </label>
      </div>

      <label className="block">
        <span className="block text-xs text-slate-400 mb-1">Note</span>
        <input
          type="text"
          dir="auto"
          value={item.note ?? ''}
          onChange={(e) => onChange({ note: e.target.value })}
          className="w-full px-2.5 py-1.5 rounded bg-[#0B0D11] border border-white/10 text-xs text-slate-100"
        />
      </label>

      <label className="flex items-center gap-2 text-xs text-slate-200 cursor-pointer pt-1">
        <input
          type="checkbox"
          checked={Boolean(item.locked)}
          onChange={(e) => onChange({ locked: e.target.checked })}
          className="accent-amber-500 w-3.5 h-3.5"
        />
        <Lock className="w-3.5 h-3.5 text-amber-400" />
        <span>Lock cut (preserve on Silence Engine re-apply)</span>
      </label>

      <button
        type="button"
        onClick={onPreviewCutJoin}
        className="w-full inline-flex items-center justify-center gap-1.5 px-3 py-2 rounded-lg text-xs font-medium bg-[#0B0D11] border border-teal-500/40 text-teal-300 hover:bg-teal-500/15 cursor-pointer"
      >
        <Play className="w-3.5 h-3.5" />
        Preview Cut Join (1s before → 1s after)
      </button>
    </div>
  );
};

const SubtitleInspectorForm: React.FC<{
  item: SubtitleItem;
  onChange: (patch: Record<string, unknown>) => void;
}> = ({ item, onChange }) => {
  const fullText = item.words.map((w) => w.word).join(' ');

  const handleTextEdit = (nextText: string) => {
    const tokens = nextText.trim().split(/\s+/).filter(Boolean);
    if (tokens.length === 0) return;
    const totalDur = Math.max(0.2, item.end - item.start);
    const step = totalDur / tokens.length;
    const rebuilt = tokens.map((tok, i) => ({
      word: tok,
      start: Number((item.start + i * step).toFixed(2)),
      end: Number((item.start + (i + 1) * step).toFixed(2)),
      emphasis: item.words[i]?.emphasis ?? false,
    }));
    onChange({ words: rebuilt });
  };

  return (
    <div className="space-y-3">
      <div className="grid grid-cols-2 gap-3">
        <label className="block">
          <span className="block text-xs text-slate-400 mb-1">Start (s)</span>
          <input
            type="number"
            step="0.1"
            dir="ltr"
            value={item.start}
            onChange={(e) => onChange({ start: Number(e.target.value) })}
            className="w-full px-2.5 py-1.5 rounded bg-[#0B0D11] border border-white/10 text-xs font-mono text-slate-100"
          />
        </label>
        <label className="block">
          <span className="block text-xs text-slate-400 mb-1">End (s)</span>
          <input
            type="number"
            step="0.1"
            dir="ltr"
            value={item.end}
            onChange={(e) => onChange({ end: Number(e.target.value) })}
            className="w-full px-2.5 py-1.5 rounded bg-[#0B0D11] border border-white/10 text-xs font-mono text-slate-100"
          />
        </label>
      </div>
      <label className="block">
        <span className="block text-xs text-slate-400 mb-1">Caption Text (RTL/LTR Auto)</span>
        <textarea
          rows={3}
          dir="auto"
          value={fullText}
          onChange={(e) => handleTextEdit(e.target.value)}
          className="w-full px-2.5 py-2 rounded bg-[#0B0D11] border border-white/10 text-sm text-slate-100 leading-relaxed"
        />
      </label>
    </div>
  );
};

const VFXInspectorForm: React.FC<{
  item: VFXItem;
  onChange: (patch: Record<string, unknown>) => void;
}> = ({ item, onChange }) => (
  <div className="space-y-3">
    <div className="grid grid-cols-2 gap-3">
      <label className="block">
        <span className="block text-xs text-slate-400 mb-1">Start (s)</span>
        <input
          type="number"
          step="0.1"
          dir="ltr"
          value={item.start}
          onChange={(e) => onChange({ start: Number(e.target.value) })}
          className="w-full px-2.5 py-1.5 rounded bg-[#0B0D11] border border-white/10 text-xs font-mono text-slate-100"
        />
      </label>
      <label className="block">
        <span className="block text-xs text-slate-400 mb-1">Duration (s)</span>
        <input
          type="number"
          step="0.1"
          dir="ltr"
          value={item.duration}
          onChange={(e) => onChange({ duration: Number(e.target.value) })}
          className="w-full px-2.5 py-1.5 rounded bg-[#0B0D11] border border-white/10 text-xs font-mono text-slate-100"
        />
      </label>
    </div>
    <label className="block">
      <span className="block text-xs text-slate-400 mb-1">Effect</span>
      <select
        value={item.effect}
        onChange={(e) => onChange({ effect: e.target.value as VFXEffect })}
        className="w-full px-2.5 py-1.5 rounded bg-[#0B0D11] border border-white/10 text-xs text-slate-100"
      >
        {[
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
        ].map((eff) => (
          <option key={eff} value={eff}>
            {eff}
          </option>
        ))}
      </select>
    </label>
    <label className="block">
      <span className="block text-xs text-slate-400 mb-1">
        Intensity ({item.intensity.toFixed(2)})
      </span>
      <input
        type="range"
        min={0}
        max={1}
        step={0.05}
        value={item.intensity}
        onChange={(e) => onChange({ intensity: Number(e.target.value) })}
        className="w-full accent-violet-500"
      />
    </label>
    <label className="block">
      <span className="block text-xs text-slate-400 mb-1">Reason</span>
      <input
        type="text"
        dir="auto"
        value={item.reason}
        onChange={(e) => onChange({ reason: e.target.value })}
        className="w-full px-2.5 py-1.5 rounded bg-[#0B0D11] border border-white/10 text-xs text-slate-100"
      />
    </label>
  </div>
);

const SFXInspectorForm: React.FC<{
  item: SFXItem;
  onChange: (patch: Record<string, unknown>) => void;
}> = ({ item, onChange }) => (
  <div className="space-y-3">
    <label className="block">
      <span className="block text-xs text-slate-400 mb-1">Timestamp (s)</span>
      <input
        type="number"
        step="0.1"
        dir="ltr"
        value={item.time}
        onChange={(e) => onChange({ time: Number(e.target.value) })}
        className="w-full px-2.5 py-1.5 rounded bg-[#0B0D11] border border-white/10 text-xs font-mono text-slate-100"
      />
    </label>
    <label className="block">
      <span className="block text-xs text-slate-400 mb-1">Sound</span>
      <select
        value={item.sound}
        onChange={(e) => onChange({ sound: e.target.value as SFXSound })}
        className="w-full px-2.5 py-1.5 rounded bg-[#0B0D11] border border-white/10 text-xs text-slate-100"
      >
        {[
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
        ].map((s) => (
          <option key={s} value={s}>
            {s}
          </option>
        ))}
      </select>
    </label>
    <label className="block">
      <span className="block text-xs text-slate-400 mb-1">
        Volume ({Math.round(item.volume * 100)}%)
      </span>
      <input
        type="range"
        min={0}
        max={1}
        step={0.05}
        value={item.volume}
        onChange={(e) => onChange({ volume: Number(e.target.value) })}
        className="w-full accent-emerald-500"
      />
    </label>
  </div>
);

const MotionGraphicInspectorForm: React.FC<{
  item: MotionGraphicItem;
  onChange: (patch: Record<string, unknown>) => void;
}> = ({ item, onChange }) => (
  <div className="space-y-3">
    <div className="grid grid-cols-2 gap-3">
      <label className="block">
        <span className="block text-xs text-slate-400 mb-1">Start (s)</span>
        <input
          type="number"
          step="0.1"
          dir="ltr"
          value={item.start}
          onChange={(e) => onChange({ start: Number(e.target.value) })}
          className="w-full px-2.5 py-1.5 rounded bg-[#0B0D11] border border-white/10 text-xs font-mono text-slate-100"
        />
      </label>
      <label className="block">
        <span className="block text-xs text-slate-400 mb-1">Duration (s)</span>
        <input
          type="number"
          step="0.1"
          dir="ltr"
          value={item.duration}
          onChange={(e) => onChange({ duration: Number(e.target.value) })}
          className="w-full px-2.5 py-1.5 rounded bg-[#0B0D11] border border-white/10 text-xs font-mono text-slate-100"
        />
      </label>
    </div>
    <label className="block">
      <span className="block text-xs text-slate-400 mb-1">Primary Text (RTL/LTR Auto)</span>
      <input
        type="text"
        dir="auto"
        value={item.text}
        onChange={(e) => onChange({ text: e.target.value })}
        className="w-full px-2.5 py-1.5 rounded bg-[#0B0D11] border border-white/10 text-xs text-slate-100"
      />
    </label>
    <label className="block">
      <span className="block text-xs text-slate-400 mb-1">Subtext (Optional)</span>
      <input
        type="text"
        dir="auto"
        value={item.subtext ?? ''}
        onChange={(e) => onChange({ subtext: e.target.value })}
        className="w-full px-2.5 py-1.5 rounded bg-[#0B0D11] border border-white/10 text-xs text-slate-100"
      />
    </label>
    <div className="grid grid-cols-2 gap-3">
      <label className="block">
        <span className="block text-xs text-slate-400 mb-1">Kind</span>
        <select
          value={item.kind}
          onChange={(e) => onChange({ kind: e.target.value as MotionGraphicKind })}
          className="w-full px-2.5 py-1.5 rounded bg-[#0B0D11] border border-white/10 text-xs text-slate-100"
        >
          {['title', 'lower_third', 'callout', 'emoji_pop', 'keyword_highlight', 'chapter_card'].map(
            (k) => (
              <option key={k} value={k}>
                {k}
              </option>
            )
          )}
        </select>
      </label>
      <label className="block">
        <span className="block text-xs text-slate-400 mb-1">Position</span>
        <select
          value={item.position}
          onChange={(e) => onChange({ position: e.target.value as MotionGraphicPosition })}
          className="w-full px-2.5 py-1.5 rounded bg-[#0B0D11] border border-white/10 text-xs text-slate-100"
        >
          {[
            'top_left',
            'top_center',
            'top_right',
            'upper_third',
            'center',
            'bottom_left',
            'bottom_right',
            'lower_third_zone',
          ].map((p) => (
            <option key={p} value={p}>
              {p}
            </option>
          ))}
        </select>
      </label>
    </div>
    <label className="block">
      <span className="block text-xs text-slate-400 mb-1">Animation</span>
      <select
        value={item.animation}
        onChange={(e) => onChange({ animation: e.target.value as MotionGraphicAnimation })}
        className="w-full px-2.5 py-1.5 rounded bg-[#0B0D11] border border-white/10 text-xs text-slate-100"
      >
        {[
          'fade_up',
          'slide_left',
          'slide_right',
          'spring_pop',
          'typewriter',
          'scale_bounce',
          'wipe_reveal',
        ].map((a) => (
          <option key={a} value={a}>
            {a}
          </option>
        ))}
      </select>
    </label>
  </div>
);

const SceneInspectorForm: React.FC<{
  item: SceneItem;
  onChange: (patch: Record<string, unknown>) => void;
}> = ({ item, onChange }) => (
  <div className="space-y-3">
    <div className="grid grid-cols-2 gap-3">
      <label className="block">
        <span className="block text-xs text-slate-400 mb-1">Start (s)</span>
        <input
          type="number"
          step="0.1"
          dir="ltr"
          value={item.start}
          onChange={(e) => onChange({ start: Number(e.target.value) })}
          className="w-full px-2.5 py-1.5 rounded bg-[#0B0D11] border border-white/10 text-xs font-mono text-slate-100"
        />
      </label>
      <label className="block">
        <span className="block text-xs text-slate-400 mb-1">End (s)</span>
        <input
          type="number"
          step="0.1"
          dir="ltr"
          value={item.end}
          onChange={(e) => onChange({ end: Number(e.target.value) })}
          className="w-full px-2.5 py-1.5 rounded bg-[#0B0D11] border border-white/10 text-xs font-mono text-slate-100"
        />
      </label>
    </div>
    <label className="block">
      <span className="block text-xs text-slate-400 mb-1">Description (RTL/LTR Auto)</span>
      <textarea
        rows={3}
        dir="auto"
        value={item.description}
        onChange={(e) => onChange({ description: e.target.value })}
        className="w-full px-2.5 py-1.5 rounded bg-[#0B0D11] border border-white/10 text-xs text-slate-100"
      />
    </label>
  </div>
);
