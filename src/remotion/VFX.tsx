import React from 'react';
import { interpolate, useCurrentFrame, useVideoConfig } from 'remotion';
import type { KeptSegment, VFXItem } from '../types/edl';
import { remapOriginalRangeToOutputFrames } from '../utils/time';

interface VFXProps {
  vfx: VFXItem[];
  keptSegments: KeptSegment[];
  children: React.ReactNode;
}

function deterministicShake(seed: number): number {
  const x = Math.sin(seed * 12.9898) * 43758.5453;
  return (x - Math.floor(x)) * 2 - 1;
}

export const VFX: React.FC<VFXProps> = ({ vfx, keptSegments, children }) => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();

  let scale = 1;
  let translateX = 0;
  let translateY = 0;
  let originX = 50;
  let originY = 50;
  let blurPx = 0;
  let flashOpacity = 0;
  let vignetteStrength = 0;
  let rgbSplitPx = 0;
  const filters: string[] = [];

  for (const item of vfx) {
    if (!item.enabled) continue;
    const mapped = remapOriginalRangeToOutputFrames(item.start, item.duration, keptSegments, fps);
    if (!mapped) continue;

    const localFrame = frame - mapped.startFrame;
    if (localFrame < 0 || localFrame > mapped.durationFrames) continue;

    const progress = mapped.durationFrames > 0 ? localFrame / mapped.durationFrames : 0;
    const envelope = Math.sin(Math.min(1, Math.max(0, progress)) * Math.PI);
    const intensity = Math.max(0, Math.min(1, item.intensity));

    if (item.params?.focusX !== undefined) {
      originX = item.params.focusX * 100;
    }
    if (item.params?.focusY !== undefined) {
      originY = item.params.focusY * 100;
    }

    switch (item.effect) {
      case 'zoom_in': {
        const target = item.params?.scaleTo ?? 1 + 0.18 * intensity;
        scale *= interpolate(progress, [0, 0.25, 0.8, 1], [1, target, target, 1], {
          extrapolateLeft: 'clamp',
          extrapolateRight: 'clamp',
        });
        break;
      }
      case 'punch_in': {
        const target = item.params?.scaleTo ?? 1 + 0.24 * intensity;
        scale *= interpolate(progress, [0, 0.12, 0.85, 1], [1, target, target, 1], {
          extrapolateLeft: 'clamp',
          extrapolateRight: 'clamp',
        });
        break;
      }
      case 'zoom_out': {
        const startScale = item.params?.scaleTo ?? 1 + 0.2 * intensity;
        scale *= interpolate(progress, [0, 1], [startScale, 1], {
          extrapolateLeft: 'clamp',
          extrapolateRight: 'clamp',
        });
        break;
      }
      case 'shake': {
        const amp = 14 * intensity * envelope;
        translateX += deterministicShake(frame * 1.7 + 1) * amp;
        translateY += deterministicShake(frame * 2.3 + 9) * amp;
        break;
      }
      case 'glitch': {
        const jitter = deterministicShake(frame * 4.1) * 16 * intensity * envelope;
        translateX += jitter;
        rgbSplitPx = Math.max(rgbSplitPx, 4 * intensity * envelope);
        filters.push(`contrast(${(1 + 0.25 * intensity * envelope).toFixed(2)})`);
        break;
      }
      case 'rgb_split': {
        rgbSplitPx = Math.max(rgbSplitPx, 6 * intensity * envelope);
        break;
      }
      case 'flash': {
        flashOpacity = Math.max(
          flashOpacity,
          interpolate(progress, [0, 0.2, 1], [0, 0.75 * intensity, 0], {
            extrapolateLeft: 'clamp',
            extrapolateRight: 'clamp',
          })
        );
        break;
      }
      case 'blur_transition': {
        blurPx = Math.max(blurPx, 8 * intensity * envelope);
        break;
      }
      case 'vignette': {
        vignetteStrength = Math.max(vignetteStrength, 0.65 * intensity * envelope);
        break;
      }
      case 'color_grade': {
        const grade = item.params?.grade ?? 'warm';
        if (grade === 'warm') {
          filters.push(`sepia(${(0.24 * intensity).toFixed(2)}) saturate(${(1 + 0.22 * intensity).toFixed(2)})`);
        } else if (grade === 'cool') {
          filters.push(`hue-rotate(${(-12 * intensity).toFixed(1)}deg) saturate(${(1 + 0.1 * intensity).toFixed(2)})`);
        } else if (grade === 'bw') {
          filters.push(`grayscale(${intensity.toFixed(2)}) contrast(1.12)`);
        } else if (grade === 'teal_orange') {
          filters.push(`contrast(${(1 + 0.14 * intensity).toFixed(2)}) saturate(${(1 + 0.25 * intensity).toFixed(2)})`);
        } else if (grade === 'vintage') {
          filters.push(`sepia(${(0.45 * intensity).toFixed(2)}) contrast(0.95)`);
        } else if (grade === 'high_contrast') {
          filters.push(`contrast(${(1 + 0.35 * intensity).toFixed(2)})`);
        }
        break;
      }
      default:
        break;
    }
  }

  if (blurPx > 0.1) {
    filters.push(`blur(${blurPx.toFixed(2)}px)`);
  }

  return (
    <div style={{ position: 'relative', width: '100%', height: '100%', overflow: 'hidden', backgroundColor: '#090B10' }}>
      <div
        style={{
          width: '100%',
          height: '100%',
          transform: `translate3d(${translateX.toFixed(2)}px, ${translateY.toFixed(2)}px, 0) scale(${scale.toFixed(4)})`,
          transformOrigin: `${originX}% ${originY}%`,
          filter: filters.length > 0 ? filters.join(' ') : undefined,
        }}
      >
        {children}
      </div>

      {rgbSplitPx > 0.2 && (
        <div
          style={{
            position: 'absolute',
            inset: 0,
            pointerEvents: 'none',
            boxShadow: `inset ${rgbSplitPx.toFixed(1)}px 0 0 rgba(255,0,90,0.22), inset -${rgbSplitPx.toFixed(1)}px 0 0 rgba(0,220,255,0.22)`,
            mixBlendMode: 'screen',
          }}
        />
      )}

      {vignetteStrength > 0.01 && (
        <div
          style={{
            position: 'absolute',
            inset: 0,
            pointerEvents: 'none',
            background: `radial-gradient(circle, transparent 48%, rgba(0,0,0,${vignetteStrength.toFixed(2)}) 100%)`,
          }}
        />
      )}

      {flashOpacity > 0.01 && (
        <div
          style={{
            position: 'absolute',
            inset: 0,
            pointerEvents: 'none',
            backgroundColor: `rgba(255,255,255,${flashOpacity.toFixed(2)})`,
          }}
        />
      )}
    </div>
  );
};
