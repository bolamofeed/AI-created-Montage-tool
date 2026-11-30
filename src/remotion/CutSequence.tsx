import React from 'react';
import { Sequence, Video, interpolate, useCurrentFrame, useVideoConfig } from 'remotion';
import type { KeptSegment, SceneItem } from '../types/edl';
import { formatTimecode, remapOutputTimeToOriginalSeconds } from '../utils/time';

interface CutSequenceProps {
  videoUrl: string | null;
  keptSegments: KeptSegment[];
  scenes: SceneItem[];
  isRtl: boolean;
  crossfadeFrames?: number;
}

const PlaceholderCanvas: React.FC<{
  keptSegments: KeptSegment[];
  scenes: SceneItem[];
}> = ({ keptSegments, scenes }) => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();
  const outputSec = frame / fps;
  const origSec = remapOutputTimeToOriginalSeconds(outputSec, keptSegments);

  const activeScene = scenes.find(
    (s) => s.enabled && origSec >= s.start && origSec <= s.end
  );
  const activeSeg = keptSegments.find(
    (seg) => frame >= seg.startFrame && frame < seg.endFrame
  );

  return (
    <div
      style={{
        width: '100%',
        height: '100%',
        background:
          'radial-gradient(circle at 30% 25%, rgba(20, 184, 166, 0.16), transparent 55%), radial-gradient(circle at 75% 75%, rgba(245, 158, 11, 0.12), transparent 55%), #0D1017',
        display: 'flex',
        flexDirection: 'column',
        justifyContent: 'space-between',
        padding: 40,
        color: '#E2E8F0',
        boxSizing: 'border-box',
      }}
    >
      <div
        style={{
          display: 'flex',
          justifyContent: 'space-between',
          alignItems: 'center',
          fontFamily: 'JetBrains Mono, monospace',
          fontSize: 16,
          color: '#94A3B8',
        }}
      >
        <span>NO LOCAL VIDEO BOUND · PLACEHOLDER PREVIEW</span>
        <span dir="ltr">
          ORIG {formatTimecode(origSec, fps)} · SEG #{(activeSeg?.index ?? 0) + 1}/{keptSegments.length}
        </span>
      </div>

      <div style={{ textAlign: 'center', maxWidth: '80%', margin: '0 auto' }}>
        <div
          style={{
            fontFamily: 'JetBrains Mono, monospace',
            fontSize: 14,
            color: '#14B8A6',
            marginBottom: 10,
          }}
        >
          {activeScene?.topic ?? 'Active Timeline Segment'}
        </div>
        <div
          dir="auto"
          style={{
            fontSize: 30,
            fontWeight: 600,
            lineHeight: 1.5,
            color: '#F8FAFC',
          }}
        >
          {activeScene?.description ?? 'Select a local video file to preview actual video frames.'}
        </div>
      </div>

      <div
        style={{
          display: 'flex',
          justifyContent: 'space-between',
          alignItems: 'center',
          fontFamily: 'JetBrains Mono, monospace',
          fontSize: 15,
          color: '#64748B',
        }}
      >
        <span>Energy: {activeScene ? `${activeScene.energy}/10` : '—'}</span>
        <span>Attach local MP4/MOV/WebM in Workspace to preview real footage</span>
      </div>
    </div>
  );
};

export const CutSequence: React.FC<CutSequenceProps> = ({
  videoUrl,
  keptSegments,
  scenes,
  crossfadeFrames = 3,
}) => {
  const { fps } = useVideoConfig();
  const premountFrames = Math.max(5, Math.round(fps * 0.5));

  if (!videoUrl) {
    return <PlaceholderCanvas keptSegments={keptSegments} scenes={scenes} />;
  }

  return (
    <>
      {keptSegments.map((seg) => {
        const startFromFrame = Math.max(0, Math.round(seg.originalStart * fps));
        const endAtFrame = Math.max(startFromFrame + 1, Math.round(seg.originalEnd * fps));
        const fade = Math.max(0, Math.min(Math.floor((seg.durationFrames - 1) / 2), Math.round(crossfadeFrames)));

        return (
          <Sequence
            key={`seg-${seg.index}`}
            from={seg.startFrame}
            durationInFrames={seg.durationFrames}
            premountFor={premountFrames}
          >
            <Video
              src={videoUrl}
              startFrom={startFromFrame}
              endAt={endAtFrame}
              volume={(f) => {
                if (fade <= 0) return 1;
                const fadeIn = interpolate(f, [0, fade], [0, 1], {
                  extrapolateLeft: 'clamp',
                  extrapolateRight: 'clamp',
                });
                const fadeOut = interpolate(
                  f,
                  [Math.max(fade, seg.durationFrames - fade), seg.durationFrames],
                  [1, 0],
                  {
                    extrapolateLeft: 'clamp',
                    extrapolateRight: 'clamp',
                  }
                );
                return Math.min(fadeIn, fadeOut);
              }}
              style={{
                width: '100%',
                height: '100%',
                objectFit: 'cover',
              }}
            />
          </Sequence>
        );
      })}
    </>
  );
};
