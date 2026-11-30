import assert from 'node:assert/strict';
import test from 'node:test';
import type { DiscoveredGeminiModel } from '../types/modelPool.ts';
import {
  EdlSchemaError,
  mergeChunksIntoEdl,
  repairAndParseJson,
  validateAndNormalizeChunkEdl,
  validatePatchOperationsResponse,
} from './edlValidation.ts';
import {
  applyQuotaErrorToMap,
  buildDefaultPoolFromDiscovered,
  detectQualityDivergence,
  getNextMidnightPacificMs,
  parseApiErrorDetails,
  pickNextReadyEntry,
  quotaKey,
} from './quotaTracker.ts';

test('model discovery default pool puts Flash first, Flash-Lite fallback, Lite first in chatRefine, and excludes Pro', () => {
  const discovered: DiscoveredGeminiModel[] = [
    {
      id: 'gemini-2.5-pro',
      resourceName: 'models/gemini-2.5-pro',
      displayName: 'Gemini 2.5 Pro',
      description: '',
      supportedActions: ['generateContent'],
      inputTokenLimit: 1048576,
      outputTokenLimit: 8192,
      tier: 'pro',
      supportsVideo: true,
      estimatedTpm: 125000,
      estimatedRpd: 50,
    },
    {
      id: 'gemini-2.5-flash',
      resourceName: 'models/gemini-2.5-flash',
      displayName: 'Gemini 2.5 Flash',
      description: '',
      supportedActions: ['generateContent'],
      inputTokenLimit: 1048576,
      outputTokenLimit: 8192,
      tier: 'flash',
      supportsVideo: true,
      estimatedTpm: 250000,
      estimatedRpd: 250,
    },
    {
      id: 'gemini-2.5-flash-lite',
      resourceName: 'models/gemini-2.5-flash-lite',
      displayName: 'Gemini 2.5 Flash-Lite',
      description: '',
      supportedActions: ['generateContent'],
      inputTokenLimit: 1048576,
      outputTokenLimit: 8192,
      tier: 'lite',
      supportsVideo: true,
      estimatedTpm: 250000,
      estimatedRpd: 1000,
    },
  ];

  const pool = buildDefaultPoolFromDiscovered(discovered);
  assert.deepEqual(
    pool.chains.videoAnalysis.map((e) => e.model),
    ['gemini-2.5-flash', 'gemini-2.5-flash-lite']
  );
  assert.deepEqual(
    pool.chains.textAnalysis.map((e) => e.model),
    ['gemini-2.5-flash', 'gemini-2.5-flash-lite']
  );
  assert.deepEqual(
    pool.chains.chatRefine.map((e) => e.model),
    ['gemini-2.5-flash-lite', 'gemini-2.5-flash']
  );
  assert.equal(
    [...pool.chains.videoAnalysis, ...pool.chains.textAnalysis, ...pool.chains.chatRefine].some(
      (e) => e.model.includes('pro')
    ),
    false
  );
});

test('quota tracker parses PerMinute, PerDay, 503, 404, 401/403, and error-named model accurately', () => {
  const now = Date.UTC(2026, 10, 30, 18, 0, 0);

  // 1. PerMinute 429 with RetryInfo and different errorModel
  const rpmBody = {
    error: {
      code: 429,
      message: 'Quota exceeded for quota metric GenerateContentRequests',
      details: [
        {
          '@type': 'type.googleapis.com/google.rpc.QuotaFailure',
          violations: [
            {
              quotaId: 'GenerateRequestsPerMinutePerProjectPerModel-FreeTier',
              quotaDimensions: { model: 'gemini-2.5-flash' },
            },
          ],
        },
        {
          '@type': 'type.googleapis.com/google.rpc.RetryInfo',
          retryDelay: '36s',
        },
      ],
    },
  };
  const parsedRpm = parseApiErrorDetails(429, rpmBody, 'gemini-2.5-flash-preview', null, now);
  assert.equal(parsedRpm.kind, 'rate_limit_minute');
  assert.equal(parsedRpm.cooldownMs, 36_000);
  assert.equal(parsedRpm.errorModel, 'gemini-2.5-flash');

  let map = applyQuotaErrorToMap({}, 'gemini', 'gemini', 'gemini-2.5-flash-preview', parsedRpm, now);
  assert.equal(map[quotaKey('gemini', 'gemini-2.5-flash-preview')].status, 'cooling');
  assert.equal(map[quotaKey('gemini', 'gemini-2.5-flash')].status, 'cooling');

  // 2. PerDay 429 without retryDelay => next midnight Pacific
  const rpdBody = {
    error: {
      code: 429,
      message: 'Daily quota exhausted',
      details: [
        {
          '@type': 'type.googleapis.com/google.rpc.QuotaFailure',
          violations: [{ quotaId: 'GenerateRequestsPerDayPerProjectPerModel-FreeTier' }],
        },
      ],
    },
  };
  const parsedRpd = parseApiErrorDetails(429, rpdBody, 'gemini-2.5-flash', null, now);
  assert.equal(parsedRpd.kind, 'rate_limit_day');
  assert.equal(parsedRpd.exhaustedUntilMs, getNextMidnightPacificMs(now));
  map = applyQuotaErrorToMap(map, 'gemini', 'gemini', 'gemini-2.5-flash', parsedRpd, now);
  assert.equal(map[quotaKey('gemini', 'gemini-2.5-flash')].status, 'exhausted');

  // 3. 503 => 30s cooldown
  const err503 = parseApiErrorDetails(503, 'Service unavailable', 'gemini-2.5-flash-lite', null, now);
  assert.equal(err503.kind, 'service_unavailable');
  assert.equal(err503.cooldownMs, 30_000);

  // 4. 404 => disabled
  const err404 = parseApiErrorDetails(404, 'Not found', 'old-model', null, now);
  assert.equal(err404.kind, 'not_found');
  assert.equal(err404.disableModel, true);

  // 5. 401/403 => invalid_key stopPipeline
  const err401 = parseApiErrorDetails(401, 'Unauthorized', 'gemini-2.5-flash', null, now);
  assert.equal(err401.kind, 'invalid_key');
  assert.equal(err401.stopPipeline, true);
});

test('failover selects next ready model, or earliest cooling, or all_exhausted', () => {
  const now = 1_700_000_000_000;
  const discovered: DiscoveredGeminiModel[] = [
    {
      id: 'gemini-2.5-flash',
      resourceName: 'models/gemini-2.5-flash',
      displayName: 'Flash',
      description: '',
      supportedActions: ['generateContent'],
      inputTokenLimit: 1048576,
      outputTokenLimit: 8192,
      tier: 'flash',
      supportsVideo: true,
      estimatedTpm: 250000,
      estimatedRpd: 250,
    },
    {
      id: 'gemini-2.5-flash-lite',
      resourceName: 'models/gemini-2.5-flash-lite',
      displayName: 'Flash-Lite',
      description: '',
      supportedActions: ['generateContent'],
      inputTokenLimit: 1048576,
      outputTokenLimit: 8192,
      tier: 'lite',
      supportsVideo: true,
      estimatedTpm: 250000,
      estimatedRpd: 1000,
    },
  ];
  const pool = buildDefaultPoolFromDiscovered(discovered);
  const chain = pool.chains.videoAnalysis;

  const coolingFlash = applyQuotaErrorToMap(
    {},
    'gemini',
    'gemini',
    'gemini-2.5-flash',
    {
      kind: 'rate_limit_minute',
      status: 429,
      message: 'RPM',
      requestedModel: 'gemini-2.5-flash',
      cooldownMs: 36_000,
    },
    now
  );

  // Switches immediately to fallback Flash-Lite
  const sel1 = pickNextReadyEntry(chain, coolingFlash, now);
  assert.equal(sel1.kind, 'ready');
  if (sel1.kind === 'ready') {
    assert.equal(sel1.entry.model, 'gemini-2.5-flash-lite');
    assert.equal(sel1.index, 1);
  }

  // When both are cooling, returns earliest cooldown
  const bothCooling = applyQuotaErrorToMap(
    coolingFlash,
    'gemini',
    'gemini',
    'gemini-2.5-flash-lite',
    {
      kind: 'rate_limit_minute',
      status: 429,
      message: 'RPM',
      requestedModel: 'gemini-2.5-flash-lite',
      cooldownMs: 12_000,
    },
    now
  );
  const sel2 = pickNextReadyEntry(chain, bothCooling, now);
  assert.equal(sel2.kind, 'all_cooling');
  if (sel2.kind === 'all_cooling') {
    assert.equal(sel2.entry.model, 'gemini-2.5-flash-lite');
    assert.equal(sel2.earliestUntilMs, now + 12_000);
  }
});

test('shared JSON repair, strict schema rejection, relative timestamp normalization, and divergence detection', () => {
  // Repairs markdown fence + trailing comma
  const fenced = 'Here is the JSON:\n```json\n{"scenes":[{"start":2,"end":8,"description":"Intro","energy":7},],"cuts":[],"highlights":[],"subtitles":[],"vfx":[],"sfx":[],"motionGraphics":[],"chunkSummary":"Intro summary",}\n```';
  const parsed = repairAndParseJson(fenced);
  const validated = validateAndNormalizeChunkEdl(parsed, {
    chunkIndex: 1,
    chunkStart: 600,
    chunkEnd: 1200,
    videoDuration: 1800,
    isTranscriptOnly: false,
    producedByModel: 'gemini-2.5-flash',
  });
  // Relative 2..8 in chunk 1 (600..1200) normalized to 602..608
  assert.equal(validated.normalizedFromRelative, true);
  assert.equal(validated.scenes[0].start, 602);
  assert.equal(validated.scenes[0].id, 'c1-scenes-0');
  assert.equal(validated.scenes[0].enabled, true);

  // Rejects prohibited speed_ramp VFX
  assert.throws(
    () =>
      validateAndNormalizeChunkEdl(
        {
          scenes: [],
          cuts: [],
          highlights: [],
          subtitles: [],
          vfx: [{ start: 1, duration: 1, effect: 'speed_ramp', intensity: 0.5, reason: 'bad' }],
          sfx: [],
          motionGraphics: [],
          chunkSummary: '',
        },
        {
          chunkIndex: 0,
          chunkStart: 0,
          chunkEnd: 600,
          videoDuration: 600,
          isTranscriptOnly: false,
          producedByModel: 'gemini-2.5-flash',
        }
      ),
    EdlSchemaError
  );

  // Rejects invalid patch output
  assert.throws(() => validatePatchOperationsResponse('{"foo": 123}'), EdlSchemaError);

  // Quality divergence & overlap deduplication
  const merged = mergeChunksIntoEdl([
    {
      provenance: {
        chunkIndex: 0,
        start: 0,
        end: 600,
        provider: 'gemini',
        providerKind: 'gemini',
        model: 'gemini-2.5-flash',
        tier: 'flash',
        isFallback: false,
        chainPosition: 0,
        tokenCount: 1000,
        producedAt: 1,
      },
      transcript: [],
      scenes: [{ id: 'c0-scenes-0', enabled: true, start: 596, end: 600, description: 'S1', energy: 5 }],
      cuts: [],
      highlights: [],
      subtitles: [],
      vfx: [],
      sfx: [],
      motionGraphics: [],
      summary: 'Part 1',
    },
    {
      provenance: {
        chunkIndex: 1,
        start: 595,
        end: 1195,
        provider: 'gemini',
        providerKind: 'gemini',
        model: 'gemini-2.5-flash-lite',
        tier: 'lite',
        isFallback: true,
        chainPosition: 1,
        tokenCount: 900,
        producedAt: 2,
      },
      transcript: [],
      scenes: [{ id: 'c1-scenes-0', enabled: true, start: 596.2, end: 600.1, description: 'S1 dup', energy: 5 }],
      cuts: [],
      highlights: [],
      subtitles: [],
      vfx: [],
      sfx: [],
      motionGraphics: [],
      summary: 'Part 2',
    },
  ]);
  assert.equal(merged.scenes.length, 1);

  const div = detectQualityDivergence([
    {
      provenance: {
        chunkIndex: 0,
        start: 0,
        end: 600,
        provider: 'gemini',
        providerKind: 'gemini',
        model: 'gemini-2.5-flash',
        tier: 'flash',
        isFallback: false,
        chainPosition: 0,
        tokenCount: 1000,
        producedAt: 1,
      },
      transcript: [],
      scenes: [],
      cuts: [],
      highlights: [],
      subtitles: [],
      vfx: [],
      sfx: [],
      motionGraphics: [],
      summary: '',
    },
    {
      provenance: {
        chunkIndex: 1,
        start: 595,
        end: 1195,
        provider: 'gemini',
        providerKind: 'gemini',
        model: 'gemini-2.5-flash-lite',
        tier: 'lite',
        isFallback: true,
        chainPosition: 1,
        tokenCount: 900,
        producedAt: 2,
      },
      transcript: [],
      scenes: [],
      cuts: [],
      highlights: [],
      subtitles: [],
      vfx: [],
      sfx: [],
      motionGraphics: [],
      summary: '',
    },
  ]);
  assert.equal(div.hasDivergence, true);
  assert.deepEqual(div.fallbackChunkIndexes, [1]);
});

import {
  dedupeOverlappingSameTypeVfx,
  enforceVfxStyleDensity,
  mergeAndPostProcessEdl,
  snapSilenceCutsToWordGaps,
} from './edlValidation.ts';
import { refreshQuotaMap } from './quotaTracker.ts';
import { splitChunkWindowInHalf } from './analysisPipeline.ts';

test('timestamp sanity check drops out-of-range items while normalizing relative timestamps', () => {
  const validated = validateAndNormalizeChunkEdl(
    {
      transcript: [],
      scenes: [
        { start: 10, end: 25, description: 'Valid relative scene', energy: 7 },
        { start: 750, end: 780, description: 'Out of chunk bounds', energy: 6 },
      ],
      cuts: [
        { start: 5, end: 7, reason: 'silence' },
        { start: 900, end: 910, reason: 'dead_air' },
      ],
      highlights: [{ time: 18, type: 'punchline', importance: 9 }],
      vfx: [{ start: 18, duration: 1.5, effect: 'punch_in', intensity: 0.8, reason: 'Impact' }],
      sfx: [{ time: 18, sound: 'whoosh', volume: 0.4 }],
      motionGraphics: [
        { start: 18, duration: 2, kind: 'callout', text: 'Key point', position: 'top_right', animation: 'spring_pop' },
      ],
      chunkSummary: 'Window summary',
    },
    {
      chunkIndex: 1,
      chunkStart: 600,
      chunkEnd: 1200,
      videoDuration: 1400,
      isTranscriptOnly: false,
      producedByModel: 'gemini-2.5-flash',
    }
  );

  assert.equal(validated.normalizedFromRelative, true);
  assert.equal(validated.scenes.length, 1);
  assert.equal(validated.scenes[0].start, 610);
  assert.equal(validated.cuts.length, 1);
  assert.equal(validated.cuts[0].id, 'c1-cuts-0');
  assert.equal(validated.droppedOutOfRange, 2);
});

test('mergeAndPostProcessEdl dedupes 5s overlap, snaps silence cuts, guards VFX density, and runs Arabic particle subtitle grouper', () => {
  const merged = mergeAndPostProcessEdl(
    [
      {
        provenance: {
          chunkIndex: 0,
          start: 0,
          end: 600,
          provider: 'gemini',
          providerKind: 'gemini',
          model: 'gemini-2.5-flash',
          tier: 'flash',
          isFallback: false,
          chainPosition: 0,
          tokenCount: 1200,
          producedAt: 1,
        },
        transcript: [
          {
            id: 'c0-transcript-0',
            start: 1.0,
            end: 3.4,
            text: 'أهلاً بيكم في الفيديو الجديد',
            words: [
              { word: 'أهلاً', start: 1.0, end: 1.4 },
              { word: 'بيكم', start: 1.45, end: 1.8 },
              { word: 'في', start: 1.85, end: 2.0 },
              { word: 'الفيديو', start: 2.05, end: 2.6 },
              { word: 'الجديد', start: 2.65, end: 3.4 },
            ],
          },
        ],
        scenes: [{ id: 'c0-scenes-0', enabled: true, start: 595.5, end: 599.5, description: 'Overlap low', energy: 4 }],
        cuts: [
          // Silence cut overlapping word "بيكم" (1.45..1.8) should snap to gap 3.4..5.0
          { id: 'c0-cuts-0', enabled: true, start: 1.5, end: 2.2, reason: 'silence' },
          // Two adjacent cuts < 0.5s apart should merge
          { id: 'c0-cuts-1', enabled: true, start: 10.0, end: 11.0, reason: 'dead_air' },
          { id: 'c0-cuts-2', enabled: true, start: 11.3, end: 12.4, reason: 'dead_air' },
        ],
        highlights: [{ id: 'c0-highlights-0', enabled: true, time: 597, type: 'key_point', importance: 5 }],
        subtitles: [],
        vfx: [
          { id: 'c0-vfx-0', enabled: true, start: 15, duration: 3, effect: 'punch_in', intensity: 0.4, reason: 'a' },
          { id: 'c0-vfx-1', enabled: true, start: 16, duration: 2, effect: 'punch_in', intensity: 0.9, reason: 'b' },
          { id: 'c0-vfx-2', enabled: true, start: 19, duration: 2, effect: 'shake', intensity: 0.5, reason: 'too dense for cinematic' },
        ],
        sfx: [],
        motionGraphics: [],
        summary: 'Chunk 0',
      },
      {
        provenance: {
          chunkIndex: 1,
          start: 595,
          end: 650,
          provider: 'gemini',
          providerKind: 'gemini',
          model: 'gemini-2.5-flash',
          tier: 'flash',
          isFallback: false,
          chainPosition: 0,
          tokenCount: 500,
          producedAt: 2,
        },
        transcript: [],
        scenes: [{ id: 'c1-scenes-0', enabled: true, start: 595.6, end: 599.6, description: 'Overlap high', energy: 9 }],
        cuts: [],
        highlights: [{ id: 'c1-highlights-0', enabled: true, time: 597.2, type: 'key_point', importance: 9 }],
        subtitles: [],
        vfx: [],
        sfx: [],
        motionGraphics: [],
        summary: 'Chunk 1',
      },
    ],
    {
      videoDuration: 650,
      settings: {
        editingStyle: 'cinematic',
        subtitleStyle: 'bold_center',
        videoType: 'short_form',
        modules: {
          autoCuts: true,
          subtitles: true,
          vfx: true,
          sfx: true,
          motionGraphics: true,
        },
      },
    }
  );

  // Higher-importance / higher-energy items won overlap dedupe
  assert.equal(merged.scenes.length, 1);
  assert.equal(merged.scenes[0].description, 'Overlap high');
  assert.equal(merged.highlights.length, 1);
  assert.equal(merged.highlights[0].importance, 9);

  // Adjacent cuts merged & silence cut snapped to nearest silence gap (leading 0..0.7s) without cutting speech 1.0..3.4s
  assert.equal(merged.cuts.some((c) => c.start >= 0 && c.end <= 1.0 && c.end - c.start >= 0.3), true);
  assert.equal(merged.cuts.some((c) => c.start === 10 && c.end === 12.4), true);

  // Same-type VFX overlap deduped keeping 0.9 intensity, and cinematic density (>= 20s) filtered 19s shake
  assert.equal(merged.vfx.length, 1);
  assert.equal(merged.vfx[0].intensity, 0.9);

  // Stage 1 local subtitle grouper ran and did NOT end a caption on Arabic particle "في"
  assert.ok(merged.subtitles.length >= 1);
  for (const sub of merged.subtitles) {
    const lastWord = sub.words[sub.words.length - 1]?.word;
    assert.notEqual(lastWord, 'في');
  }

  // Direct helper assertions
  const snapped = snapSilenceCutsToWordGaps(
    [{ id: 'cut-x', enabled: true, start: 2.0, end: 2.8, reason: 'silence' }],
    [{ word: 'hello', start: 0.1, end: 3.0 }],
    10
  );
  assert.equal(snapped[0].start, 3.0);

  const noSameTypeOverlap = dedupeOverlappingSameTypeVfx([
    { id: 'v1', enabled: true, start: 5, duration: 4, effect: 'zoom_in', intensity: 0.4, reason: 'r1' },
    { id: 'v2', enabled: true, start: 7, duration: 3, effect: 'zoom_in', intensity: 0.85, reason: 'r2' },
  ]);
  assert.equal(noSameTypeOverlap.length, 1);
  assert.equal(noSameTypeOverlap[0].id, 'v2');

  const densityGuarded = enforceVfxStyleDensity(
    [
      { id: 'a', enabled: true, start: 1, duration: 1, effect: 'zoom_in', intensity: 0.5, reason: 'a' },
      { id: 'b', enabled: true, start: 3, duration: 1, effect: 'shake', intensity: 0.9, reason: 'b' },
      { id: 'c', enabled: true, start: 25, duration: 1, effect: 'flash', intensity: 0.7, reason: 'c' },
    ],
    'cinematic'
  );
  assert.deepEqual(
    densityGuarded.map((v) => v.id),
    ['b', 'c']
  );
});

test('quota state transitions: cooling -> ready after expiry and exhausted -> ready after Pacific midnight rollover', () => {
  const beforeMidnightPT = Date.UTC(2026, 10, 30, 18, 0, 0); // 10:00 AM PT on Nov 30
  const afterCooling = beforeMidnightPT + 40_000;
  const afterMidnightPT = getNextMidnightPacificMs(beforeMidnightPT) + 5_000;

  let map = applyQuotaErrorToMap(
    {},
    'gemini',
    'gemini',
    'gemini-2.5-flash',
    {
      kind: 'rate_limit_minute',
      status: 429,
      message: 'RPM limit',
      requestedModel: 'gemini-2.5-flash',
      cooldownMs: 36_000,
    },
    beforeMidnightPT
  );
  map = applyQuotaErrorToMap(
    map,
    'gemini',
    'gemini',
    'gemini-2.5-flash-lite',
    {
      kind: 'rate_limit_day',
      status: 429,
      message: 'RPD limit',
      requestedModel: 'gemini-2.5-flash-lite',
      exhaustedUntilMs: getNextMidnightPacificMs(beforeMidnightPT),
    },
    beforeMidnightPT
  );

  // At +40s, cooling flash recovers to ready while lite remains exhausted
  const refreshedAfterCooling = refreshQuotaMap(map, afterCooling);
  assert.equal(refreshedAfterCooling[quotaKey('gemini', 'gemini-2.5-flash')].status, 'ready');
  assert.equal(refreshedAfterCooling[quotaKey('gemini', 'gemini-2.5-flash-lite')].status, 'exhausted');

  // After midnight PT, exhausted lite recovers to ready and daily counters reset
  const refreshedAfterMidnight = refreshQuotaMap(refreshedAfterCooling, afterMidnightPT);
  assert.equal(refreshedAfterMidnight[quotaKey('gemini', 'gemini-2.5-flash-lite')].status, 'ready');
  assert.equal(refreshedAfterMidnight[quotaKey('gemini', 'gemini-2.5-flash-lite')].requestsToday, 0);
});

test('patch validation accepts valid add/update/remove operations and rejects malformed ones', () => {
  const patches = validatePatchOperationsResponse(
    JSON.stringify([
      { op: 'add', track: 'sfx', item: { time: 12.5, sound: 'pop', volume: 0.4 } },
      { op: 'update', track: 'cuts', id: 'c0-cuts-0', item: { end: 4.5 } },
      { op: 'remove', track: 'vfx', id: 'c0-vfx-1' },
    ])
  );
  assert.equal(patches.length, 3);
  assert.equal(patches[1].id, 'c0-cuts-0');

  assert.throws(
    () =>
      validatePatchOperationsResponse(
        JSON.stringify([{ op: 'update', track: 'cuts', item: { end: 5 } }])
      ),
    EdlSchemaError
  );
  assert.throws(
    () =>
      validatePatchOperationsResponse(
        JSON.stringify([{ op: 'add', track: 'unknown_track', item: { start: 1 } }])
      ),
    EdlSchemaError
  );
});

test('splitChunkWindowInHalf halves windows with 5s overlap and stops cleanly at minimal <=30s window', () => {
  const split = splitChunkWindowInHalf({ chunkIndex: 0, start: 0, end: 600 }, 2);
  assert.ok(split !== null);
  assert.equal(split[0].start, 0);
  assert.equal(split[0].end, 302.5);
  assert.equal(split[1].chunkIndex, 2);
  assert.equal(split[1].start, 297.5);
  assert.equal(split[1].end, 600);

  const tooSmall = splitChunkWindowInHalf({ chunkIndex: 4, start: 100, end: 130 }, 5);
  assert.equal(tooSmall, null);
});

