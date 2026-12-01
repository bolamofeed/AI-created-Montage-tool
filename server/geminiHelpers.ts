import dns from 'node:dns/promises';
import net from 'node:net';
import { GoogleGenAI, Type } from '@google/genai';
import type { DiscoveredGeminiModel } from '../src/types/modelPool.ts';
import { classifyDiscoveredModelTier, parseApiErrorDetails } from '../src/utils/quotaTracker.ts';

export function getGeminiClient(): GoogleGenAI | null {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey || apiKey === 'MY_GEMINI_API_KEY') {
    return null;
  }
  return new GoogleGenAI({
    apiKey,
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  });
}

export const GEMINI_FILE_NAME_REGEX = /^files\/[a-z0-9-]+$/;
export const SAFE_ENV_VAR_REGEX = /^[A-Z][A-Z0-9_]{2,63}$/;
export const SAFE_MODEL_ID_REGEX = /^[a-zA-Z0-9._:/-]{1,128}$/;
export const VIDEO_MIME_REGEX = /^video\/[a-z0-9.+-]+$/i;
export const MEDIA_MIME_REGEX = /^(video|audio)\/[a-z0-9.+-]+$/i;
export const MAX_PROMPT_CHARS = 300_000;
export const MAX_UPLOAD_CHUNK_BYTES = 8 * 1024 * 1024; // 8 MiB
export const MAX_VIDEO_SIZE_BYTES = 2.5 * 1024 * 1024 * 1024; // 2.5 GiB

export function isSafeGeminiFileUri(rawUri: unknown): rawUri is string {
  if (typeof rawUri !== 'string' || rawUri.length > 512) return false;
  try {
    const parsed = new URL(rawUri.trim());
    return (
      parsed.protocol === 'https:' &&
      parsed.hostname === 'generativelanguage.googleapis.com' &&
      parsed.pathname.startsWith('/v1')
    );
  } catch {
    return false;
  }
}

const BLOCKED_ENV_VARS = new Set([
  'GEMINI_API_KEY',
  'GOOGLE_API_KEY',
  'APP_URL',
  'PORT',
  'NODE_ENV',
  'PATH',
  'HOME',
  'PWD',
  'USER',
  'SHELL',
  'GOOGLE_CLOUD_PROJECT',
  'GOOGLE_APPLICATION_CREDENTIALS',
  'K_SERVICE',
  'K_REVISION',
  'K_CONFIGURATION',
]);

export function validateProviderEnvVarName(envVarName: string): { ok: boolean; error?: string } {
  const trimmed = (envVarName || '').trim();
  if (!SAFE_ENV_VAR_REGEX.test(trimmed)) {
    return {
      ok: false,
      error: 'Env var name must match ^[A-Z][A-Z0-9_]{2,63}$ (e.g. GROQ_API_KEY, OPENROUTER_API_KEY).',
    };
  }
  if (
    BLOCKED_ENV_VARS.has(trimmed) ||
    trimmed.startsWith('npm_') ||
    trimmed.startsWith('GOOGLE_') ||
    trimmed.startsWith('GCP_') ||
    trimmed.startsWith('CLOUD_RUN_') ||
    trimmed.startsWith('AWS_') ||
    trimmed.startsWith('AZURE_')
  ) {
    return {
      ok: false,
      error: `Env var "${trimmed}" is reserved and cannot be used for an external provider.`,
    };
  }
  return { ok: true };
}

function isPrivateOrReservedIp(ip: string): boolean {
  const version = net.isIP(ip);
  if (version === 4) {
    const parts = ip.split('.').map(Number);
    if (parts.length !== 4 || parts.some((n) => Number.isNaN(n))) return true;
    const [a, b] = parts;
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    if (a >= 224) return true;
    return false;
  }
  if (version === 6) {
    const norm = ip.toLowerCase();
    if (norm === '::1' || norm === '::' || norm.startsWith('fe80:') || norm.startsWith('fc') || norm.startsWith('fd')) {
      return true;
    }
    if (norm.startsWith('::ffff:')) {
      return isPrivateOrReservedIp(norm.slice(7));
    }
    return false;
  }
  return true;
}

export async function validateSafeExternalBaseUrl(
  rawUrl: string
): Promise<{ ok: true; normalizedBaseUrl: string } | { ok: false; error: string }> {
  let parsed: URL;
  try {
    parsed = new URL((rawUrl || '').trim());
  } catch {
    return { ok: false, error: 'Invalid base URL format.' };
  }

  if (parsed.protocol !== 'https:') {
    return { ok: false, error: 'External provider base URL must use https://.' };
  }

  if (parsed.username || parsed.password) {
    return { ok: false, error: 'Base URL must not embed credentials.' };
  }

  const host = parsed.hostname.toLowerCase();
  if (
    !host ||
    host === 'localhost' ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    host === 'metadata.google.internal'
  ) {
    return { ok: false, error: 'Base URL hostname is not permitted.' };
  }

  if (net.isIP(host) !== 0 && isPrivateOrReservedIp(host)) {
    return { ok: false, error: 'Private or link-local IP addresses are not permitted.' };
  }

  try {
    const resolved = await dns.lookup(host, { all: true });
    if (resolved.some((r) => isPrivateOrReservedIp(r.address))) {
      return { ok: false, error: 'Base URL resolves to a private or reserved network address.' };
    }
  } catch {
    // Allow hostname even if transient DNS issue; actual fetch surfaces network errors
  }

  const cleanedPath = parsed.pathname.replace(/\/+$/, '');
  return { ok: true, normalizedBaseUrl: `${parsed.origin}${cleanedPath}` };
}

export function mapDiscoveredModels(
  rawModels: Array<{
    name?: string;
    displayName?: string;
    description?: string;
    supportedActions?: string[];
    inputTokenLimit?: number;
    outputTokenLimit?: number;
  }>
): DiscoveredGeminiModel[] {
  const discovered: DiscoveredGeminiModel[] = [];

  for (const m of rawModels) {
    const actions = Array.isArray(m.supportedActions) ? m.supportedActions : [];
    if (!actions.includes('generateContent')) continue;

    const resourceName = m.name || '';
    const id = resourceName.replace(/^models\//, '');
    if (!id) continue;

    const displayName = m.displayName || id;
    const tier = classifyDiscoveredModelTier(id, displayName);
    const lower = id.toLowerCase();
    const supportsVideo = !/(embedding|tts|imagen|lyria|aqa)/i.test(lower);

    const estimatedTpm =
      tier === 'lite' ? 250_000 : tier === 'pro' ? 125_000 : 250_000;
    const estimatedRpd =
      tier === 'lite' ? 1000 : tier === 'pro' ? 50 : 250;

    discovered.push({
      id,
      resourceName,
      displayName,
      description: m.description || '',
      supportedActions: actions,
      inputTokenLimit: m.inputTokenLimit ?? 1_048_576,
      outputTokenLimit: m.outputTokenLimit ?? 8192,
      tier,
      supportsVideo,
      estimatedTpm,
      estimatedRpd,
    });
  }

  return discovered.sort((a, b) => a.id.localeCompare(b.id));
}

/**
 * Stage 2 Gemini structured output schema for EDL chunk analysis:
 * - Omits client-managed `id` and `enabled`
 * - Excludes `speed_ramp` and `freeze_frame` from VFX enum
 * - Omits `subtitles` because Stage 2 groups Gemini word timestamps locally with Stage 1's subtitle grouper
 */
export const CHUNK_EDL_RESPONSE_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    transcript: {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        properties: {
          start: { type: Type.NUMBER },
          end: { type: Type.NUMBER },
          text: { type: Type.STRING },
          speaker: { type: Type.STRING },
          words: {
            type: Type.ARRAY,
            items: {
              type: Type.OBJECT,
              properties: {
                word: { type: Type.STRING },
                start: { type: Type.NUMBER },
                end: { type: Type.NUMBER },
              },
              required: ['word', 'start', 'end'],
            },
          },
        },
        required: ['start', 'end', 'text', 'words'],
      },
    },
    scenes: {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        properties: {
          start: { type: Type.NUMBER },
          end: { type: Type.NUMBER },
          description: { type: Type.STRING },
          topic: { type: Type.STRING },
          energy: { type: Type.INTEGER },
        },
        required: ['start', 'end', 'description', 'energy'],
      },
    },
    cuts: {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        properties: {
          start: { type: Type.NUMBER },
          end: { type: Type.NUMBER },
          reason: {
            type: Type.STRING,
            enum: ['silence', 'filler', 'false_start', 'repeated_take', 'mistake', 'dead_air', 'off_topic'],
          },
          note: { type: Type.STRING },
        },
        required: ['start', 'end', 'reason'],
      },
    },
    highlights: {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        properties: {
          time: { type: Type.NUMBER },
          type: {
            type: Type.STRING,
            enum: ['joke', 'reveal', 'key_point', 'punchline', 'emotional_peak', 'call_to_action'],
          },
          importance: { type: Type.INTEGER },
          description: { type: Type.STRING },
        },
        required: ['time', 'type', 'importance'],
      },
    },
    vfx: {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        properties: {
          start: { type: Type.NUMBER },
          duration: { type: Type.NUMBER },
          effect: {
            type: Type.STRING,
            enum: [
              'zoom_in',
              'punch_in',
              'zoom_out',
              'shake',
              'glitch',
              'flash',
              'blur_transition',
              'color_grade',
              'vignette',
              'rgb_split',
            ],
          },
          intensity: { type: Type.NUMBER },
          reason: { type: Type.STRING },
        },
        required: ['start', 'duration', 'effect', 'intensity', 'reason'],
      },
    },
    sfx: {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        properties: {
          time: { type: Type.NUMBER },
          sound: {
            type: Type.STRING,
            enum: [
              'whoosh',
              'pop',
              'ding',
              'riser',
              'impact',
              'swoosh_transition',
              'click',
              'typing',
              'camera_shutter',
              'laugh',
              'applause',
              'record_scratch',
              'bass_drop',
            ],
          },
          volume: { type: Type.NUMBER },
          pairedWith: { type: Type.STRING },
        },
        required: ['time', 'sound', 'volume'],
      },
    },
    motionGraphics: {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        properties: {
          start: { type: Type.NUMBER },
          duration: { type: Type.NUMBER },
          kind: {
            type: Type.STRING,
            enum: [
              'title',
              'lower_third',
              'callout',
              'emoji_pop',
              'progress_bar',
              'keyword_highlight',
              'arrow',
              'counter',
              'chapter_card',
            ],
          },
          text: { type: Type.STRING },
          subtext: { type: Type.STRING },
          emoji: { type: Type.STRING },
          position: {
            type: Type.STRING,
            enum: [
              'top_left',
              'top_center',
              'top_right',
              'center',
              'bottom_left',
              'bottom_right',
              'upper_third',
              'lower_third_zone',
            ],
          },
          animation: {
            type: Type.STRING,
            enum: ['fade_up', 'slide_left', 'slide_right', 'spring_pop', 'typewriter', 'scale_bounce', 'wipe_reveal'],
          },
          colorHint: { type: Type.STRING },
        },
        required: ['start', 'duration', 'kind', 'text', 'position', 'animation'],
      },
    },
    chunkSummary: { type: Type.STRING },
  },
  required: ['transcript', 'scenes', 'cuts', 'highlights', 'vfx', 'sfx', 'motionGraphics', 'chunkSummary'],
};

export function normalizeHttpErrorStatus(rawStatus: unknown, fallback = 502): number {
  if (typeof rawStatus === 'number' && Number.isInteger(rawStatus) && rawStatus >= 400 && rawStatus <= 599) {
    return rawStatus;
  }
  return fallback;
}

export function mapNetworkErrorStatus(err: unknown): number {
  if (!err || typeof err !== 'object') return 502;
  const obj = err as { name?: unknown; code?: unknown; cause?: { code?: unknown } };
  const name = typeof obj.name === 'string' ? obj.name : '';
  const code =
    typeof obj.code === 'string'
      ? obj.code
      : typeof obj.cause?.code === 'string'
        ? obj.cause.code
        : '';

  if (
    name === 'TimeoutError' ||
    name === 'AbortError' ||
    code === 'ETIMEDOUT' ||
    code === 'UND_ERR_HEADERS_TIMEOUT' ||
    code === 'UND_ERR_BODY_TIMEOUT'
  ) {
    return 504;
  }
  return 502;
}

export function extractSdkErrorPayload(err: unknown): {
  status: number;
  body: unknown;
  message: string;
} {
  if (!err || typeof err !== 'object') {
    return { status: 502, body: { error: { message: String(err) } }, message: String(err) };
  }
  const obj = err as Record<string, unknown>;
  const rawStatus =
    typeof obj.status === 'number'
      ? obj.status
      : typeof obj.statusCode === 'number'
        ? obj.statusCode
        : undefined;
  const status = rawStatus !== undefined ? normalizeHttpErrorStatus(rawStatus, 502) : mapNetworkErrorStatus(err);
  const message = typeof obj.message === 'string' ? obj.message : 'Upstream API error';
  let parsedBody: unknown = obj.error ?? obj.details ?? null;
  if (!parsedBody && typeof message === 'string') {
    const brace = message.indexOf('{');
    if (brace !== -1) {
      try {
        parsedBody = JSON.parse(message.slice(brace));
      } catch {
        parsedBody = { error: { message } };
      }
    }
  }
  return {
    status,
    body: parsedBody ?? { error: { message } },
    message,
  };
}

const RETRYABLE_HTTP_STATUSES = new Set([429, 500, 502, 503, 504]);

const FRIENDLY_STATUS_FALLBACKS: Record<number, string> = {
  400: 'Invalid request parameters.',
  401: 'Authentication required or API key invalid.',
  403: 'Access denied by upstream service.',
  404: 'Requested resource was not found.',
  409: 'Request state conflict.',
  413: 'Request payload exceeds maximum allowed size.',
  415: 'Unsupported media type.',
  422: 'Model output could not be validated against the schema.',
  429: 'Rate limit or quota reached. Please wait before retrying.',
  502: 'Upstream service returned an invalid or unreachable response.',
  503: 'Upstream service is temporarily overloaded. Please try again shortly.',
  504: 'Upstream service request timed out.',
};

function sanitizeUserErrorMessage(raw: string | undefined, status: number): string {
  const trimmed = (raw || '').trim();
  if (!trimmed) {
    return FRIENDLY_STATUS_FALLBACKS[status] || `Request failed with status ${status}.`;
  }
  if (/^\s*</.test(trimmed) && /<html|<!doctype/i.test(trimmed)) {
    return FRIENDLY_STATUS_FALLBACKS[status] || `Upstream service returned an error (${status}).`;
  }
  if (trimmed.length > 800) {
    return `${trimmed.slice(0, 800)}...`;
  }
  return trimmed;
}

/**
 * Formats upstream errors consistently across all Express endpoints,
 * preserving status, quotaId, retryDelay (for retryable codes only), errorModel, and raw details.
 */
export function buildStructuredErrorPayload(
  status: number,
  rawBody: unknown,
  requestedModel = '',
  retryAfterHeader?: string | null
) {
  const safeStatus = normalizeHttpErrorStatus(status, 502);
  const parsed = parseApiErrorDetails(safeStatus, rawBody, requestedModel, retryAfterHeader, Date.now());
  const isRetryable = RETRYABLE_HTTP_STATUSES.has(safeStatus);
  const retryDelay = !isRetryable
    ? undefined
    : parsed.cooldownMs
      ? `${Math.round(parsed.cooldownMs / 1000)}s`
      : parsed.exhaustedUntilMs
        ? `${Math.max(1, Math.round((parsed.exhaustedUntilMs - Date.now()) / 1000))}s`
        : undefined;

  const rawRoot = rawBody && typeof rawBody === 'object' ? (rawBody as Record<string, unknown>) : null;
  const rawErr =
    rawRoot?.error && typeof rawRoot.error === 'object'
      ? (rawRoot.error as Record<string, unknown>)
      : rawRoot;

  const cleanMessage = sanitizeUserErrorMessage(parsed.message, safeStatus);

  return {
    error: {
      status: safeStatus,
      message: cleanMessage,
      quotaId: parsed.quotaId,
      retryDelay,
      errorModel: parsed.errorModel,
      details: Array.isArray(rawErr?.details) ? rawErr.details : undefined,
    },
  };
}
