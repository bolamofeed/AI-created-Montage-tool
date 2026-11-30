import React, { useEffect, useState } from 'react';
import { AbsoluteFill, continueRender, delayRender } from 'remotion';
import type { EditDecisionList, ProjectSettings, TimelineMapping } from '../types/edl';
import { CutSequence } from './CutSequence';
import { waitForSubtitleFonts } from './fonts';
import { MotionGraphics } from './MotionGraphics';
import { SFX } from './SFX';
import { Subtitles } from './Subtitles';
import { VFX } from './VFX';

export interface MainVideoProps {
  videoUrl: string | null;
  edl: EditDecisionList;
  settings: ProjectSettings;
  mapping: TimelineMapping;
}

export const MainVideo: React.FC<MainVideoProps> = ({
  videoUrl,
  edl,
  settings,
  mapping,
}) => {
  const [fontHandle] = useState(() => delayRender('Loading Remotion subtitle fonts'));

  useEffect(() => {
    let active = true;
    waitForSubtitleFonts(settings.arabicFont, settings.isRtl)
      .catch(() => undefined)
      .finally(() => {
        if (active) {
          continueRender(fontHandle);
        }
      });
    return () => {
      active = false;
    };
  }, [fontHandle, settings.arabicFont, settings.isRtl]);

  return (
    <AbsoluteFill style={{ backgroundColor: '#090B10' }}>
      <VFX
        vfx={settings.modules.vfx ? edl.vfx : []}
        keptSegments={mapping.keptSegments}
      >
        <CutSequence
          videoUrl={videoUrl}
          keptSegments={mapping.keptSegments}
          scenes={edl.scenes}
          isRtl={settings.isRtl}
          crossfadeFrames={settings.silenceSettings?.crossfadeFrames ?? 3}
        />
      </VFX>

      {settings.modules.motionGraphics && (
        <MotionGraphics
          items={edl.motionGraphics}
          keptSegments={mapping.keptSegments}
          isRtl={settings.isRtl}
          arabicFont={settings.arabicFont}
        />
      )}

      {settings.modules.subtitles && (
        <Subtitles
          subtitles={edl.subtitles}
          keptSegments={mapping.keptSegments}
          styleMode={settings.subtitleStyle}
          isRtl={settings.isRtl}
          arabicFont={settings.arabicFont}
        />
      )}

      {settings.modules.sfx && (
        <SFX sfx={edl.sfx} keptSegments={mapping.keptSegments} showPreviewBadges />
      )}
    </AbsoluteFill>
  );
};
