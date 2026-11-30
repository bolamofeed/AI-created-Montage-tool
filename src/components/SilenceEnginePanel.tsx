import React, { useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  Check,
  Copy,
  FileAudio,
  Sliders,
  Sparkles,
  Upload,
  Wand2,
} from 'lucide-react';
import type {
  CutItem,
  LevelEnvelope,
  SilenceMode,
  SilenceSettings,
} from '../types/edl';
import {
  FFMPEG_LEVELS_COMMAND,
  FFMPEG_SILENCEDETECT_COMMAND,
  MAX_DB_CEIL,
  MIN_DB_FLOOR,
  SILENCE_PRESETS,
  autoCalibrate,
  extractLevels,
  parseFfmpegLevelsText,
  parseFfmpegSilenceDetectLog,
  type RepeatCandidate,
} from '../utils/silenceEngine';

interface SilenceEnginePanelProps {
  envelope: LevelEnvelope | null;
  silenceSettings: SilenceSettings;
  videoDuration: number;
  videoFile: File | null;
  previewCuts: CutItem[];
  repeatCandidates: RepeatCandidate[];
  hasTranscript: boolean;
  onUpdateSilenceSettings: (patch: Partial<SilenceSettings>) => void;
  onSetEnvelope: (next: LevelEnvelope) => void;
  onResetSyntheticEnvelope: () => void;
  onApplyToTimeline: () => void;
  onScanRepeats: () => void;
  onAcceptRepeatCandidate: (candidate: RepeatCandidate) => void;
  onDismissRepeatCandidate: (id: string) => void;
  onSeekOriginalTime: (origTime: number) => void;
}

type ImportModeTab = 'levels' | 'silencedetect' | 'browser';

export const SilenceEnginePanel: React.FC<SilenceEnginePanelProps> = ({
  envelope,
  silenceSettings,
  videoDuration,
  videoFile,
  previewCuts,
  repeatCandidates,
  hasTranscript,
  onUpdateSilenceSettings,
  onSetEnvelope,
  onResetSyntheticEnvelope,
  onApplyToTimeline,
  onScanRepeats,
  onAcceptRepeatCandidate,
  onDismissRepeatCandidate,
  onSeekOriginalTime,
}) => {
  const levelsFileRef = useRef<HTMLInputElement | null>(null);
  const silenceLogFileRef = useRef<HTMLInputElement | null>(null);

  const [sourcePanel, setSourcePanel] = useState<ImportModeTab>('levels');
  const [pasteText, setPasteText] = useState('');
  const [importError, setImportError] = useState<string | null>(null);
  const [importInfo, setImportInfo] = useState<string | null>(null);
  const [copiedCmd, setCopiedCmd] = useState<'levels' | 'silence' | null>(null);
  const [browserExtractMsg, setBrowserExtractMsg] = useState<string | null>(null);

  const isSilenceDetectSource = envelope?.source === 'ffmpeg-silencedetect';

  const calibration = useMemo(
    () => (envelope ? autoCalibrate(envelope) : null),
    [envelope]
  );

  // Live summary metrics
  const summary = useMemo(() => {
    const removedSec = previewCuts.reduce((acc, c) => acc + Math.max(0, c.end - c.start), 0);
    const pct = videoDuration > 0 ? (removedSec / videoDuration) * 100 : 0;
    const newTotal = Math.max(0, videoDuration - removedSec);
    return {
      count: previewCuts.length,
      removedSec,
      pct,
      newTotal,
    };
  }, [previewCuts, videoDuration]);

  const tooMuchRemoved = summary.pct > 60;
  const zeroSilencesFound = Boolean(envelope) && summary.count === 0;

  const copyCommand = async (kind: 'levels' | 'silence') => {
    const text = kind === 'levels' ? FFMPEG_LEVELS_COMMAND : FFMPEG_SILENCEDETECT_COMMAND;
    try {
      await navigator.clipboard.writeText(text);
      setCopiedCmd(kind);
      window.setTimeout(() => setCopiedCmd(null), 1600);
    } catch {
      // Clipboard blocked in iframe fallback ignored
    }
  };

  const handleImportLevelsText = (raw: string) => {
    setImportError(null);
    setImportInfo(null);
    try {
      const parsed = parseFfmpegLevelsText(raw, envelope?.hopSec ?? 0.01);
      onSetEnvelope(parsed.envelope);
      const durDiff = Math.abs(parsed.parsedDurationSec - videoDuration);
      setImportInfo(
        `Imported ${parsed.frameCount.toLocaleString()} RMS samples (${parsed.parsedDurationSec.toFixed(1)}s parsed${
          durDiff > 2 ? ` · video is ${videoDuration.toFixed(1)}s` : ' · matches video duration'
        }).`
      );
      setPasteText('');
    } catch (err) {
      setImportError(err instanceof Error ? err.message : 'Failed to parse levels.txt.');
    }
  };

  const handleImportSilenceDetectText = (raw: string) => {
    setImportError(null);
    setImportInfo(null);
    try {
      const parsed = parseFfmpegSilenceDetectLog(raw, videoDuration);
      onSetEnvelope(parsed.envelope);
      setImportInfo(
        `Imported ${parsed.intervals.length} silencedetect interval(s) (${parsed.parsedDurationSec.toFixed(1)}s). dB slider disabled for this source.`
      );
      setPasteText('');
    } catch (err) {
      setImportError(err instanceof Error ? err.message : 'Failed to parse silence.log.');
    }
  };

  const handleBrowserExtract = async () => {
    const dummy = videoFile ?? new File([], 'sample.mp4', { type: 'video/mp4' });
    const res = await extractLevels(dummy, (_pct, msg) => setBrowserExtractMsg(msg));
    setBrowserExtractMsg(res.message);
  };

  const handleAutoCalibrate = () => {
    if (!calibration) return;
    onUpdateSilenceSettings({
      dbRange: {
        minDb: silenceSettings.dbRange.minDb,
        maxDb: Math.max(silenceSettings.dbRange.minDb + 2, calibration.suggestedMaxDb),
      },
    });
  };

  const minDb = silenceSettings.dbRange.minDb;
  const maxDb = silenceSettings.dbRange.maxDb;

  const maxHistCount = useMemo(() => {
    if (!calibration) return 1;
    return Math.max(1, ...calibration.histogram.map((b) => b.count));
  }, [calibration]);

  return (
    <div className="space-y-4 text-xs">
      {/* 1. Level Source Picker */}
      <div className="space-y-2 pb-3 border-b border-white/10">
        <div className="flex items-center justify-between gap-2">
          <span className="font-medium text-slate-200 flex items-center gap-1.5">
            <FileAudio className="w-3.5 h-3.5 text-teal-400" />
            Audio Level Source
          </span>
          <span className="font-mono text-[11px] text-slate-400 tabular-nums">
            {envelope ? `${envelope.source} · ${(envelope.duration ?? videoDuration).toFixed(1)}s` : 'none'}
          </span>
        </div>

        <div className="grid grid-cols-4 gap-1 bg-[#0B0D11] p-1 rounded-lg border border-white/10">
          <button
            type="button"
            onClick={() => {
              setImportError(null);
              setImportInfo('Using synthetic sample envelope (offline).');
              onResetSyntheticEnvelope();
            }}
            className={`px-2 py-1 rounded text-[11px] font-medium whitespace-nowrap cursor-pointer ${
              envelope?.source === 'synthetic'
                ? 'bg-[#1A1E28] text-amber-400'
                : 'text-slate-400 hover:text-slate-200'
            }`}
          >
            Synthetic
          </button>
          <button
            type="button"
            onClick={() => {
              setSourcePanel('levels');
              setImportError(null);
            }}
            className={`px-2 py-1 rounded text-[11px] font-medium whitespace-nowrap cursor-pointer ${
              sourcePanel === 'levels'
                ? 'bg-[#1A1E28] text-teal-300'
                : 'text-slate-400 hover:text-slate-200'
            }`}
          >
            levels.txt
          </button>
          <button
            type="button"
            onClick={() => {
              setSourcePanel('silencedetect');
              setImportError(null);
            }}
            className={`px-2 py-1 rounded text-[11px] font-medium whitespace-nowrap cursor-pointer ${
              sourcePanel === 'silencedetect'
                ? 'bg-[#1A1E28] text-teal-300'
                : 'text-slate-400 hover:text-slate-200'
            }`}
          >
            silencedetect
          </button>
          <button
            type="button"
            onClick={() => {
              setSourcePanel('browser');
              void handleBrowserExtract();
            }}
            className={`px-2 py-1 rounded text-[11px] font-medium whitespace-nowrap cursor-pointer ${
              sourcePanel === 'browser'
                ? 'bg-[#1A1E28] text-amber-300'
                : 'text-slate-400 hover:text-slate-200'
            }`}
          >
            Browser
          </button>
        </div>

        {sourcePanel === 'levels' && (
          <div className="space-y-2 bg-[#0B0D11] p-2.5 rounded-lg border border-white/10">
            <div className="flex items-center justify-between gap-2 text-[11px] text-slate-300">
              <span>FFmpeg RMS levels (best for 2 GB files, zero browser RAM):</span>
              <button
                type="button"
                onClick={() => copyCommand('levels')}
                className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-[#13161D] border border-white/10 text-teal-300 hover:border-teal-400/50 whitespace-nowrap cursor-pointer"
              >
                {copiedCmd === 'levels' ? <Check className="w-3 h-3" /> : <Copy className="w-3 h-3" />}
                {copiedCmd === 'levels' ? 'Copied' : 'Copy'}
              </button>
            </div>
            <pre className="p-2 rounded bg-[#07090C] border border-white/10 text-[10px] font-mono text-slate-300 overflow-x-auto whitespace-pre-wrap break-all">
              {FFMPEG_LEVELS_COMMAND}
            </pre>
            <div className="flex items-center gap-2">
              <input
                ref={levelsFileRef}
                type="file"
                accept=".txt,.log,text/plain"
                className="hidden"
                onChange={(e) => {
                  const f = e.target.files?.[0];
                  if (f) {
                    void f.text().then(handleImportLevelsText);
                  }
                }}
              />
              <button
                type="button"
                onClick={() => levelsFileRef.current?.click()}
                className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded bg-[#13161D] border border-white/10 text-slate-200 hover:border-teal-400/50 whitespace-nowrap cursor-pointer"
              >
                <Upload className="w-3 h-3 text-teal-400" />
                Pick levels.txt
              </button>
              <button
                type="button"
                disabled={!pasteText.trim()}
                onClick={() => handleImportLevelsText(pasteText)}
                className="px-2.5 py-1.5 rounded bg-teal-500 text-slate-950 font-semibold hover:bg-teal-400 disabled:opacity-40 whitespace-nowrap cursor-pointer"
              >
                Parse Pasted
              </button>
            </div>
            <textarea
              rows={2}
              dir="ltr"
              value={pasteText}
              onChange={(e) => setPasteText(e.target.value)}
              placeholder="Or paste levels.txt contents here..."
              className="w-full px-2 py-1.5 rounded bg-[#07090C] border border-white/10 text-[11px] font-mono text-slate-200 focus:outline-none focus:border-teal-400"
            />
          </div>
        )}

        {sourcePanel === 'silencedetect' && (
          <div className="space-y-2 bg-[#0B0D11] p-2.5 rounded-lg border border-white/10">
            <div className="flex items-center justify-between gap-2 text-[11px] text-slate-300">
              <span>Quick silencedetect log fallback (no waveform):</span>
              <button
                type="button"
                onClick={() => copyCommand('silence')}
                className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-[#13161D] border border-white/10 text-teal-300 hover:border-teal-400/50 whitespace-nowrap cursor-pointer"
              >
                {copiedCmd === 'silence' ? <Check className="w-3 h-3" /> : <Copy className="w-3 h-3" />}
                {copiedCmd === 'silence' ? 'Copied' : 'Copy'}
              </button>
            </div>
            <pre className="p-2 rounded bg-[#07090C] border border-white/10 text-[10px] font-mono text-slate-300 overflow-x-auto whitespace-pre-wrap break-all">
              {FFMPEG_SILENCEDETECT_COMMAND}
            </pre>
            <div className="flex items-center gap-2">
              <input
                ref={silenceLogFileRef}
                type="file"
                accept=".log,.txt,text/plain"
                className="hidden"
                onChange={(e) => {
                  const f = e.target.files?.[0];
                  if (f) {
                    void f.text().then(handleImportSilenceDetectText);
                  }
                }}
              />
              <button
                type="button"
                onClick={() => silenceLogFileRef.current?.click()}
                className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded bg-[#13161D] border border-white/10 text-slate-200 hover:border-teal-400/50 whitespace-nowrap cursor-pointer"
              >
                <Upload className="w-3 h-3 text-teal-400" />
                Pick silence.log
              </button>
              <button
                type="button"
                disabled={!pasteText.trim()}
                onClick={() => handleImportSilenceDetectText(pasteText)}
                className="px-2.5 py-1.5 rounded bg-teal-500 text-slate-950 font-semibold hover:bg-teal-400 disabled:opacity-40 whitespace-nowrap cursor-pointer"
              >
                Parse Log
              </button>
            </div>
            <textarea
              rows={2}
              dir="ltr"
              value={pasteText}
              onChange={(e) => setPasteText(e.target.value)}
              placeholder="Or paste silence.log lines here..."
              className="w-full px-2 py-1.5 rounded bg-[#07090C] border border-white/10 text-[11px] font-mono text-slate-200 focus:outline-none focus:border-teal-400"
            />
          </div>
        )}

        {sourcePanel === 'browser' && (
          <div className="p-2.5 rounded-lg bg-[#0B0D11] border border-amber-500/30 text-[11px] text-amber-200">
            {browserExtractMsg ||
              'In-browser extraction is not available yet (Stage 3 ffmpeg.wasm audio step).'}
          </div>
        )}

        {importError && (
          <div className="px-2.5 py-2 rounded bg-red-500/10 border border-red-500/30 text-[11px] text-red-300">
            {importError}
          </div>
        )}
        {importInfo && (
          <div className="px-2.5 py-2 rounded bg-teal-500/10 border border-teal-500/30 text-[11px] text-teal-200">
            {importInfo}
          </div>
        )}
      </div>

      {/* 2. Histogram + Dual-Handle dB Range Slider */}
      <div className="space-y-2 pb-3 border-b border-white/10">
        <div className="flex items-center justify-between gap-2">
          <span className="font-medium text-slate-200 flex items-center gap-1.5">
            <Sliders className="w-3.5 h-3.5 text-amber-400" />
            Removal dB Range
          </span>
          <button
            type="button"
            disabled={!calibration || isSilenceDetectSource}
            onClick={handleAutoCalibrate}
            className="inline-flex items-center gap-1 px-2.5 py-1 rounded bg-[#0B0D11] border border-teal-500/40 text-teal-300 hover:bg-teal-500/15 disabled:opacity-40 whitespace-nowrap cursor-pointer"
          >
            <Wand2 className="w-3 h-3" />
            Auto-calibrate
          </button>
        </div>

        {isSilenceDetectSource && (
          <div className="px-2.5 py-1.5 rounded bg-amber-500/10 border border-amber-500/30 text-[11px] text-amber-200">
            dB range slider disabled for silencedetect import (only padding, min-length, and protection rules apply).
          </div>
        )}

        {/* Histogram SVG with selected dB band + Auto-calibrated suggestion marker */}
        <div className={`relative bg-[#0B0D11] border border-white/10 rounded-lg p-2 ${isSilenceDetectSource ? 'opacity-45 pointer-events-none' : ''}`}>
          <svg viewBox="0 0 121 48" preserveAspectRatio="none" className="w-full h-14 block">
            {/* Selected range shaded band */}
            <rect
              x={minDb - MIN_DB_FLOOR}
              y={0}
              width={Math.max(1, maxDb - minDb)}
              height={48}
              fill="rgba(245, 158, 11, 0.16)"
            />
            {calibration?.histogram.map((bin, idx) => {
              const h = (bin.count / maxHistCount) * 44;
              const inside = bin.db >= minDb && bin.db <= maxDb;
              return (
                <rect
                  key={bin.db}
                  x={idx}
                  y={48 - h}
                  width={0.9}
                  height={h}
                  fill={inside ? '#F59E0B' : '#14B8A6'}
                  opacity={inside ? 0.9 : 0.55}
                />
              );
            })}
            {/* Auto-calibrated marker */}
            {calibration && (
              <line
                x1={calibration.suggestedMaxDb - MIN_DB_FLOOR}
                y1={0}
                x2={calibration.suggestedMaxDb - MIN_DB_FLOOR}
                y2={48}
                stroke="#38BDF8"
                strokeWidth={0.9}
                strokeDasharray="2 1.5"
              />
            )}
          </svg>

          {/* Dual-handle overlay sliders (-120 to 0 dB) */}
          <div className="relative h-6 mt-1 flex items-center">
            <div className="absolute left-0 right-0 h-1.5 rounded bg-white/10" />
            <div
              className="absolute h-1.5 rounded bg-amber-400/75"
              style={{
                left: `${((minDb - MIN_DB_FLOOR) / 120) * 100}%`,
                width: `${((maxDb - minDb) / 120) * 100}%`,
              }}
            />
            <input
              type="range"
              aria-label="Minimum removal dB"
              min={MIN_DB_FLOOR}
              max={MAX_DB_CEIL - 2}
              step={1}
              value={minDb}
              disabled={isSilenceDetectSource}
              onChange={(e) => {
                const nextMin = Math.min(Number(e.target.value), maxDb - 2);
                onUpdateSilenceSettings({ dbRange: { minDb: nextMin, maxDb } });
              }}
              className="dual-range-thumb absolute inset-0 w-full appearance-none bg-transparent pointer-events-none cursor-pointer"
              style={{ zIndex: minDb > -30 ? 4 : 2 }}
            />
            <input
              type="range"
              aria-label="Maximum removal dB"
              min={MIN_DB_FLOOR + 2}
              max={MAX_DB_CEIL}
              step={1}
              value={maxDb}
              disabled={isSilenceDetectSource}
              onChange={(e) => {
                const nextMax = Math.max(Number(e.target.value), minDb + 2);
                onUpdateSilenceSettings({ dbRange: { minDb, maxDb: nextMax } });
              }}
              className="dual-range-thumb absolute inset-0 w-full appearance-none bg-transparent pointer-events-none cursor-pointer"
              style={{ zIndex: 3 }}
            />
          </div>

          <div className="flex items-center justify-between text-[11px] font-mono tabular-nums text-slate-400 mt-1">
            <span>-120 dB</span>
            <span className="text-amber-300 font-semibold">
              Range: {minDb} to {maxDb} dB
            </span>
            <span>0 dB</span>
          </div>
          {calibration && (
            <div className="flex items-center justify-between text-[10px] font-mono tabular-nums text-slate-400 mt-1 pt-1 border-t border-white/5">
              <span>Noise floor ~{calibration.noiseFloorDb} dB</span>
              <span className="text-sky-300">Suggested max: {calibration.suggestedMaxDb} dB</span>
              <span>Speech ~{calibration.speechLevelDb} dB</span>
            </div>
          )}
        </div>

        {/* Starting point presets */}
        <div className="space-y-1">
          <div className="text-[11px] text-slate-400">
            Starting point presets (starting points only — adjust slider or Auto-calibrate):
          </div>
          <div className="grid grid-cols-3 gap-1.5">
            {SILENCE_PRESETS.map((p) => {
              const active = minDb === p.minDb && maxDb === p.maxDb;
              return (
                <button
                  key={p.id}
                  type="button"
                  disabled={isSilenceDetectSource}
                  title={p.description}
                  onClick={() =>
                    onUpdateSilenceSettings({ dbRange: { minDb: p.minDb, maxDb: p.maxDb } })
                  }
                  className={`px-2 py-1.5 rounded border text-[11px] font-medium whitespace-nowrap cursor-pointer disabled:opacity-40 ${
                    active
                      ? 'bg-amber-500/20 border-amber-400 text-amber-300'
                      : 'bg-[#0B0D11] border-white/10 text-slate-300 hover:border-amber-500/40'
                  }`}
                >
                  {p.label}
                </button>
              );
            })}
          </div>
        </div>
      </div>

      {/* 3. Mode & Numeric Settings */}
      <div className="space-y-3 pb-3 border-b border-white/10">
        <div className="grid grid-cols-2 gap-1.5 bg-[#0B0D11] p-1 rounded-lg border border-white/10">
          {(
            [
              ['remove_all', 'Remove all'],
              ['shorten_pauses', 'Shorten pauses'],
            ] as Array<[SilenceMode, string]>
          ).map(([m, label]) => (
            <button
              key={m}
              type="button"
              onClick={() => onUpdateSilenceSettings({ mode: m })}
              className={`px-2.5 py-1.5 rounded text-xs font-medium whitespace-nowrap cursor-pointer ${
                silenceSettings.mode === m
                  ? 'bg-[#1A1E28] text-amber-400'
                  : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              {label}
            </button>
          ))}
        </div>

        <div className="grid grid-cols-2 gap-2.5">
          <label className="block">
            <span className="block text-[11px] text-slate-400 mb-1">Min dB</span>
            <input
              type="number"
              min={-120}
              max={-2}
              step={1}
              dir="ltr"
              disabled={isSilenceDetectSource}
              value={silenceSettings.dbRange.minDb}
              onChange={(e) =>
                onUpdateSilenceSettings({
                  dbRange: {
                    minDb: Math.min(Number(e.target.value), maxDb - 1),
                    maxDb,
                  },
                })
              }
              className="w-full px-2 py-1 rounded bg-[#0B0D11] border border-white/10 text-xs font-mono tabular-nums text-slate-100 disabled:opacity-40"
            />
          </label>
          <label className="block">
            <span className="block text-[11px] text-slate-400 mb-1">Max dB</span>
            <input
              type="number"
              min={-118}
              max={0}
              step={1}
              dir="ltr"
              disabled={isSilenceDetectSource}
              value={silenceSettings.dbRange.maxDb}
              onChange={(e) =>
                onUpdateSilenceSettings({
                  dbRange: {
                    minDb,
                    maxDb: Math.max(minDb + 1, Number(e.target.value)),
                  },
                })
              }
              className="w-full px-2 py-1 rounded bg-[#0B0D11] border border-white/10 text-xs font-mono tabular-nums text-slate-100 disabled:opacity-40"
            />
          </label>
          <label className="block">
            <span className="block text-[11px] text-slate-400 mb-1">Hysteresis (dB)</span>
            <input
              type="number"
              min={0}
              max={20}
              step={0.5}
              dir="ltr"
              disabled={isSilenceDetectSource}
              value={silenceSettings.hysteresisDb}
              onChange={(e) =>
                onUpdateSilenceSettings({ hysteresisDb: Math.max(0, Number(e.target.value)) })
              }
              className="w-full px-2 py-1 rounded bg-[#0B0D11] border border-white/10 text-xs font-mono tabular-nums text-slate-100 disabled:opacity-40"
            />
          </label>
          <label className="block">
            <span className="block text-[11px] text-slate-400 mb-1">Min silence (s)</span>
            <input
              type="number"
              min={0.1}
              max={10}
              step={0.05}
              dir="ltr"
              value={silenceSettings.minSilenceSec}
              onChange={(e) =>
                onUpdateSilenceSettings({ minSilenceSec: Math.max(0.1, Number(e.target.value)) })
              }
              className="w-full px-2 py-1 rounded bg-[#0B0D11] border border-white/10 text-xs font-mono tabular-nums text-slate-100"
            />
          </label>
          <label className="block">
            <span className="block text-[11px] text-slate-400 mb-1">Pad before speech (s)</span>
            <input
              type="number"
              min={0}
              max={1}
              step={0.01}
              dir="ltr"
              value={silenceSettings.padBeforeSpeechSec}
              onChange={(e) =>
                onUpdateSilenceSettings({
                  padBeforeSpeechSec: Math.max(0, Number(e.target.value)),
                })
              }
              className="w-full px-2 py-1 rounded bg-[#0B0D11] border border-white/10 text-xs font-mono tabular-nums text-slate-100"
            />
          </label>
          <label className="block">
            <span className="block text-[11px] text-slate-400 mb-1">Pad after speech (s)</span>
            <input
              type="number"
              min={0}
              max={1}
              step={0.01}
              dir="ltr"
              value={silenceSettings.padAfterSpeechSec}
              onChange={(e) =>
                onUpdateSilenceSettings({
                  padAfterSpeechSec: Math.max(0, Number(e.target.value)),
                })
              }
              className="w-full px-2 py-1 rounded bg-[#0B0D11] border border-white/10 text-xs font-mono tabular-nums text-slate-100"
            />
          </label>
          <label className="block">
            <span className="block text-[11px] text-slate-400 mb-1">Keep pause (s)</span>
            <input
              type="number"
              min={0}
              max={2}
              step={0.05}
              dir="ltr"
              disabled={silenceSettings.mode !== 'shorten_pauses'}
              value={silenceSettings.keepPauseSec}
              onChange={(e) =>
                onUpdateSilenceSettings({ keepPauseSec: Math.max(0, Number(e.target.value)) })
              }
              className="w-full px-2 py-1 rounded bg-[#0B0D11] border border-white/10 text-xs font-mono tabular-nums text-slate-100 disabled:opacity-40"
            />
          </label>
          <label className="block">
            <span className="block text-[11px] text-slate-400 mb-1">Crossfade (frames)</span>
            <input
              type="number"
              min={0}
              max={15}
              step={1}
              dir="ltr"
              value={silenceSettings.crossfadeFrames}
              onChange={(e) =>
                onUpdateSilenceSettings({
                  crossfadeFrames: Math.max(0, Math.round(Number(e.target.value))),
                })
              }
              className="w-full px-2 py-1 rounded bg-[#0B0D11] border border-white/10 text-xs font-mono tabular-nums text-slate-100"
            />
          </label>
        </div>

        {/* Feature toggles */}
        <div className="space-y-1.5 pt-1">
          <label className="flex items-center gap-2 text-slate-200 cursor-pointer">
            <input
              type="checkbox"
              checked={silenceSettings.protectWords}
              onChange={(e) => onUpdateSilenceSettings({ protectWords: e.target.checked })}
              className="accent-teal-400 w-3.5 h-3.5"
            />
            <span>Protect transcript words (never cut inside speech)</span>
          </label>
          <label className="flex items-center gap-2 text-slate-200 cursor-pointer">
            <input
              type="checkbox"
              checked={silenceSettings.protectPunchlinePauses}
              onChange={(e) =>
                onUpdateSilenceSettings({ protectPunchlinePauses: e.target.checked })
              }
              className="accent-teal-400 w-3.5 h-3.5"
            />
            <span>Protect punchline pauses (0.6s before key beats)</span>
          </label>
          <label className="flex items-center gap-2 text-slate-200 cursor-pointer">
            <input
              type="checkbox"
              checked={silenceSettings.snapToQuietPoint}
              onChange={(e) => onUpdateSilenceSettings({ snapToQuietPoint: e.target.checked })}
              className="accent-teal-400 w-3.5 h-3.5"
            />
            <span>Snap edges to quiet point (±80 ms) &amp; frame grid</span>
          </label>
          <label className="flex items-center gap-2 text-slate-300 cursor-pointer">
            <input
              type="checkbox"
              checked={silenceSettings.enabled}
              onChange={(e) => onUpdateSilenceSettings({ enabled: e.target.checked })}
              className="accent-amber-400 w-3.5 h-3.5"
            />
            <span>Gemini omits silence/dead_air (semantic cuts only)</span>
          </label>
        </div>
      </div>

      {/* 4. Live Summary + Warnings + Apply */}
      <div className="space-y-2.5">
        <div className="p-2.5 rounded-lg bg-[#0B0D11] border border-white/10 flex items-center justify-between gap-2 font-mono tabular-nums text-[11px]">
          <div>
            <span className="text-amber-300 font-semibold">{summary.count} cuts</span>
            <span className="text-slate-600 mx-1.5">·</span>
            <span className="text-slate-200">
              {summary.removedSec.toFixed(1)}s removed ({summary.pct.toFixed(0)}%)
            </span>
          </div>
          <div className="text-teal-300">New: {summary.newTotal.toFixed(1)}s</div>
        </div>

        {(tooMuchRemoved || zeroSilencesFound) && (
          <div className="p-2.5 rounded-lg bg-amber-500/15 border border-amber-500/35 text-[11px] text-amber-200 flex items-start justify-between gap-2">
            <div className="flex items-start gap-2">
              <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5 text-amber-300" />
              <span>
                {tooMuchRemoved
                  ? `Threshold removes ${summary.pct.toFixed(0)}% of the video (>60%). Consider lowering Max dB or running Auto-calibrate.`
                  : 'No silences matched the current dB range. Try raising Max dB or running Auto-calibrate.'}
              </span>
            </div>
            {calibration && !isSilenceDetectSource && (
              <button
                type="button"
                onClick={handleAutoCalibrate}
                className="px-2 py-1 rounded bg-amber-500 text-slate-950 font-semibold whitespace-nowrap shrink-0 cursor-pointer"
              >
                Auto-calibrate
              </button>
            )}
          </div>
        )}

        <button
          type="button"
          disabled={!envelope}
          onClick={onApplyToTimeline}
          className="w-full py-2 px-4 rounded-lg text-xs font-semibold bg-amber-500 text-slate-950 hover:bg-amber-400 disabled:opacity-40 cursor-pointer"
        >
          Apply to timeline (keeps AI &amp; locked cuts)
        </button>
      </div>

      {/* 5. Optional Local Repeat Detector */}
      <div className="pt-3 border-t border-white/10 space-y-2">
        <div className="flex items-center justify-between gap-2">
          <span className="font-medium text-slate-200 flex items-center gap-1.5">
            <Sparkles className="w-3.5 h-3.5 text-teal-400" />
            Local Repeat Detector (Review Only)
          </span>
          <button
            type="button"
            disabled={!hasTranscript}
            onClick={onScanRepeats}
            className="px-2.5 py-1 rounded bg-[#0B0D11] border border-white/10 text-teal-300 hover:border-teal-400/50 disabled:opacity-40 whitespace-nowrap cursor-pointer"
          >
            Scan Transcript
          </button>
        </div>

        {repeatCandidates.length > 0 ? (
          <div className="space-y-2">
            {repeatCandidates.map((cand) => (
              <div
                key={cand.id}
                className="p-2.5 rounded-lg bg-[#0B0D11] border border-white/10 space-y-1.5"
              >
                <div className="flex items-center justify-between gap-2 text-[11px] font-mono tabular-nums text-slate-400">
                  <button
                    type="button"
                    onClick={() => onSeekOriginalTime(cand.start)}
                    className="text-amber-300 hover:underline cursor-pointer"
                  >
                    {cand.start.toFixed(1)}s – {cand.end.toFixed(1)}s (gap {cand.gapSec}s)
                  </button>
                  <span className="text-teal-300">needs review</span>
                </div>
                <div dir="auto" className="text-[11px] text-slate-300 line-clamp-2">
                  Earlier: &ldquo;{cand.earlierText}&rdquo;
                </div>
                <div dir="auto" className="text-[11px] text-slate-400 line-clamp-2">
                  Later kept: &ldquo;{cand.laterText}&rdquo;
                </div>
                <div className="flex items-center gap-2 pt-1">
                  <button
                    type="button"
                    onClick={() => onAcceptRepeatCandidate(cand)}
                    className="px-2.5 py-1 rounded bg-amber-500 text-slate-950 font-semibold hover:bg-amber-400 whitespace-nowrap cursor-pointer"
                  >
                    Apply Cut
                  </button>
                  <button
                    type="button"
                    onClick={() => onDismissRepeatCandidate(cand.id)}
                    className="px-2.5 py-1 rounded bg-[#13161D] border border-white/10 text-slate-300 hover:text-white whitespace-nowrap cursor-pointer"
                  >
                    Dismiss
                  </button>
                </div>
              </div>
            ))}
          </div>
        ) : (
          <p className="text-[11px] text-slate-400">
            Detects consecutive sentences starting with the same 3 words within 15s (keeps later take, never auto-applied).
          </p>
        )}
      </div>
    </div>
  );
};
