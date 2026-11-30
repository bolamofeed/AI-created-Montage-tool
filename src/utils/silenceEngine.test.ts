import assert from 'node:assert/strict';
import test from 'node:test';
import type {
  CutItem,
  HighlightItem,
  LevelEnvelope,
  SilenceSettings,
  TranscriptSegment,
  TranscriptWord,
} from '../types/edl.ts';
import {
  DEFAULT_SILENCE_SETTINGS,
  autoCalibrate,
  computeSilenceCuts,
  detectRepeatedTakes,
  extractLevels,
  generateSyntheticEnvelopeForProject,
  mergeAudioAndAiCuts,
  parseFfmpegLevelsText,
  parseFfmpegSilenceDetectLog,
  refineBoundaries,
} from './silenceEngine.ts';

function buildEnvelope(durationSec: number, defaultDb: number, hopSec = 0.01): LevelEnvelope {
  const count = Math.ceil(durationSec / hopSec);
  const levelsDb = new Float32Array(count).fill(defaultDb);
  return {
    hopSec,
    startTime: 0,
    levelsDb,
    source: 'ffmpeg-import',
    duration: durationSec,
  };
}

function setDbRange(env: LevelEnvelope, startSec: number, endSec: number, db: number): void {
  const s = Math.max(0, Math.floor(startSec / env.hopSec));
  const e = Math.min(env.levelsDb.length - 1, Math.ceil(endSec / env.hopSec));
  for (let i = s; i <= e; i += 1) {
    env.levelsDb[i] = db;
  }
}

test('computeSilenceCuts handles hysteresis, sub-threshold blips, padding, quiet snap, punchline pauses, and strict word protection', () => {
  // 20-second synthetic speech track at -16 dB with:
  // 1) Silence A: 1.0s..3.0s at -62 dB, with a 0.1s sub-threshold blip at -38 dB (below maxDb(-40) + hysteresis(3) = -37)
  // 2) Silence B: 5.0s..6.2s at -60 dB, directly touching transcript word "hello" [6.0..6.5]
  // 3) Silence C: 9.0s..9.7s at -64 dB right before punchline highlight at 9.75s (within 0.6s window!)
  // 4) Silence D: 13.0s..15.0s at -65 dB (quietest trough around 13.15s & 14.85s)
  const env = buildEnvelope(20, -16);
  setDbRange(env, 1.0, 3.0, -62);
  setDbRange(env, 2.0, 2.1, -38.5); // stays inside hysteresis (-40 + 3 = -37) -> does NOT split Silence A
  setDbRange(env, 5.0, 6.2, -60);
  setDbRange(env, 9.0, 9.7, -64);
  setDbRange(env, 13.0, 15.0, -65);
  // Make quiet troughs at 13.15s (-74 dB) and 14.85s (-76 dB)
  setDbRange(env, 13.14, 13.16, -74);
  setDbRange(env, 14.84, 14.86, -76);

  const words: TranscriptWord[] = [
    { word: 'intro', start: 0.2, end: 0.9 },
    { word: 'hello', start: 6.0, end: 6.5 }, // overlaps tail of Silence B [5.0..6.2]!
    { word: 'punchline!', start: 9.75, end: 10.3 },
  ];

  const highlights: HighlightItem[] = [
    { id: 'h1', enabled: true, time: 9.75, type: 'punchline', importance: 0.95, description: 'Key joke' },
  ];

  const settings: SilenceSettings = {
    ...DEFAULT_SILENCE_SETTINGS,
    dbRange: { minDb: -90, maxDb: -40 },
    hysteresisDb: 3,
    minSilenceSec: 0.5,
    padBeforeSpeechSec: 0.08,
    padAfterSpeechSec: 0.12,
    mode: 'remove_all',
    protectWords: true,
    protectPunchlinePauses: true,
    snapToQuietPoint: true,
  };

  const cuts = computeSilenceCuts(env, settings, words, highlights, 30);

  // Silence A should remain ONE unified cut despite the -38.5 dB blip (hysteresis worked!)
  const cutA = cuts.find((c) => c.start >= 1.0 && c.end <= 3.1);
  assert.ok(cutA, 'Expected Silence A to be detected as a single cut across hysteresis blip');
  assert.ok(cutA.start >= 1.1, 'padAfterSpeechSec (~0.12s) applied to Silence A start');
  assert.ok(cutA.end <= 2.95, 'padBeforeSpeechSec (~0.08s) applied to Silence A end');
  assert.equal(cutA.source, 'audio');
  assert.equal(typeof cutA.avgDb, 'number');
  assert.equal(typeof cutA.maxDb, 'number');

  // Strict Word Protection Invariant: ZERO cuts may overlap any transcript word
  for (const cut of cuts) {
    for (const w of words) {
      const overlaps = Math.min(cut.end, w.end) > Math.max(cut.start, w.start);
      assert.equal(
        overlaps,
        false,
        `Cut [${cut.start}, ${cut.end}] overlapped word "${w.word}" [${w.start}, ${w.end}]`
      );
    }
  }

  // Silence B must stop strictly before word "hello" (6.0)
  const cutB = cuts.find((c) => c.start >= 4.9 && c.start < 6.0);
  assert.ok(cutB, 'Expected Silence B cut before word "hello"');
  assert.ok(cutB.end <= 6.0, `Cut B end (${cutB.end}) must not cross word start 6.0`);

  // Silence C [9.0..9.7] touches the 0.6s window before punchline at 9.75 -> protected!
  const cutC = cuts.find((c) => c.start >= 8.8 && c.end <= 9.8);
  assert.equal(cutC, undefined, 'Pause before punchline highlight must be protected');

  // Silence D edges should snap to frame grid (30fps)
  const cutD = cuts.find((c) => c.start >= 12.9 && c.end <= 15.1);
  assert.ok(cutD, 'Expected Silence D cut');
  const startFrameRemainder = Math.abs(cutD.start * 30 - Math.round(cutD.start * 30));
  const endFrameRemainder = Math.abs(cutD.end * 30 - Math.round(cutD.end * 30));
  assert.ok(startFrameRemainder < 0.05 && endFrameRemainder < 0.05, 'Cut edges snap to 30fps grid');
});

test('computeSilenceCuts in shorten_pauses mode keeps keepPauseSec of each long pause', () => {
  const env = buildEnvelope(10, -18);
  setDbRange(env, 2.0, 6.0, -64); // 4.0s pause

  const settings: SilenceSettings = {
    ...DEFAULT_SILENCE_SETTINGS,
    mode: 'shorten_pauses',
    keepPauseSec: 0.4,
    padBeforeSpeechSec: 0.1,
    padAfterSpeechSec: 0.1,
    snapToQuietPoint: false,
  };

  const cuts = computeSilenceCuts(env, settings, [], [], 30);
  assert.equal(cuts.length, 1);
  // Raw 2.0..6.0 -> padded 2.1..5.9 (3.8s) -> shorten_pauses keeps 0.4s -> cut ~3.4s
  const dur = cuts[0].end - cuts[0].start;
  assert.ok(dur >= 3.3 && dur <= 3.5, `Expected ~3.4s shortened cut, got ${dur}`);
});

test('autoCalibrate Otsu threshold separates bimodal noise and speech cleanly', () => {
  const env = buildEnvelope(20, -16); // half speech around -16 dB
  setDbRange(env, 0, 10, -62); // half silence around -62 dB

  const cal = autoCalibrate(env);
  assert.ok(cal.noiseFloorDb < -50, `Expected noiseFloorDb < -50, got ${cal.noiseFloorDb}`);
  assert.ok(cal.speechLevelDb > -25, `Expected speechLevelDb > -25, got ${cal.speechLevelDb}`);
  assert.ok(
    cal.suggestedMaxDb > -58 && cal.suggestedMaxDb < -22,
    `Expected suggestedMaxDb between noise and speech, got ${cal.suggestedMaxDb}`
  );
  assert.equal(cal.histogram.length, 121);
});

test('refineBoundaries snaps AI cuts to nearby quiet troughs without altering locked or audio cuts', () => {
  const env = buildEnvelope(10, -20);
  // Put quiet trough at 2.05s and 3.45s (within ±80ms of 2.0s and 3.5s)
  setDbRange(env, 2.04, 2.06, -72);
  setDbRange(env, 3.44, 3.46, -75);

  const aiCut: CutItem = {
    id: 'ai-1',
    enabled: true,
    start: 2.0,
    end: 3.5,
    reason: 'filler',
    source: 'ai',
  };
  const lockedCut: CutItem = {
    id: 'locked-1',
    enabled: true,
    start: 6.0,
    end: 7.0,
    reason: 'mistake',
    source: 'manual',
    locked: true,
  };

  const refined = refineBoundaries([aiCut, lockedCut], env, 30, 0.08);
  assert.ok(Math.abs(refined[0].start - 2.067) < 0.04);
  assert.ok(Math.abs(refined[0].end - 3.467) < 0.04);
  assert.equal(refined[1].start, 6.0);
  assert.equal(refined[1].end, 7.0);
});

test('mergeAudioAndAiCuts preserves locked Force Keep/Remove cuts and lets AI cuts win overlaps', () => {
  const audioCuts: CutItem[] = [
    { id: 'a1', enabled: true, start: 1.0, end: 4.0, reason: 'silence', source: 'audio', avgDb: -60, maxDb: -55 },
    { id: 'a2', enabled: true, start: 8.0, end: 11.0, reason: 'silence', source: 'audio', avgDb: -62, maxDb: -58 },
  ];
  const existingCuts: CutItem[] = [
    { id: 'ai1', enabled: true, start: 2.0, end: 3.0, reason: 'false_start', source: 'ai' },
    { id: 'keep1', enabled: false, start: 9.0, end: 10.0, reason: 'silence', source: 'manual', locked: true, note: 'Force keep' },
  ];

  const merged = mergeAudioAndAiCuts(audioCuts, existingCuts, 15, true, []);
  // ai1 and keep1 must both survive untouched
  assert.ok(merged.some((c) => c.id === 'ai1' && c.start === 2.0 && c.end === 3.0));
  assert.ok(merged.some((c) => c.id === 'keep1' && c.locked && !c.enabled));
  // Audio cuts must NOT overlap keep1 [9..10] or ai1 [2..3]
  const audioOut = merged.filter((c) => c.source === 'audio');
  for (const c of audioOut) {
    assert.equal(Math.min(c.end, 3.0) > Math.max(c.start, 2.0), false);
    assert.equal(Math.min(c.end, 10.0) > Math.max(c.start, 9.0), false);
  }
});

test('parseFfmpegLevelsText parses -inf, CRLF, and metadata lines and rejects invalid files', () => {
  const sample = [
    'frame:0    pts:0       pts_time:0\r',
    'lavfi.astats.Overall.RMS_level=-inf\r',
    'frame:1    pts:480     pts_time:0.010\r',
    'lavfi.astats.Overall.RMS_level=-62.41\r',
    'frame:2    pts:960     pts_time:0.020\r',
    'lavfi.astats.Overall.RMS_level=-18.25\r',
  ].join('\n');

  const res = parseFfmpegLevelsText(sample, 0.01);
  assert.equal(res.frameCount, 3);
  assert.equal(res.envelope.source, 'ffmpeg-import');
  assert.equal(res.envelope.levelsDb[0], -120);
  assert.ok(Math.abs(res.envelope.levelsDb[1] - -62.41) < 0.05);
  assert.ok(Math.abs(res.envelope.levelsDb[2] - -18.25) < 0.05);

  assert.throws(() => parseFfmpegLevelsText('   '), /empty/i);
  assert.throws(() => parseFfmpegLevelsText('random garbage'), /No valid/i);
});

test('parseFfmpegSilenceDetectLog parses intervals and handles Stage 3 browser stub', async () => {
  const log = `
[silencedetect @ 0x1] silence_start: 1.25
[silencedetect @ 0x1] silence_end: 2.85 | silence_duration: 1.60
[silencedetect @ 0x1] silence_start: 5.5
[silencedetect @ 0x1] silence_end: 6.4 | silence_duration: 0.90
  `;
  const parsed = parseFfmpegSilenceDetectLog(log, 10);
  assert.equal(parsed.intervals.length, 2);
  assert.equal(parsed.envelope.source, 'ffmpeg-silencedetect');
  assert.deepEqual(parsed.intervals[0], { start: 1.25, end: 2.85 });

  const stubRes = await extractLevels(new File([], 'clip.mp4'));
  assert.equal(stubRes.ok, false);
  assert.equal(stubRes.reason, 'not available yet');
});

test('detectRepeatedTakes catches consecutive English & Arabic 3-word retakes within 15s', () => {
  const transcript: TranscriptSegment[] = [
    {
      id: 's1',
      start: 1.0,
      end: 3.0,
      text: 'Welcome back everyone to my uh mistake.',
      words: [
        { word: 'Welcome', start: 1.0, end: 1.3 },
        { word: 'back', start: 1.35, end: 1.6 },
        { word: 'everyone', start: 1.65, end: 2.0 },
        { word: 'mistake.', start: 2.1, end: 2.6 },
      ],
    },
    {
      id: 's2',
      start: 4.5,
      end: 7.0,
      text: 'Welcome back everyone, today we build a faster workflow.',
      words: [
        { word: 'Welcome', start: 4.5, end: 4.8 },
        { word: 'back', start: 4.85, end: 5.1 },
        { word: 'everyone,', start: 5.15, end: 5.5 },
        { word: 'today', start: 5.6, end: 6.0 },
      ],
    },
    {
      id: 's3',
      start: 22.0,
      end: 24.0,
      text: 'النهاردة هنتكلم عن المونتاج',
      words: [
        { word: 'النهاردة', start: 22.0, end: 22.4 },
        { word: 'هنتكلم', start: 22.45, end: 22.9 },
        { word: 'عن', start: 22.95, end: 23.2 },
        { word: 'المونتاج', start: 23.25, end: 23.8 },
      ],
    },
    {
      id: 's4',
      start: 26.0,
      end: 29.0,
      text: 'النهاردة هنتكلم عن أدوات مجانية تماماً.',
      words: [
        { word: 'النهاردة', start: 26.0, end: 26.4 },
        { word: 'هنتكلم', start: 26.45, end: 26.9 },
        { word: 'عن', start: 26.95, end: 27.2 },
        { word: 'أدوات', start: 27.25, end: 27.8 },
      ],
    },
  ];

  const cands = detectRepeatedTakes(transcript, 15);
  assert.equal(cands.length, 2);
  assert.equal(cands[0].needsReview, true);
  assert.equal(cands[0].start, 1.0);
  assert.equal(cands[1].firstThreeWords, 'النهاردة هنتكلم عن');

  // Verify synthetic envelope generator runs cleanly offline
  const synth = generateSyntheticEnvelopeForProject(
    { transcript, cuts: [] },
    30
  );
  assert.equal(synth.source, 'synthetic');
  assert.ok(synth.levelsDb.length >= 3000);
});
