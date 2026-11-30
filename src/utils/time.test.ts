import assert from 'node:assert/strict';
import test from 'node:test';
import type { CutItem, TranscriptSegment } from '../types/edl';
import { applyValidatedPatches } from './patchValidation';
import { groupWordsIntoSubtitles } from './subtitleGrouping';
import {
  computeTimelineMapping,
  isValidRemotionVersion,
  remapOriginalRangeToOutputFrames,
  remapOriginalTimeToOutputFrame,
  remapOriginalTimeToOutputSeconds,
  remapOutputTimeToOriginalSeconds,
} from './time';

test('computeTimelineMapping remaps original timestamps to compressed output frames seamlessly', () => {
  const cuts: CutItem[] = [
    { id: 'c1', enabled: true, start: 5, end: 10, reason: 'silence' },
    { id: 'c2', enabled: true, start: 20, end: 25, reason: 'dead_air' },
  ];

  const mapping = computeTimelineMapping(30, cuts, 30);
  // Kept: [0..5] (5s), [10..20] (10s), [25..30] (5s) -> Total 20s = 600 frames
  assert.equal(mapping.keptSegments.length, 3);
  assert.equal(mapping.totalOutputDuration, 20);
  assert.equal(mapping.totalOutputFrames, 600);

  // Inside first segment
  assert.equal(remapOriginalTimeToOutputSeconds(2.5, mapping.keptSegments), 2.5);
  assert.equal(remapOriginalTimeToOutputFrame(2.5, mapping.keptSegments, 30), 75);

  // Inside removed cut -> null
  assert.equal(remapOriginalTimeToOutputSeconds(7.5, mapping.keptSegments), null);
  assert.equal(remapOriginalTimeToOutputFrame(7.5, mapping.keptSegments, 30), null);

  // Inside second segment (original 15s -> output 10s = frame 300)
  assert.equal(remapOriginalTimeToOutputSeconds(15, mapping.keptSegments), 10);
  assert.equal(remapOriginalTimeToOutputFrame(15, mapping.keptSegments, 30), 300);

  // Inside third segment (original 27s -> output 17s = frame 510)
  assert.equal(remapOriginalTimeToOutputSeconds(27, mapping.keptSegments), 17);
  assert.equal(remapOriginalTimeToOutputFrame(27, mapping.keptSegments, 30), 510);

  // Inverse mapping: output 12s -> original 17s
  assert.equal(remapOutputTimeToOriginalSeconds(12, mapping.keptSegments), 17);
});

test('cut guardrails drop cuts < 0.3s, merge cuts with gap < 0.5s, and warn above 150 sequences', () => {
  const cuts: CutItem[] = [
    { id: 'short', enabled: true, start: 1.0, end: 1.2, reason: 'filler' }, // 0.2s -> dropped
    { id: 'a', enabled: true, start: 4.0, end: 6.0, reason: 'silence' },
    { id: 'b', enabled: true, start: 6.3, end: 8.0, reason: 'silence' }, // 0.3s gap < 0.5s -> merged
    { id: 'disabled', enabled: false, start: 12.0, end: 15.0, reason: 'mistake' },
  ];

  const mapping = computeTimelineMapping(20, cuts, 30);
  assert.equal(mapping.stats.droppedShortCuts, 1);
  assert.equal(mapping.stats.mergedAdjacentCuts, 1);
  assert.equal(mapping.normalizedCuts.length, 1);
  assert.equal(mapping.normalizedCuts[0].start, 4.0);
  assert.equal(mapping.normalizedCuts[0].end, 8.0);
  assert.equal(mapping.keptSegments.length, 2);
  assert.equal(mapping.stats.exceedsSequenceWarning, false);

  // Verify > 150 sequences warning triggers
  const manyCuts: CutItem[] = Array.from({ length: 155 }, (_, i) => ({
    id: `cut-${i}`,
    enabled: true,
    start: i * 2 + 0.8,
    end: i * 2 + 1.4,
    reason: 'silence',
  }));
  const heavyMapping = computeTimelineMapping(320, manyCuts, 30);
  assert.equal(heavyMapping.stats.exceedsSequenceWarning, true);
  assert.ok(heavyMapping.keptSegments.length > 150);
});

test('remapOriginalRangeToOutputFrames trims ranges overlapping a cut cleanly', () => {
  const cuts: CutItem[] = [{ id: 'c1', enabled: true, start: 10, end: 15, reason: 'silence' }];
  const mapping = computeTimelineMapping(25, cuts, 30);
  // Range 8s..12s (duration 4s) only keeps 8s..10s -> frame 240..300 (60 frames)
  const remapped = remapOriginalRangeToOutputFrames(8, 4, mapping.keptSegments, 30);
  assert.deepEqual(remapped, { startFrame: 240, durationFrames: 60 });
});

test('Arabic subtitle grouping respects particles, punctuation, and preserves digits', () => {
  const transcript: TranscriptSegment[] = [
    {
      id: 'seg-1',
      start: 0,
      end: 6,
      text: 'النهاردة هنتكلم في ٢ موضوعات مهمة، ومشروع الـWorkflow سريع جدا! بنشتغل على المشروع ده.',
      words: [
        { word: 'النهاردة', start: 0.2, end: 0.7 },
        { word: 'هنتكلم', start: 0.75, end: 1.2 },
        { word: 'في', start: 1.25, end: 1.4 },
        { word: '٢', start: 1.45, end: 1.7 },
        { word: 'موضوعات', start: 1.75, end: 2.3 },
        { word: 'مهمة،', start: 2.35, end: 2.8 },
        { word: 'ومشروع', start: 3.3, end: 3.7 }, // > 0.35s pause
        { word: 'الـWorkflow', start: 3.75, end: 4.35 },
        { word: 'سريع', start: 4.4, end: 4.7 },
        { word: 'جدا!', start: 4.75, end: 5.1 },
        { word: 'بنشتغل', start: 5.5, end: 5.9 },
        { word: 'على', start: 5.95, end: 6.15 }, // 3rd word in short-form — must NOT end caption here
        { word: 'المشروع', start: 6.6, end: 7.0 }, // even with >0.35s pause after على!
        { word: 'ده.', start: 7.05, end: 7.4 },
      ],
    },
  ];

  const subs = groupWordsIntoSubtitles(transcript, {
    subtitleStyle: 'karaoke',
    videoType: 'short_form',
  });

  assert.ok(subs.length >= 2);
  assert.ok(subs.some((s) => s.words.some((w) => w.word === '٢')));
  const forbiddenTrailing = new Set(['ال', 'و', 'ب', 'ل', 'في', 'من', 'على', 'إلى', 'عن']);
  for (let i = 0; i < subs.length - 1; i += 1) {
    const lastWord = subs[i].words[subs[i].words.length - 1].word;
    assert.equal(
      forbiddenTrailing.has(lastWord),
      false,
      `Caption ${i} ended on forbidden Arabic particle "${lastWord}"`
    );
  }
});

test('Remotion version validation and patch operations work deterministically', () => {
  assert.equal(isValidRemotionVersion('4.0.547'), true);
  assert.equal(isValidRemotionVersion('4.1.0'), true);
  assert.equal(isValidRemotionVersion('^4.0.547'), false);
  assert.equal(isValidRemotionVersion('3.9.0'), false);

  const emptyEdl = {
    transcript: [],
    scenes: [],
    cuts: [{ id: 'c1', enabled: true, start: 2, end: 4, reason: 'silence' as const }],
    highlights: [],
    subtitles: [],
    vfx: [],
    sfx: [],
    motionGraphics: [],
    chunkSummaries: [],
  };

  const result = applyValidatedPatches(
    emptyEdl,
    [
      { op: 'update', track: 'cuts', id: 'c1', item: { enabled: false } },
      { op: 'add', track: 'sfx', id: 's1', item: { time: 5, sound: 'pop', volume: 0.3 } },
      { op: 'add', track: 'sfx', id: 'bad', item: { time: 999, sound: 'pop', volume: 0.3 } },
    ],
    30
  );

  assert.equal(result.appliedCount, 2);
  assert.equal(result.errors.length, 1);
  assert.equal(result.nextEdl.cuts[0].enabled, false);
  assert.equal(result.nextEdl.sfx.length, 1);
});
