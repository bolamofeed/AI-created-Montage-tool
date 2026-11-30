import React, { useEffect, useRef } from 'react';
import type { CutItem, LevelEnvelope, SilenceSettings } from '../types/edl';
import { MIN_DB_FLOOR, sanitizeDbValue } from '../utils/silenceEngine';

interface AudioEnvelopeLaneProps {
  envelope: LevelEnvelope | null;
  silenceSettings: SilenceSettings;
  previewCuts: CutItem[];
  videoDuration: number;
  widthPx: number;
  playheadPx: number;
  zoomPxPerSec: number;
  onSeekOriginalTime: (origTime: number) => void;
}

export const AudioEnvelopeLane: React.FC<AudioEnvelopeLaneProps> = ({
  envelope,
  silenceSettings,
  previewCuts,
  videoDuration,
  widthPx,
  playheadPx,
  zoomPxPerSec,
  onSeekOriginalTime,
}) => {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const rowHeight = 46;

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const dpr = typeof window !== 'undefined' ? Math.min(2, window.devicePixelRatio || 1) : 1;
    canvas.width = Math.max(1, Math.floor(widthPx * dpr));
    canvas.height = Math.floor(rowHeight * dpr);
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, widthPx, rowHeight);

    const dbToY = (db: number) => {
      const clamped = Math.max(MIN_DB_FLOOR, Math.min(0, db));
      // -120 dB at bottom, 0 dB at top
      return rowHeight - ((clamped - MIN_DB_FLOOR) / 120) * (rowHeight - 4) - 2;
    };

    const isSilenceDetect = envelope?.source === 'ffmpeg-silencedetect';

    // 1. Shaded [minDb, maxDb] removal candidate band
    if (!isSilenceDetect) {
      const minDb = Math.min(silenceSettings.dbRange.minDb, silenceSettings.dbRange.maxDb);
      const maxDb = Math.max(silenceSettings.dbRange.minDb, silenceSettings.dbRange.maxDb);
      const yTop = dbToY(maxDb);
      const yBot = dbToY(minDb);
      ctx.fillStyle = 'rgba(20, 184, 166, 0.12)';
      ctx.fillRect(0, yTop, widthPx, Math.max(2, yBot - yTop));

      // Threshold line at maxDb
      ctx.strokeStyle = 'rgba(245, 158, 11, 0.65)';
      ctx.lineWidth = 1;
      ctx.setLineDash([4, 3]);
      ctx.beginPath();
      ctx.moveTo(0, yTop);
      ctx.lineTo(widthPx, yTop);
      ctx.stroke();
      ctx.setLineDash([]);
    }

    // 2. Live detected silence highlights
    for (const cut of previewCuts) {
      const x = Math.max(0, cut.start * zoomPxPerSec);
      const w = Math.max(2, (cut.end - cut.start) * zoomPxPerSec);
      ctx.fillStyle = 'rgba(245, 158, 11, 0.24)';
      ctx.fillRect(x, 0, w, rowHeight);
      ctx.fillStyle = 'rgba(245, 158, 11, 0.75)';
      ctx.fillRect(x, 0, w, 2);
    }

    // 3. Waveform / RMS envelope trace
    if (!envelope || envelope.levelsDb.length === 0 || videoDuration <= 0) {
      ctx.fillStyle = 'rgba(148, 163, 184, 0.45)';
      ctx.font = '11px monospace';
      ctx.fillText('No audio envelope loaded — select source in Silence Engine tab', 12, 26);
      return;
    }

    const { levelsDb, hopSec, startTime } = envelope;
    ctx.fillStyle = 'rgba(20, 184, 166, 0.72)';

    const stepPx = 2;
    for (let px = 0; px < widthPx; px += stepPx) {
      const tStart = px / zoomPxPerSec;
      const tEnd = (px + stepPx) / zoomPxPerSec;
      const i0 = Math.max(0, Math.floor((tStart - startTime) / hopSec));
      const i1 = Math.min(levelsDb.length - 1, Math.ceil((tEnd - startTime) / hopSec));
      if (i0 >= levelsDb.length) break;

      let peak = MIN_DB_FLOOR;
      for (let i = i0; i <= i1; i += 1) {
        const v = sanitizeDbValue(levelsDb[i]);
        if (v > peak) peak = v;
      }

      const y = dbToY(peak);
      const barH = Math.max(1, rowHeight - y);
      const inHighlight = previewCuts.some((c) => tEnd > c.start && tStart < c.end);
      ctx.fillStyle = inHighlight ? 'rgba(245, 158, 11, 0.7)' : 'rgba(45, 212, 191, 0.78)';
      ctx.fillRect(px, y, Math.max(1, stepPx - 0.5), barH);
    }
  }, [envelope, previewCuts, silenceSettings.dbRange.maxDb, silenceSettings.dbRange.minDb, videoDuration, widthPx, zoomPxPerSec]);

  return (
    <div className="flex border-b border-white/10 h-[46px] bg-[#0B0D11]">
      <div className="w-[140px] shrink-0 px-3 flex flex-col justify-center border-r border-white/10 bg-[#13161D]">
        <span className="text-xs font-medium text-teal-300 truncate">Audio Levels</span>
        <span className="text-[10px] font-mono text-slate-400 truncate">
          {envelope ? envelope.source : 'none'}
        </span>
      </div>
      <div
        style={{ width: widthPx }}
        className="relative h-full cursor-pointer overflow-hidden"
        onClick={(e) => {
          const rect = e.currentTarget.getBoundingClientRect();
          const origTime = Math.max(0, Math.min(videoDuration, (e.clientX - rect.left) / zoomPxPerSec));
          onSeekOriginalTime(origTime);
        }}
      >
        <canvas ref={canvasRef} style={{ width: widthPx, height: rowHeight }} className="block" />
        <div
          style={{ left: playheadPx }}
          className="absolute top-0 bottom-0 w-px bg-amber-400/80 pointer-events-none z-10"
        />
      </div>
    </div>
  );
};
