import React from 'react';
import { interpolate, Sequence, spring, useCurrentFrame, useVideoConfig } from 'remotion';
import type {
  ArabicFontOption,
  KeptSegment,
  MotionGraphicItem,
  MotionGraphicPosition,
} from '../types/edl';
import { containsArabic } from '../utils/subtitleGrouping';
import { remapOriginalRangeToOutputFrames } from '../utils/time';
import { getSubtitleFontFamily } from './fonts';

interface MotionGraphicsProps {
  items: MotionGraphicItem[];
  keptSegments: KeptSegment[];
  isRtl: boolean;
  arabicFont: ArabicFontOption;
}

function resolvePositionStyle(
  position: MotionGraphicPosition,
  kind: MotionGraphicItem['kind'],
  isRtl: boolean
): React.CSSProperties {
  // Mirror lower-third and horizontal corner positions for RTL mode
  let resolvedPos = position;
  if (isRtl) {
    if (position === 'bottom_left') resolvedPos = 'bottom_right';
    else if (position === 'bottom_right') resolvedPos = 'bottom_left';
    else if (kind === 'lower_third' && position === 'lower_third_zone') resolvedPos = 'bottom_right';
  }

  switch (resolvedPos) {
    case 'top_left':
      return { top: '8%', left: '6%' };
    case 'top_center':
      return { top: '8%', left: '50%', transform: 'translateX(-50%)' };
    case 'top_right':
      return { top: '8%', right: '6%' };
    case 'upper_third':
      return { top: '20%', left: '50%', transform: 'translateX(-50%)' };
    case 'center':
      return { top: '46%', left: '50%', transform: 'translate(-50%, -50%)' };
    case 'bottom_left':
      return { bottom: '20%', left: '6%' };
    case 'bottom_right':
      return { bottom: '20%', right: '6%' };
    case 'lower_third_zone':
    default:
      return isRtl ? { bottom: '20%', right: '6%' } : { bottom: '20%', left: '6%' };
  }
}

const MotionGraphicCard: React.FC<{
  item: MotionGraphicItem;
  durationFrames: number;
  isRtl: boolean;
  arabicFont: ArabicFontOption;
}> = ({ item, durationFrames, isRtl, arabicFont }) => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();

  const itemIsRtl = isRtl || containsArabic(item.text) || containsArabic(item.subtext ?? '');
  const fontFamily = getSubtitleFontFamily(arabicFont, itemIsRtl);

  const enter = spring({
    frame,
    fps,
    config: { damping: 15, stiffness: 180, mass: 0.8 },
  });

  const exitOpacity = interpolate(
    frame,
    [Math.max(0, durationFrames - 10), durationFrames],
    [1, 0],
    { extrapolateLeft: 'clamp', extrapolateRight: 'clamp' }
  );

  const opacity = Math.min(enter, exitOpacity);
  const accent = item.colorHint || '#F59E0B';

  let animTranslateX = 0;
  let animTranslateY = 0;
  let animScale = 1;
  let clipPercent = 100;

  // Mirror slide_left / slide_right in RTL
  const effectiveAnimation =
    itemIsRtl && item.animation === 'slide_left'
      ? 'slide_right'
      : itemIsRtl && item.animation === 'slide_right'
        ? 'slide_left'
        : item.animation;

  switch (effectiveAnimation) {
    case 'fade_up':
      animTranslateY = interpolate(enter, [0, 1], [24, 0]);
      break;
    case 'slide_left':
      animTranslateX = interpolate(enter, [0, 1], [-44, 0]);
      break;
    case 'slide_right':
      animTranslateX = interpolate(enter, [0, 1], [44, 0]);
      break;
    case 'spring_pop':
    case 'scale_bounce':
      animScale = interpolate(enter, [0, 1], [0.78, 1]);
      break;
    case 'wipe_reveal':
      clipPercent = interpolate(enter, [0, 1], [0, 100]);
      break;
    default:
      break;
  }

  // Typewriter reveals whole words for Arabic so letter joining is never broken
  let displayText = item.text;
  if (item.animation === 'typewriter') {
    const words = item.text.trim().split(/\s+/);
    const revealFrames = Math.max(12, Math.round(durationFrames * 0.65));
    const count = Math.max(
      1,
      Math.min(words.length, Math.ceil((frame / revealFrames) * words.length))
    );
    displayText = words.slice(0, count).join(' ');
  }

  const posStyle = resolvePositionStyle(item.position, item.kind, itemIsRtl);
  const existingTransform = posStyle.transform ? `${posStyle.transform} ` : '';

  return (
    <div
      style={{
        position: 'absolute',
        ...posStyle,
        opacity,
        transform: `${existingTransform}translate3d(${animTranslateX.toFixed(1)}px, ${animTranslateY.toFixed(1)}px, 0) scale(${animScale.toFixed(4)})`,
        clipPath:
          item.animation === 'wipe_reveal'
            ? `inset(0 ${(100 - clipPercent).toFixed(1)}% 0 0)`
            : undefined,
        pointerEvents: 'none',
        maxWidth: '82%',
      }}
    >
      <div
        dir={itemIsRtl ? 'rtl' : 'ltr'}
        style={{
          direction: itemIsRtl ? 'rtl' : 'ltr',
          unicodeBidi: 'plaintext',
          textAlign:
            item.kind === 'title' || item.kind === 'chapter_card' || item.kind === 'emoji_pop'
              ? 'center'
              : itemIsRtl
                ? 'right'
                : 'left',
          fontFamily,
          letterSpacing: itemIsRtl ? 0 : undefined,
          lineHeight: itemIsRtl ? 1.5 : 1.25,
          padding: item.kind === 'title' ? '16px 28px' : '12px 18px',
          borderRadius: 12,
          backgroundColor: 'rgba(13, 16, 23, 0.88)',
          border: `1px solid ${accent}66`,
          boxShadow: '0 12px 32px rgba(0, 0, 0, 0.5)',
          color: '#F8FAFC',
          overflow: 'visible',
        }}
      >
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: 10,
            flexDirection: itemIsRtl ? 'row-reverse' : 'row',
            justifyContent:
              item.kind === 'title' || item.kind === 'emoji_pop' ? 'center' : 'flex-start',
          }}
        >
          {item.emoji && <span style={{ fontSize: 28 }}>{item.emoji}</span>}
          <span
            style={{
              fontSize: item.kind === 'title' ? 38 : 26,
              fontWeight: 700,
              color: '#F8FAFC',
            }}
          >
            {displayText}
          </span>
        </div>

        {item.subtext && (
          <div
            style={{
              marginTop: 4,
              fontSize: item.kind === 'title' ? 20 : 17,
              fontWeight: 400,
              color: accent,
              lineHeight: itemIsRtl ? 1.5 : 1.3,
            }}
          >
            {item.subtext}
          </div>
        )}
      </div>
    </div>
  );
};

export const MotionGraphics: React.FC<MotionGraphicsProps> = ({
  items,
  keptSegments,
  isRtl,
  arabicFont,
}) => {
  const { fps } = useVideoConfig();

  return (
    <>
      {items.map((item) => {
        if (!item.enabled) return null;
        const mapped = remapOriginalRangeToOutputFrames(
          item.start,
          item.duration,
          keptSegments,
          fps
        );
        if (!mapped) return null;

        return (
          <Sequence
            key={item.id}
            from={mapped.startFrame}
            durationInFrames={mapped.durationFrames}
            layout="none"
          >
            <MotionGraphicCard
              item={item}
              durationFrames={mapped.durationFrames}
              isRtl={isRtl}
              arabicFont={arabicFont}
            />
          </Sequence>
        );
      })}
    </>
  );
};
