import type {
  CompletedChunkRecord,
  DiscoveredGeminiModel,
  ModelPoolConfig,
  ModelPoolProviderKind,
  ModelTier,
  PoolChainEntry,
  QuotaRecord,
  TaskChainName,
} from '../types/modelPool.ts';

export function quotaKey(provider: string, model: string): string {
  return `${provider}::${model}`;
}

export function getPacificDayKey(nowMs = Date.now()): string {
  const fmt = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Los_Angeles',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  });
  return fmt.format(new Date(nowMs));
}

/**
 * Computes the next 00:00:00 timestamp in America/Los_Angeles (handles PST/PDT transitions).
 */
export function getNextMidnightPacificMs(nowMs = Date.now()): number {
  const currentDay = getPacificDayKey(nowMs);
  // Step forward in 30-minute increments until Pacific calendar day advances, then binary refine to 1s
  let probe = nowMs + 60_000;
  const maxHorizon = nowMs + 28 * 3600_000;
  while (probe < maxHorizon && getPacificDayKey(probe) === currentDay) {
    probe += 30 * 60_000;
  }
  let lo = Math.max(nowMs, probe - 30 * 60_000);
  let hi = probe;
  while (hi - lo > 1000) {
    const mid = Math.floor((lo + hi) / 2);
    if (getPacificDayKey(mid) === currentDay) {
      lo = mid;
    } else {
      hi = mid;
    }
  }
  return hi;
}

export function formatPacificResetTime(ms: number): string {
  const d = new Date(ms);
  const local = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  const pt = d.toLocaleTimeString('en-US', {
    timeZone: 'America/Los_Angeles',
    hour: '2-digit',
    minute: '2-digit',
    timeZoneName: 'short',
  });
  return `${local} (${pt})`;
}

export function parseRetryDelayMs(retryDelay: unknown): number | null {
  if (typeof retryDelay === 'number' && Number.isFinite(retryDelay) && retryDelay > 0) {
    return Math.round(retryDelay * 1000);
  }
  if (typeof retryDelay === 'string') {
    const trimmed = retryDelay.trim();
    // Matches "36s", "36.5s", "1m12s", "2m"
    const minSec = trimmed.match(/^(?:(\d+)m)?(?:(\d+(?:\.\d+)?)s)?$/i);
    if (minSec && (minSec[1] || minSec[2])) {
      const mins = minSec[1] ? Number(minSec[1]) : 0;
      const secs = minSec[2] ? Number(minSec[2]) : 0;
      const ms = Math.round((mins * 60 + secs) * 1000);
      return ms > 0 ? ms : null;
    }
    const numeric = Number(trimmed);
    if (Number.isFinite(numeric) && numeric > 0) {
      return Math.round(numeric * 1000);
    }
  }
  if (retryDelay && typeof retryDelay === 'object') {
    const obj = retryDelay as { seconds?: number | string; nanos?: number };
    const secs = Number(obj.seconds ?? 0);
    const nanos = Number(obj.nanos ?? 0);
    const totalMs = Math.round(secs * 1000 + nanos / 1e6);
    if (Number.isFinite(totalMs) && totalMs > 0) {
      return totalMs;
    }
  }
  return null;
}

export type ParsedErrorKind =
  | 'rate_limit_minute'
  | 'rate_limit_day'
  | 'service_unavailable'
  | 'not_found'
  | 'invalid_key'
  | 'schema_error'
  | 'transient';

export interface ParsedApiError {
  kind: ParsedErrorKind;
  status: number;
  message: string;
  requestedModel: string;
  errorModel?: string;
  quotaId?: string;
  cooldownMs?: number;
  exhaustedUntilMs?: number;
  disableModel?: boolean;
  stopPipeline?: boolean;
}

function tryParseJsonString(val: unknown): unknown {
  if (typeof val !== 'string') return val;
  const trimmed = val.trim();
  if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) return val;
  try {
    return JSON.parse(trimmed);
  } catch {
    return val;
  }
}

export function parseApiErrorDetails(
  status: number,
  rawBody: unknown,
  requestedModel: string,
  retryAfterHeader?: string | null,
  nowMs = Date.now()
): ParsedApiError {
  const parsed = tryParseJsonString(rawBody);
  const root = parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null;
  const nestedError =
    root?.error && typeof root.error === 'object'
      ? (root.error as Record<string, unknown>)
      : root;

  const rawMsg =
    (typeof nestedError?.message === 'string' && nestedError.message) ||
    (typeof root?.message === 'string' && root.message) ||
    (typeof rawBody === 'string' && rawBody) ||
    `Upstream HTTP ${status}`;

  // Inspect Google RPC details (QuotaFailure + RetryInfo)
  const details = Array.isArray(nestedError?.details) ? nestedError.details : [];
  let quotaId: string | undefined;
  let errorModel: string | undefined;
  let retryDelayMs: number | null = retryAfterHeader ? parseRetryDelayMs(retryAfterHeader) : null;

  for (const d of details) {
    if (!d || typeof d !== 'object') continue;
    const det = d as Record<string, unknown>;
    const typeStr = typeof det['@type'] === 'string' ? det['@type'] : '';

    if (typeStr.includes('QuotaFailure') && Array.isArray(det.violations)) {
      for (const v of det.violations) {
        if (!v || typeof v !== 'object') continue;
        const viol = v as Record<string, unknown>;
        if (typeof viol.quotaId === 'string' && !quotaId) {
          quotaId = viol.quotaId;
        }
        const dims =
          viol.quotaDimensions && typeof viol.quotaDimensions === 'object'
            ? (viol.quotaDimensions as Record<string, unknown>)
            : null;
        if (dims && typeof dims.model === 'string' && !errorModel) {
          errorModel = dims.model.replace(/^models\//, '');
        }
      }
    }

    if (typeStr.includes('RetryInfo') && det.retryDelay !== undefined) {
      const parsedDelay = parseRetryDelayMs(det.retryDelay);
      if (parsedDelay !== null) {
        retryDelayMs = parsedDelay;
      }
    }
  }

  // Fallback extraction of model name from error message if not in quotaDimensions
  if (!errorModel) {
    const modelMatch = rawMsg.match(/models\/([a-z0-9._-]+)/i) || rawMsg.match(/\b(gemini-[a-z0-9._-]+)\b/i);
    if (modelMatch && modelMatch[1]) {
      errorModel = modelMatch[1];
    }
  }

  // Fallback extraction of retry delay from error message (e.g., "Please retry in 36.2s")
  if (retryDelayMs === null) {
    const retryInMatch = rawMsg.match(/retry in\s+(\d+(?:\.\d+)?)\s*(s|sec|seconds|ms|m|min)/i);
    if (retryInMatch) {
      const num = Number(retryInMatch[1]);
      const unit = retryInMatch[2].toLowerCase();
      if (Number.isFinite(num) && num > 0) {
        retryDelayMs = unit.startsWith('m') && unit !== 'ms' ? num * 60_000 : unit === 'ms' ? num : num * 1000;
      }
    }
  }

  // Auth / key error (401, 403, or 400 API_KEY_INVALID)
  const isInvalidKey =
    status === 401 ||
    status === 403 ||
    /API_KEY_INVALID|invalid api key|unauthorized|permission_denied/i.test(rawMsg);
  if (isInvalidKey) {
    return {
      kind: 'invalid_key',
      status,
      message: rawMsg,
      requestedModel,
      errorModel,
      stopPipeline: true,
    };
  }

  if (status === 404) {
    return {
      kind: 'not_found',
      status,
      message: rawMsg,
      requestedModel,
      errorModel,
      disableModel: true,
    };
  }

  if (status === 503) {
    return {
      kind: 'service_unavailable',
      status,
      message: rawMsg,
      requestedModel,
      errorModel,
      cooldownMs: 30_000,
    };
  }

  if (status === 429) {
    const isPerDay =
      (quotaId && /perday/i.test(quotaId)) ||
      /per\s*day|daily\s*(quota|limit)|requests\s*per\s*day|\bRPD\b/i.test(rawMsg);
    const isPerMinute =
      (quotaId && /perminute/i.test(quotaId)) ||
      /per\s*minute|\bRPM\b|\bTPM\b/i.test(rawMsg);

    if (isPerDay && !isPerMinute) {
      return {
        kind: 'rate_limit_day',
        status,
        message: rawMsg,
        requestedModel,
        errorModel,
        quotaId,
        exhaustedUntilMs: retryDelayMs ? nowMs + retryDelayMs : getNextMidnightPacificMs(nowMs),
      };
    }

    if (isPerMinute || (retryDelayMs !== null && retryDelayMs <= 180_000)) {
      return {
        kind: 'rate_limit_minute',
        status,
        message: rawMsg,
        requestedModel,
        errorModel,
        quotaId,
        cooldownMs: retryDelayMs ?? 60_000,
      };
    }

    if (retryDelayMs !== null && retryDelayMs > 180_000) {
      return {
        kind: 'rate_limit_day',
        status,
        message: rawMsg,
        requestedModel,
        errorModel,
        quotaId,
        exhaustedUntilMs: nowMs + retryDelayMs,
      };
    }

    return {
      kind: 'rate_limit_minute',
      status,
      message: rawMsg,
      requestedModel,
      errorModel,
      quotaId,
      cooldownMs: 60_000,
    };
  }

  if (status === 422) {
    return {
      kind: 'schema_error',
      status,
      message: rawMsg,
      requestedModel,
      errorModel,
    };
  }

  return {
    kind: 'transient',
    status,
    message: rawMsg,
    requestedModel,
    errorModel,
    cooldownMs: 15_000,
  };
}

export function createInitialQuotaRecord(
  provider: string,
  providerKind: ModelPoolProviderKind,
  model: string,
  nowMs = Date.now()
): QuotaRecord {
  return {
    key: quotaKey(provider, model),
    provider,
    providerKind,
    model,
    status: 'ready',
    requestsToday: 0,
    tokensToday: 0,
    dayKeyPT: getPacificDayKey(nowMs),
    updatedAt: nowMs,
  };
}

export function refreshQuotaMap(
  map: Record<string, QuotaRecord>,
  nowMs = Date.now()
): Record<string, QuotaRecord> {
  const currentDay = getPacificDayKey(nowMs);
  const next: Record<string, QuotaRecord> = {};

  for (const [key, rec] of Object.entries(map)) {
    let updated = { ...rec };
    if (updated.dayKeyPT !== currentDay) {
      updated.dayKeyPT = currentDay;
      updated.requestsToday = 0;
      updated.tokensToday = 0;
      if (updated.status === 'exhausted') {
        updated.status = 'ready';
        updated.untilMs = undefined;
      }
    }
    if ((updated.status === 'cooling' || updated.status === 'exhausted') && updated.untilMs && updated.untilMs <= nowMs) {
      updated.status = 'ready';
      updated.untilMs = undefined;
    }
    next[key] = updated;
  }

  return next;
}

export function applyQuotaErrorToMap(
  map: Record<string, QuotaRecord>,
  provider: string,
  providerKind: ModelPoolProviderKind,
  requestedModel: string,
  parsed: ParsedApiError,
  nowMs = Date.now()
): Record<string, QuotaRecord> {
  const next = refreshQuotaMap(map, nowMs);

  const applyToTarget = (targetModel: string) => {
    const k = quotaKey(provider, targetModel);
    const base = next[k] ?? createInitialQuotaRecord(provider, providerKind, targetModel, nowMs);
    const updated: QuotaRecord = {
      ...base,
      lastError: parsed.message,
      errorModel: parsed.errorModel,
      quotaId: parsed.quotaId,
      updatedAt: nowMs,
    };

    if (parsed.disableModel) {
      updated.status = 'disabled';
      updated.untilMs = undefined;
    } else if (parsed.kind === 'rate_limit_day' && parsed.exhaustedUntilMs) {
      updated.status = 'exhausted';
      updated.untilMs = parsed.exhaustedUntilMs;
    } else if (
      (parsed.kind === 'rate_limit_minute' ||
        parsed.kind === 'service_unavailable' ||
        parsed.kind === 'transient') &&
      parsed.cooldownMs
    ) {
      updated.status = 'cooling';
      updated.untilMs = nowMs + parsed.cooldownMs;
    }

    next[k] = updated;
  };

  applyToTarget(requestedModel);
  if (parsed.errorModel && parsed.errorModel !== requestedModel) {
    applyToTarget(parsed.errorModel);
  }

  return next;
}

export function recordUsageInQuotaMap(
  map: Record<string, QuotaRecord>,
  provider: string,
  providerKind: ModelPoolProviderKind,
  model: string,
  tokensUsed: number,
  nowMs = Date.now()
): Record<string, QuotaRecord> {
  const next = refreshQuotaMap(map, nowMs);
  const k = quotaKey(provider, model);
  const base = next[k] ?? createInitialQuotaRecord(provider, providerKind, model, nowMs);
  next[k] = {
    ...base,
    requestsToday: base.requestsToday + 1,
    tokensToday: base.tokensToday + Math.max(0, Math.round(tokensUsed)),
    updatedAt: nowMs,
  };
  return next;
}

export type ChainSelectionResult =
  | { kind: 'ready'; entry: PoolChainEntry; index: number }
  | { kind: 'all_cooling'; earliestUntilMs: number; entry: PoolChainEntry }
  | { kind: 'all_exhausted'; earliestResetMs?: number }
  | { kind: 'empty' };

export function pickNextReadyEntry(
  chain: PoolChainEntry[],
  quotaMap: Record<string, QuotaRecord>,
  nowMs = Date.now(),
  excludeModels?: Set<string>
): ChainSelectionResult {
  if (chain.length === 0) return { kind: 'empty' };
  const refreshed = refreshQuotaMap(quotaMap, nowMs);

  let earliestCoolingUntilMs: number | null = null;
  let earliestCoolingEntry: PoolChainEntry | null = null;
  let earliestExhaustedUntilMs: number | null = null;

  for (let i = 0; i < chain.length; i += 1) {
    const entry = chain[i];
    if (excludeModels?.has(quotaKey(entry.provider, entry.model))) {
      continue;
    }
    const rec = refreshed[quotaKey(entry.provider, entry.model)];
    const status = rec?.status ?? 'ready';

    if (status === 'ready') {
      return { kind: 'ready', entry, index: i };
    }
    if (status === 'cooling') {
      const until = rec?.untilMs ?? nowMs + 30_000;
      if (earliestCoolingUntilMs === null || until < earliestCoolingUntilMs) {
        earliestCoolingUntilMs = until;
        earliestCoolingEntry = entry;
      }
    } else if (status === 'exhausted') {
      const until = rec?.untilMs ?? getNextMidnightPacificMs(nowMs);
      if (earliestExhaustedUntilMs === null || until < earliestExhaustedUntilMs) {
        earliestExhaustedUntilMs = until;
      }
    }
  }

  if (earliestCoolingEntry && earliestCoolingUntilMs !== null) {
    return {
      kind: 'all_cooling',
      earliestUntilMs: earliestCoolingUntilMs,
      entry: earliestCoolingEntry,
    };
  }

  return {
    kind: 'all_exhausted',
    earliestResetMs: earliestExhaustedUntilMs ?? getNextMidnightPacificMs(nowMs),
  };
}

/**
 * Classifies a dynamically discovered Gemini model ID/displayName into tier & suitability
 * without hardcoding fixed model names.
 */
export function classifyDiscoveredModelTier(id: string, displayName: string): ModelTier {
  const combined = `${id} ${displayName}`.toLowerCase();
  if (/lite/.test(combined)) return 'lite';
  if (/flash|hydrogen/.test(combined)) return 'flash';
  if (/pro|neon|carbon|argon/.test(combined)) return 'pro';
  return 'other';
}

export function isGeneralMultimodalModel(model: DiscoveredGeminiModel): boolean {
  const lower = model.id.toLowerCase();
  if (!lower.startsWith('gemini-')) return false;
  // Exclude specialized image-only, tts-only, live-only, omni (Interactions API), audio, or robotics models from default EDL suggestions
  return !/(image|tts|live|transcribe|embedding|robotics|computer-use|aqa|omni|lyria|nano-banana|antigravity|deep-research|customtools)/i.test(
    lower
  );
}

/**
 * Suggests default chains from dynamically discovered models:
 * - Flash first, Flash-Lite as fallback for videoAnalysis & textAnalysis
 * - Flash-Lite first (cheapest), Flash second for chatRefine
 * - Never includes Pro by default
 */
export function buildDefaultPoolFromDiscovered(models: DiscoveredGeminiModel[]): ModelPoolConfig {
  const general = models.filter(isGeneralMultimodalModel);

  const scoreModelId = (id: string): number => {
    const lower = id.toLowerCase();
    const stableBonus = /preview|exp/i.test(lower) ? 0 : 1000;
    // Prefer canonical `gemini-*-latest` or numbered `gemini-<major>.<minor>-*`
    if (/^gemini-(flash|flash-lite)-latest$/.test(lower)) {
      return stableBonus + 950;
    }
    const ver = lower.match(/^gemini-(\d+)(?:\.(\d+))?-/);
    if (ver) {
      const major = Number(ver[1]);
      const minor = ver[2] ? Number(ver[2]) : 0;
      return stableBonus + major * 100 + minor;
    }
    return stableBonus;
  };

  const pickBest = (tier: ModelTier): DiscoveredGeminiModel | undefined => {
    const candidates = general.filter((m) => m.tier === tier);
    if (candidates.length === 0) return undefined;
    return [...candidates].sort((a, b) => {
      const diff = scoreModelId(b.id) - scoreModelId(a.id);
      if (diff !== 0) return diff;
      return b.id.localeCompare(a.id);
    })[0];
  };

  const flash = pickBest('flash') ?? general.find((m) => m.tier !== 'pro');
  const lite = pickBest('lite');

  const toEntry = (m: DiscoveredGeminiModel, chain: TaskChainName): PoolChainEntry => ({
    id: `${chain}-gemini-${m.id}`,
    provider: 'gemini',
    providerKind: 'gemini',
    model: m.id,
    label: m.displayName || m.id,
    tier: m.tier,
    knownTpm: m.estimatedTpm,
    knownRpd: m.estimatedRpd,
  });

  const videoAnalysis: PoolChainEntry[] = [];
  const textAnalysis: PoolChainEntry[] = [];
  const chatRefine: PoolChainEntry[] = [];

  if (flash) {
    videoAnalysis.push(toEntry(flash, 'videoAnalysis'));
    textAnalysis.push(toEntry(flash, 'textAnalysis'));
  }
  if (lite && lite.id !== flash?.id) {
    videoAnalysis.push(toEntry(lite, 'videoAnalysis'));
    textAnalysis.push(toEntry(lite, 'textAnalysis'));
    chatRefine.push(toEntry(lite, 'chatRefine'));
  }
  if (flash) {
    chatRefine.push(toEntry(flash, 'chatRefine'));
  }

  return {
    chains: {
      videoAnalysis,
      textAnalysis,
      chatRefine,
    },
    customProviders: [],
    updatedAt: Date.now(),
  };
}

export interface QualityDivergenceReport {
  hasDivergence: boolean;
  modelsUsed: string[];
  fallbackChunkIndexes: number[];
  message: string | null;
}

export function detectQualityDivergence(chunks: CompletedChunkRecord[]): QualityDivergenceReport {
  const modelsSet = new Set<string>();
  const tiersSet = new Set<ModelTier>();
  const fallbackChunkIndexes: number[] = [];

  for (const ch of chunks) {
    modelsSet.add(`${ch.provenance.provider}:${ch.provenance.model}`);
    tiersSet.add(ch.provenance.tier);
    if (ch.provenance.isFallback) {
      fallbackChunkIndexes.push(ch.provenance.chunkIndex);
    }
  }

  const modelsUsed = Array.from(modelsSet);
  const hasTierMix =
    tiersSet.size > 1 &&
    (tiersSet.has('lite') || tiersSet.has('custom')) &&
    (tiersSet.has('flash') || tiersSet.has('pro'));
  const hasMultipleProviders = new Set(chunks.map((c) => c.provenance.provider)).size > 1;
  const hasDivergence = hasTierMix || hasMultipleProviders;

  return {
    hasDivergence,
    modelsUsed,
    fallbackChunkIndexes,
    message: hasDivergence
      ? `Chunks in this project were generated by models of differing quality tiers (${modelsUsed.join(', ')}). Pacing, Arabic phrasing, or VFX choices may vary—re-run fallback chunks with your primary model once it is ready.`
      : null,
  };
}
