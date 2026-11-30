import React from 'react';
import { Sequence, useVideoConfig } from 'remotion';
import type { KeptSegment, SFXItem } from '../types/edl';
import { remapOriginalTimeToOutputFrame } from '../utils/time';

export const SFX_ASSET_MAP: Record<string, string> = {
  whoosh: 'sfx/whoosh.mp3',
  pop: 'sfx/pop.mp3',
  ding: 'sfx/ding.mp3',
  riser: 'sfx/riser.mp3',
  impact: 'sfx/impact.mp3',
  swoosh_transition: 'sfx/swoosh_transition.mp3',
  click: 'sfx/click.mp3',
  typing: 'sfx/typing.mp3',
  camera_shutter: 'sfx/camera_shutter.mp3',
  laugh: 'sfx/laugh.mp3',
  applause: 'sfx/applause.mp3',
  record_scratch: 'sfx/record_scratch.mp3',
  bass_drop: 'sfx/bass_drop.mp3',
};

interface SFXProps {
  sfx: SFXItem[];
  keptSegments: KeptSegment[];
  showPreviewBadges?: boolean;
}

/**
 * In-app Stage 1 preview renders non-blocking visual cue markers for SFX events
 * (avoiding missing /public/sfx/*.mp3 404s during offline preview), while the
 * exported Remotion project emits <Audio src={staticFile(...)} /> elements.
 */
export const SFX: React.FC<SFXProps> = ({ sfx, keptSegments, showPreviewBadges = true }) => {
  const { fps } = useVideoConfig();

  if (!showPreviewBadges) return null;

  return (
    <>
      {sfx.map((item) => {
        if (!item.enabled) return null;
        const startFrame = remapOriginalTimeToOutputFrame(item.time, keptSegments, fps, false);
        if (startFrame === null) return null;
        const badgeDuration = Math.max(12, Math.round(fps * 0.9));

        return (
          <Sequence
            key={item.id}
            from={startFrame}
            durationInFrames={badgeDuration}
            layout="none"
          >
            <div
              style={{
                position: 'absolute',
                top: 16,
                right: 16,
                padding: '4px 10px',
                borderRadius: 6,
                backgroundColor: 'rgba(16, 185, 129, 0.18)',
                border: '1px solid rgba(52, 211, 153, 0.45)',
                color: '#A7F3D0',
                fontSize: 12,
                fontFamily: 'JetBrains Mono, monospace',
                pointerEvents: 'none',
              }}
            >
              SFX: {item.sound} ({Math.round(item.volume * 100)}%)
            </div>
          </Sequence>
        );
      })}
    </>
  );
};
