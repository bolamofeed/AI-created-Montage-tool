import React from 'react';
import { Sequence, spring, useCurrentFrame, useVideoConfig } from 'remotion';
import type { ArabicFontOption, KeptSegment, SubtitleItem, SubtitleStyle } from '../types/edl';
import { containsArabic, formatCaptionLines } from '../utils/subtitleGrouping';
import { remapOriginalRangeToOutputFrames, remapOriginalTimeToOutputFrame } from '../utils/time';
import { getSubtitleFontFamily } from './fonts';

interface SubtitlesProps {
  subtitles: SubtitleItem[];
  keptSegments: KeptSegment[];
  styleMode: SubtitleStyle;
  isRtl: boolean;
  arabicFont: ArabicFontOption;
}

const CaptionCard: React.FC<{
  item: SubtitleItem;
  startFrame: number;
  styleMode: SubtitleStyle;
  isRtl: boolean;
  arabicFont: ArabicFontOption;
  keptSegments: KeptSegment[];
}> = ({ item, startFrame, styleMode, isRtl, arabicFont, keptSegments }) => {
  const frame = useCurrentFrame();
  const { fps, width } = useVideoConfig();

  const textSample = item.words.map((w) => w.word).join(' ');
  const itemIsRtl = isRtl || containsArabic(textSample);
  const fontFamily = getSubtitleFontFamily(arabicFont, itemIsRtl);

  const popScale = spring({
    frame,
    fps,
    config: { damping: 16, stiffness: 220, mass: 0.7 },
  });

  const baseFontSize =
    width <= 1080
      ? styleMode === 'bold_center'
        ? 46
        : 38
      : styleMode === 'bold_center'
        ? 54
        : 44;

  const isBottom = styleMode !== 'bold_center';
  const lines = formatCaptionLines(
    item.words.map((w) => w.word),
    42,
    2
  );

  // Map each word index to its line so we preserve 2-line breaks without splitting spans awkwardly
  let wordCursor = 0;
  const lineWordSlices = lines.map((line) => {
    const count = line.split(' ').length;
    const slice = item.words.slice(wordCursor, wordCursor + count);
    wordCursor += count;
    return slice;
  });

  const globalFrame = startFrame + frame;

  return (
    <div
      style={{
        position: 'absolute',
        left: 0,
        right: 0,
        bottom: isBottom ? '9%' : undefined,
        top: isBottom ? undefined : '50%',
        transform: isBottom
          ? `scale(${(0.94 + 0.06 * popScale).toFixed(4)})`
          : `translateY(-50%) scale(${(0.92 + 0.08 * popScale).toFixed(4)})`,
        display: 'flex',
        justifyContent: 'center',
        paddingLeft: '7%',
        paddingRight: '7%',
        pointerEvents: 'none',
      }}
    >
      <div
        dir={itemIsRtl ? 'rtl' : 'ltr'}
        style={{
          direction: itemIsRtl ? 'rtl' : 'ltr',
          unicodeBidi: 'plaintext',
          textAlign: 'center',
          fontFamily,
          fontSize: baseFontSize,
          fontWeight: 700,
          lineHeight: itemIsRtl ? 1.55 : 1.25,
          letterSpacing: itemIsRtl ? 0 : '-0.01em',
          paddingTop: itemIsRtl ? 12 : 8,
          paddingBottom: itemIsRtl ? 14 : 10,
          paddingLeft: 22,
          paddingRight: 22,
          borderRadius: 12,
          backgroundColor:
            styleMode === 'classic_bottom'
              ? 'rgba(11, 13, 17, 0.82)'
              : 'rgba(11, 13, 17, 0.62)',
          boxShadow: '0 8px 28px rgba(0,0,0,0.45)',
          maxWidth: '92%',
          overflow: 'visible',
        }}
      >
        {lineWordSlices.map((lineWords, lineIdx) => (
          <div
            key={lineIdx}
            style={{
              overflow: 'visible',
              paddingTop: itemIsRtl ? 2 : 0,
              paddingBottom: itemIsRtl ? 2 : 0,
            }}
          >
            {lineWords.map((wordObj, wordIdx) => {
              const wStart = remapOriginalTimeToOutputFrame(wordObj.start, keptSegments, fps, true) ?? 0;
              const wEnd = remapOriginalTimeToOutputFrame(wordObj.end, keptSegments, fps, true) ?? wStart + 1;
              const isActive =
                styleMode === 'karaoke' && globalFrame >= wStart && globalFrame <= Math.max(wStart + 2, wEnd);
              const isSpoken = styleMode === 'karaoke' && globalFrame > wEnd;

              const color = isActive
                ? '#F59E0B'
                : wordObj.emphasis
                  ? '#14B8A6'
                  : isSpoken
                    ? '#F8FAFC'
                    : '#E2E8F0';

              return (
                <React.Fragment key={`${lineIdx}-${wordIdx}`}>
                  <span
                    style={{
                      display: 'inline',
                      color,
                      fontWeight: 700,
                      textShadow: isActive
                        ? '0 0 18px rgba(245, 158, 11, 0.55), 0 2px 6px rgba(0,0,0,0.9)'
                        : '0 2px 8px rgba(0,0,0,0.9)',
                      backgroundColor: isActive ? 'rgba(245, 158, 11, 0.14)' : 'transparent',
                      borderRadius: 4,
                      paddingLeft: 2,
                      paddingRight: 2,
                    }}
                  >
                    {wordObj.word}
                  </span>
                  {wordIdx < lineWords.length - 1 ? ' ' : ''}
                </React.Fragment>
              );
            })}
          </div>
        ))}
      </div>
    </div>
  );
};

export const Subtitles: React.FC<SubtitlesProps> = ({
  subtitles,
  keptSegments,
  styleMode,
  isRtl,
  arabicFont,
}) => {
  const { fps } = useVideoConfig();

  return (
    <>
      {subtitles.map((item) => {
        if (!item.enabled) return null;
        const mapped = remapOriginalRangeToOutputFrames(
          item.start,
          Math.max(0.2, item.end - item.start),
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
            <CaptionCard
              item={item}
              startFrame={mapped.startFrame}
              styleMode={styleMode}
              isRtl={isRtl}
              arabicFont={arabicFont}
              keptSegments={keptSegments}
            />
          </Sequence>
        );
      })}
    </>
  );
};
