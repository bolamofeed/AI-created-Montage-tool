import 'dotenv/config';
import crypto from 'node:crypto';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { MediaResolution } from '@google/genai';
import {
  EdlSchemaError,
  repairAndParseJson,
  validateAndNormalizeChunkEdl,
  validatePatchOperationsResponse,
} from './src/utils/edlValidation.ts';
import {
  CHUNK_EDL_RESPONSE_SCHEMA,
  GEMINI_FILE_NAME_REGEX,
  MAX_PROMPT_CHARS,
  MAX_UPLOAD_CHUNK_BYTES,
  MAX_VIDEO_SIZE_BYTES,
  MEDIA_MIME_REGEX,
  SAFE_MODEL_ID_REGEX,
  VIDEO_MIME_REGEX,
  buildStructuredErrorPayload,
  extractSdkErrorPayload,
  getGeminiClient,
  isSafeGeminiFileUri,
  mapDiscoveredModels,
  mapNetworkErrorStatus,
  normalizeHttpErrorStatus,
  validateProviderEnvVarName,
  validateSafeExternalBaseUrl,
} from './server/geminiHelpers.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT || 3000);
const isProduction = process.env.NODE_ENV === 'production';

interface UploadSession {
  uploadUrl: string;
  fileName: string;
  mimeType: string;
  totalSizeBytes: number;
  receivedBytes: number;
  createdAt: number;
}

const MAX_UPLOAD_SESSIONS = 200;
const CONTROL_CHAR_REGEX = /[\x00-\x1F\x7F]/;
const uploadSessions = new Map<string, UploadSession>();

function pruneStaleUploadSessions() {
  const cutoff = Date.now() - 2 * 3600_000;
  for (const [id, sess] of uploadSessions.entries()) {
    if (sess.createdAt < cutoff) {
      uploadSessions.delete(id);
    }
  }
}

function sendStructuredApiError(
  res: express.Response,
  status: number,
  rawBody: unknown,
  requestedModel = '',
  retryAfterHeader?: string | null
) {
  const safeStatus = normalizeHttpErrorStatus(status, 502);
  res
    .status(safeStatus)
    .json(buildStructuredErrorPayload(safeStatus, rawBody, requestedModel, retryAfterHeader));
}

async function createServer() {
  const app = express();

  // Raw body route for 8 MiB video chunks streamed into opaque server-side Gemini upload sessions
  app.post(
    '/api/upload/chunk',
    express.raw({ type: 'application/octet-stream', limit: '9mb' }),
    async (req, res) => {
      const apiKey = process.env.GEMINI_API_KEY;
      if (!apiKey || apiKey === 'MY_GEMINI_API_KEY') {
        sendStructuredApiError(res, 401, {
          error: { message: 'GEMINI_API_KEY is not configured on the server.' },
        });
        return;
      }

      const sessionId = String(req.header('x-upload-session-id') || '').trim();
      const rawOffset = req.header('x-upload-offset');
      const uploadCommand = String(req.header('x-upload-command') || '').trim();

      if (!sessionId || !/^[a-f0-9]{24,64}$/.test(sessionId)) {
        sendStructuredApiError(res, 400, {
          error: { message: 'Missing or invalid x-upload-session-id.' },
        });
        return;
      }

      const session = uploadSessions.get(sessionId);
      if (!session) {
        res.status(404).json(
          buildStructuredErrorPayload(404, { error: { message: 'Upload session expired or not found.' } })
        );
        return;
      }

      const offset = Number(rawOffset);
      if (!Number.isInteger(offset) || offset < 0) {
        res.status(400).json(
          buildStructuredErrorPayload(400, { error: { message: 'x-upload-offset must be a non-negative integer.' } })
        );
        return;
      }

      if (offset !== session.receivedBytes) {
        res.status(409).json(
          buildStructuredErrorPayload(409, {
            error: {
              message: `Upload offset mismatch: expected ${session.receivedBytes}, received ${offset}.`,
            },
          })
        );
        return;
      }

      if (uploadCommand !== 'upload' && uploadCommand !== 'upload, finalize') {
        res.status(400).json(
          buildStructuredErrorPayload(400, { error: { message: 'Invalid x-upload-command header.' } })
        );
        return;
      }

      if (!Buffer.isBuffer(req.body)) {
        sendStructuredApiError(res, 415, {
          error: { message: 'Chunk request Content-Type must be application/octet-stream.' },
        });
        return;
      }

      const chunkBuffer = req.body;
      if (chunkBuffer.length === 0) {
        sendStructuredApiError(res, 400, {
          error: { message: 'Chunk body must not be empty.' },
        });
        return;
      }

      if (chunkBuffer.length > MAX_UPLOAD_CHUNK_BYTES) {
        sendStructuredApiError(res, 413, {
          error: {
            message: `Chunk size (${chunkBuffer.length} bytes) exceeds maximum ${MAX_UPLOAD_CHUNK_BYTES} bytes (8 MiB).`,
          },
        });
        return;
      }

      if (offset + chunkBuffer.length > session.totalSizeBytes) {
        sendStructuredApiError(res, 400, {
          error: { message: 'Chunk exceeds declared upload totalSizeBytes.' },
        });
        return;
      }

      try {
        const upstream = await fetch(session.uploadUrl, {
          method: 'POST',
          headers: {
            'x-goog-api-key': apiKey,
            'Content-Length': String(chunkBuffer.length),
            'X-Goog-Upload-Offset': String(offset),
            'X-Goog-Upload-Command': uploadCommand,
          },
          body: new Uint8Array(chunkBuffer),
          redirect: 'error',
          signal: AbortSignal.timeout(90_000),
        });

        const text = await upstream.text();
        let data: unknown = null;
        try {
          data = text ? JSON.parse(text) : null;
        } catch {
          data = { error: { message: text } };
        }

        if (!upstream.ok) {
          sendStructuredApiError(
            res,
            upstream.status,
            data,
            '',
            upstream.headers.get('retry-after')
          );
          return;
        }

        session.receivedBytes = offset + chunkBuffer.length;
        if (uploadCommand === 'upload, finalize') {
          uploadSessions.delete(sessionId);
        }

        res.json({
          status:
            upstream.headers.get('x-goog-upload-status') ||
            (uploadCommand.includes('finalize') ? 'final' : 'active'),
          receivedBytes: session.receivedBytes,
          file: (data as { file?: unknown } | null)?.file ?? data,
        });
      } catch (err) {
        const errStatus = mapNetworkErrorStatus(err);
        sendStructuredApiError(res, errStatus, {
          error: {
            message:
              errStatus === 504
                ? 'Timed out while streaming upload chunk to Gemini.'
                : 'Failed to stream upload chunk to Gemini.',
          },
        });
      }
    }
  );

  app.use(express.json({ limit: '4mb' }));

  // 1. Dynamic Model Discovery (no hardcoded model names)
  const handleListModels = async (_req: express.Request, res: express.Response) => {
    const ai = getGeminiClient();
    if (!ai) {
      res.status(401).json({
        hasGeminiKey: false,
        models: [],
        ...buildStructuredErrorPayload(401, {
          error: { message: 'GEMINI_API_KEY is not configured in server environment.' },
        }),
      });
      return;
    }

    try {
      const pager = await ai.models.list();
      const rawModels: Array<{
        name?: string;
        displayName?: string;
        description?: string;
        supportedActions?: string[];
        inputTokenLimit?: number;
        outputTokenLimit?: number;
      }> = [];
      for await (const model of pager) {
        rawModels.push(model);
      }
      const models = mapDiscoveredModels(rawModels);
      res.json({ hasGeminiKey: true, models });
    } catch (err) {
      const extracted = extractSdkErrorPayload(err);
      sendStructuredApiError(res, extracted.status, extracted.body);
    }
  };

  app.get('/api/models', handleListModels);
  app.get('/api/gemini/models', handleListModels);

  // 2. Check configured env var booleans (never exposes key values)
  app.get('/api/providers/env-status', (req, res) => {
    const rawVars = String(req.query.vars || '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);

    if (rawVars.length > 25) {
      sendStructuredApiError(res, 400, {
        error: { message: 'Maximum 25 environment variables can be checked per request.' },
      });
      return;
    }

    const configured: Record<string, boolean> = {};
    const errors: Record<string, string> = {};

    for (const v of rawVars) {
      const check = validateProviderEnvVarName(v);
      if (!check.ok) {
        configured[v] = false;
        errors[v] = check.error || 'Invalid env var name';
      } else {
        const val = process.env[v];
        configured[v] = Boolean(val && val.trim().length > 0);
      }
    }

    res.json({ configured, errors });
  });

  // 3. Test external OpenAI-compatible provider (tiny request + Arabic sample prompt)
  app.post('/api/providers/test', async (req, res) => {
    const { name, baseUrl, modelName, envVarName } = (req.body || {}) as {
      name?: string;
      baseUrl?: string;
      modelName?: string;
      envVarName?: string;
    };

    if (
      typeof baseUrl !== 'string' ||
      typeof modelName !== 'string' ||
      typeof envVarName !== 'string' ||
      !baseUrl.trim() ||
      !modelName.trim() ||
      !envVarName.trim()
    ) {
      sendStructuredApiError(res, 400, {
        error: { message: 'baseUrl, modelName, and envVarName are required.' },
      });
      return;
    }

    const trimmedModelName = modelName.trim();
    if (!SAFE_MODEL_ID_REGEX.test(trimmedModelName)) {
      sendStructuredApiError(res, 400, {
        error: { message: 'modelName contains invalid characters or exceeds length limits.' },
      });
      return;
    }

    const safeDisplayName =
      typeof name === 'string' && !CONTROL_CHAR_REGEX.test(name) && name.trim().length <= 100
        ? name.trim()
        : trimmedModelName;

    const envCheck = validateProviderEnvVarName(envVarName);
    if (!envCheck.ok) {
      sendStructuredApiError(res, 400, { error: { message: envCheck.error } });
      return;
    }

    const urlCheck = await validateSafeExternalBaseUrl(baseUrl);
    if (!urlCheck.ok) {
      sendStructuredApiError(res, 400, { error: { message: urlCheck.error } });
      return;
    }

    const apiKey = process.env[envVarName.trim()];
    if (!apiKey || !apiKey.trim()) {
      sendStructuredApiError(res, 401, {
        error: {
          message: `Environment variable "${envVarName.trim()}" is not set on the Express server.`,
        },
      });
      return;
    }

    const endpoint = `${urlCheck.normalizedBaseUrl}/chat/completions`;
    const started = Date.now();

    const callProvider = async (userPrompt: string) => {
      const resp = await fetch(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${apiKey.trim()}`,
        },
        body: JSON.stringify({
          model: trimmedModelName,
          max_tokens: 80,
          temperature: 0.2,
          messages: [
            { role: 'system', content: 'Reply concisely in plain text.' },
            { role: 'user', content: userPrompt },
          ],
        }),
        redirect: 'error',
        signal: AbortSignal.timeout(20_000),
      });
      const text = await resp.text();
      let parsed: unknown = null;
      try {
        parsed = text ? JSON.parse(text) : null;
      } catch {
        parsed = { error: { message: text } };
      }
      return { ok: resp.ok, status: resp.status, parsed, retryAfter: resp.headers.get('retry-after') };
    };

    try {
      const tiny = await callProvider('Reply with exactly: OK');
      if (!tiny.ok) {
        sendStructuredApiError(res, tiny.status, tiny.parsed, trimmedModelName, tiny.retryAfter);
        return;
      }

      const arabic = await callProvider('أهلاً! اكتب جملة قصيرة جداً بالعربية ترحب بالمشاهدين.');
      if (!arabic.ok) {
        sendStructuredApiError(res, arabic.status, arabic.parsed, trimmedModelName, arabic.retryAfter);
        return;
      }

      const getContent = (p: unknown): string => {
        const choices = (p as { choices?: Array<{ message?: { content?: string } }> })?.choices;
        return choices?.[0]?.message?.content?.trim() || '';
      };

      res.json({
        ok: true,
        providerName: safeDisplayName,
        latencyMs: Date.now() - started,
        tinyReply: getContent(tiny.parsed),
        arabicReply: getContent(arabic.parsed),
      });
    } catch (err) {
      const errStatus = mapNetworkErrorStatus(err);
      sendStructuredApiError(res, errStatus, {
        error: {
          message:
            errStatus === 504
              ? 'Timed out waiting for custom provider response.'
              : 'Failed to connect to custom provider.',
        },
      });
    }
  });

  // 4. Gemini Files API resumable upload init (returns opaque uploadSessionId)
  app.post('/api/upload/init', async (req, res) => {
    const { fileName, mimeType, sizeBytes } = (req.body || {}) as {
      fileName?: unknown;
      mimeType?: unknown;
      sizeBytes?: unknown;
    };

    const trimmedName = typeof fileName === 'string' ? fileName.trim() : '';
    const trimmedMime = typeof mimeType === 'string' ? mimeType.trim() : '';

    if (
      !trimmedName ||
      trimmedName.length > 255 ||
      CONTROL_CHAR_REGEX.test(trimmedName) ||
      !VIDEO_MIME_REGEX.test(trimmedMime) ||
      typeof sizeBytes !== 'number' ||
      !Number.isFinite(sizeBytes) ||
      sizeBytes <= 0
    ) {
      sendStructuredApiError(res, 400, {
        error: {
          message: 'Valid fileName (1-255 chars), video/* mimeType, and positive finite sizeBytes are required.',
        },
      });
      return;
    }

    if (sizeBytes > MAX_VIDEO_SIZE_BYTES) {
      sendStructuredApiError(res, 413, {
        error: {
          message: 'Video file size exceeds the 2.5 GiB upload limit.',
        },
      });
      return;
    }

    const apiKey = process.env.GEMINI_API_KEY;
    if (!apiKey || apiKey === 'MY_GEMINI_API_KEY') {
      sendStructuredApiError(res, 401, {
        error: { message: 'GEMINI_API_KEY is not configured on the server.' },
      });
      return;
    }

    try {
      pruneStaleUploadSessions();
      if (uploadSessions.size >= MAX_UPLOAD_SESSIONS) {
        sendStructuredApiError(res, 429, {
          error: {
            message: 'Too many active upload sessions on the server. Please wait and retry.',
          },
        });
        return;
      }

      const initResp = await fetch('https://generativelanguage.googleapis.com/upload/v1beta/files', {
        method: 'POST',
        headers: {
          'x-goog-api-key': apiKey,
          'X-Goog-Upload-Protocol': 'resumable',
          'X-Goog-Upload-Command': 'start',
          'X-Goog-Upload-Header-Content-Length': String(Math.floor(sizeBytes)),
          'X-Goog-Upload-Header-Content-Type': trimmedMime,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ file: { display_name: trimmedName } }),
        redirect: 'error',
        signal: AbortSignal.timeout(20_000),
      });

      if (!initResp.ok) {
        const bodyText = await initResp.text();
        sendStructuredApiError(res, initResp.status, bodyText, '', initResp.headers.get('retry-after'));
        return;
      }

      const uploadUrl = initResp.headers.get('x-goog-upload-url');
      if (!uploadUrl || !uploadUrl.startsWith('https://generativelanguage.googleapis.com/upload/')) {
        sendStructuredApiError(res, 502, {
          error: { message: 'Gemini upload init did not return a valid upload URL.' },
        });
        return;
      }

      const uploadSessionId = crypto.randomBytes(24).toString('hex');
      uploadSessions.set(uploadSessionId, {
        uploadUrl,
        fileName: trimmedName,
        mimeType: trimmedMime,
        totalSizeBytes: Math.floor(sizeBytes),
        receivedBytes: 0,
        createdAt: Date.now(),
      });

      res.json({ uploadSessionId });
    } catch (err) {
      const errStatus = mapNetworkErrorStatus(err);
      sendStructuredApiError(res, errStatus, {
        error: {
          message:
            errStatus === 504
              ? 'Timed out while initializing Gemini resumable upload.'
              : 'Failed to initialize Gemini resumable upload.',
        },
      });
    }
  });

  // 5. Stateless Gemini Files API status polling
  app.get('/api/files/status', async (req, res) => {
    const rawName = req.query.name;
    const name = typeof rawName === 'string' ? rawName.trim() : '';
    if (!GEMINI_FILE_NAME_REGEX.test(name)) {
      sendStructuredApiError(res, 400, {
        error: { message: 'Invalid file resource name (must match /^files\\/[a-z0-9-]+$/).' },
      });
      return;
    }
    const ai = getGeminiClient();
    if (!ai) {
      sendStructuredApiError(res, 401, { error: { message: 'GEMINI_API_KEY is not configured.' } });
      return;
    }
    try {
      const file = await ai.files.get({ name });
      res.json({
        name: file.name,
        uri: file.uri,
        mimeType: file.mimeType,
        state: file.state,
      });
    } catch (err) {
      const extracted = extractSdkErrorPayload(err);
      sendStructuredApiError(res, extracted.status, extracted.body);
    }
  });

  // 6. Strictly stateless Gemini Files API deletion (never reads uploadSessions)
  const handleDeleteGeminiFile = async (rawName: unknown, res: express.Response) => {
    const name = typeof rawName === 'string' ? rawName.trim() : '';
    if (!GEMINI_FILE_NAME_REGEX.test(name)) {
      sendStructuredApiError(res, 400, {
        error: { message: 'File "name" must match /^files\\/[a-z0-9-]+$/.' },
      });
      return;
    }
    const ai = getGeminiClient();
    if (!ai) {
      sendStructuredApiError(res, 401, { error: { message: 'GEMINI_API_KEY is not configured.' } });
      return;
    }
    try {
      await ai.files.delete({ name });
      res.json({ deleted: true, name });
    } catch (err) {
      const extracted = extractSdkErrorPayload(err);
      if (extracted.status === 404) {
        res.json({ deleted: true, name, alreadyExpired: true });
        return;
      }
      sendStructuredApiError(res, extracted.status, extracted.body);
    }
  };

  app.delete('/api/files', async (req, res) => {
    const bodyName = (req.body as { name?: unknown } | undefined)?.name;
    const rawName = bodyName !== undefined ? bodyName : req.query.name;
    await handleDeleteGeminiFile(rawName, res);
  });

  app.delete('/api/files/*', async (req, res) => {
    const rawParam = (req.params as Record<string, string | undefined>)[0] ?? '';
    let decodedName: string;
    try {
      decodedName = decodeURIComponent(rawParam);
    } catch {
      sendStructuredApiError(res, 400, {
        error: { message: 'Invalid URL-encoded file resource name.' },
      });
      return;
    }
    await handleDeleteGeminiFile(decodedName, res);
  });

  // 7. Free pre-flight countTokens endpoint (does not count against inference quota)
  app.post('/api/tokens/count', async (req, res) => {
    const { providerKind, model, fileUri, mimeType, chunkStart, chunkEnd, promptText } = (req.body || {}) as {
      providerKind?: unknown;
      model?: unknown;
      fileUri?: unknown;
      mimeType?: unknown;
      chunkStart?: unknown;
      chunkEnd?: unknown;
      promptText?: unknown;
    };

    if (
      providerKind !== undefined &&
      providerKind !== 'gemini' &&
      providerKind !== 'openai_compatible'
    ) {
      sendStructuredApiError(res, 400, { error: { message: 'Invalid providerKind.' } });
      return;
    }

    const trimmedModel = typeof model === 'string' ? model.trim() : '';
    if (!SAFE_MODEL_ID_REGEX.test(trimmedModel)) {
      sendStructuredApiError(res, 400, { error: { message: 'Valid model identifier is required.' } });
      return;
    }

    if (typeof promptText !== 'string' || promptText.length === 0) {
      sendStructuredApiError(res, 400, { error: { message: 'promptText is required.' } });
      return;
    }

    if (promptText.length > MAX_PROMPT_CHARS) {
      sendStructuredApiError(res, 413, {
        error: { message: `promptText exceeds maximum allowed length (${MAX_PROMPT_CHARS} characters).` },
      });
      return;
    }

    if (providerKind === 'openai_compatible') {
      const estimated = Math.max(1, Math.ceil(promptText.length / 3.4));
      res.json({ totalTokens: estimated, estimated: true });
      return;
    }

    const hasMedia = fileUri !== undefined || mimeType !== undefined;
    if (hasMedia) {
      if (!isSafeGeminiFileUri(fileUri) || typeof mimeType !== 'string' || !MEDIA_MIME_REGEX.test(mimeType.trim())) {
        sendStructuredApiError(res, 400, {
          error: { message: 'fileUri must be a valid Gemini Files API URI and mimeType must be video/* or audio/*.' },
        });
        return;
      }
    }

    const hasChunkWindow = chunkStart !== undefined || chunkEnd !== undefined;
    if (hasChunkWindow) {
      if (
        typeof chunkStart !== 'number' ||
        typeof chunkEnd !== 'number' ||
        !Number.isFinite(chunkStart) ||
        !Number.isFinite(chunkEnd) ||
        chunkStart < 0 ||
        chunkEnd <= chunkStart
      ) {
        sendStructuredApiError(res, 400, {
          error: { message: 'chunkStart and chunkEnd must be finite numbers with 0 <= chunkStart < chunkEnd.' },
        });
        return;
      }
    }

    const ai = getGeminiClient();
    if (!ai) {
      sendStructuredApiError(res, 401, { error: { message: 'GEMINI_API_KEY is not configured.' } });
      return;
    }

    try {
      const parts: Array<Record<string, unknown>> = [];
      if (hasMedia && typeof fileUri === 'string' && typeof mimeType === 'string') {
        const videoPart: Record<string, unknown> = {
          fileData: { fileUri: fileUri.trim(), mimeType: mimeType.trim() },
        };
        if (hasChunkWindow && typeof chunkStart === 'number' && typeof chunkEnd === 'number') {
          videoPart.videoMetadata = {
            startOffset: `${Math.max(0, Math.floor(chunkStart))}s`,
            endOffset: `${Math.max(1, Math.ceil(chunkEnd))}s`,
          };
        }
        parts.push(videoPart);
      }
      parts.push({ text: promptText });

      const counted = await ai.models.countTokens({
        model: trimmedModel,
        contents: { parts },
      });
      res.json({ totalTokens: counted.totalTokens ?? 0, estimated: false });
    } catch (err) {
      const extracted = extractSdkErrorPayload(err);
      sendStructuredApiError(res, extracted.status, extracted.body, trimmedModel);
    }
  });

  // 8. Chunk Analysis with shared JSON validation + 1x AI JSON repair retry on schema failure
  app.post('/api/analyze/chunk', async (req, res) => {
    const {
      providerKind,
      baseUrl,
      envVarName,
      model,
      analysisMode,
      fileUri,
      mimeType,
      chunkIndex,
      chunkStart,
      chunkEnd,
      videoDuration,
      promptText,
    } = (req.body || {}) as {
      providerKind?: unknown;
      baseUrl?: unknown;
      envVarName?: unknown;
      model?: unknown;
      analysisMode?: unknown;
      fileUri?: unknown;
      mimeType?: unknown;
      chunkIndex?: unknown;
      chunkStart?: unknown;
      chunkEnd?: unknown;
      videoDuration?: unknown;
      promptText?: unknown;
    };

    if (
      providerKind !== undefined &&
      providerKind !== 'gemini' &&
      providerKind !== 'openai_compatible'
    ) {
      sendStructuredApiError(res, 400, { error: { message: 'Invalid providerKind.' } });
      return;
    }

    if (
      analysisMode !== undefined &&
      analysisMode !== 'video' &&
      analysisMode !== 'transcript_only'
    ) {
      sendStructuredApiError(res, 400, { error: { message: 'Invalid analysisMode.' } });
      return;
    }

    const trimmedModel = typeof model === 'string' ? model.trim() : '';
    if (!SAFE_MODEL_ID_REGEX.test(trimmedModel)) {
      sendStructuredApiError(res, 400, { error: { message: 'Valid model identifier is required.' } });
      return;
    }

    if (
      typeof chunkIndex !== 'number' ||
      !Number.isInteger(chunkIndex) ||
      chunkIndex < 0 ||
      typeof videoDuration !== 'number' ||
      !Number.isFinite(videoDuration) ||
      videoDuration <= 0 ||
      videoDuration > 86_400 ||
      typeof chunkStart !== 'number' ||
      !Number.isFinite(chunkStart) ||
      chunkStart < 0 ||
      typeof chunkEnd !== 'number' ||
      !Number.isFinite(chunkEnd) ||
      chunkEnd <= chunkStart ||
      chunkEnd > videoDuration + 5 ||
      typeof promptText !== 'string' ||
      promptText.trim().length === 0
    ) {
      sendStructuredApiError(res, 400, {
        error: { message: 'Missing or invalid chunk analysis parameters.' },
      });
      return;
    }

    if (promptText.length > MAX_PROMPT_CHARS) {
      sendStructuredApiError(res, 413, {
        error: { message: `promptText exceeds maximum allowed length (${MAX_PROMPT_CHARS} characters).` },
      });
      return;
    }

    const isTranscriptOnly = analysisMode === 'transcript_only';

    const validateRawChunk = (rawText: string) => {
      const repaired = repairAndParseJson(rawText);
      return validateAndNormalizeChunkEdl(repaired, {
        chunkIndex,
        chunkStart,
        chunkEnd,
        videoDuration,
        isTranscriptOnly,
        producedByModel: trimmedModel,
      });
    };

    if (providerKind === 'openai_compatible') {
      if (!isTranscriptOnly) {
        sendStructuredApiError(res, 400, {
          error: { message: 'OpenAI-compatible providers can only be used in textAnalysis mode.' },
        });
        return;
      }
      if (typeof baseUrl !== 'string' || typeof envVarName !== 'string' || !baseUrl.trim() || !envVarName.trim()) {
        sendStructuredApiError(res, 400, { error: { message: 'baseUrl and envVarName are required.' } });
        return;
      }
      const envCheck = validateProviderEnvVarName(envVarName);
      if (!envCheck.ok) {
        sendStructuredApiError(res, 400, { error: { message: envCheck.error } });
        return;
      }
      const urlCheck = await validateSafeExternalBaseUrl(baseUrl);
      if (!urlCheck.ok) {
        sendStructuredApiError(res, 400, { error: { message: urlCheck.error } });
        return;
      }
      const apiKey = process.env[envVarName.trim()];
      if (!apiKey || !apiKey.trim()) {
        sendStructuredApiError(res, 401, {
          error: { message: `Missing server env var "${envVarName.trim()}" for custom provider.` },
        });
        return;
      }

      const callOpenAICompat = async (userContent: string) => {
        const schemaHint = `Return ONLY a single valid JSON object matching this schema: { transcript: [{start,end,text,words:[{word,start,end}]}], scenes: [{start,end,description,topic,energy}], cuts: [{start,end,reason,note}], highlights: [{time,type,importance,description}], vfx: [{start,duration,effect,intensity,reason}], sfx: [{time,sound,volume,pairedWith}], motionGraphics: [{start,duration,kind,text,subtext,position,animation}], chunkSummary: string }. Never include speed_ramp or freeze_frame.`;
        const upstream = await fetch(`${urlCheck.normalizedBaseUrl}/chat/completions`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${apiKey.trim()}`,
          },
          body: JSON.stringify({
            model: trimmedModel,
            temperature: 0.2,
            response_format: { type: 'json_object' },
            messages: [
              { role: 'system', content: schemaHint },
              { role: 'user', content: userContent },
            ],
          }),
          redirect: 'error',
          signal: AbortSignal.timeout(120_000),
        });
        const retryAfter = upstream.headers.get('retry-after');
        const rawBodyText = await upstream.text();
        let parsedUpstream: unknown = null;
        try {
          parsedUpstream = rawBodyText ? JSON.parse(rawBodyText) : null;
        } catch {
          parsedUpstream = { error: { message: rawBodyText } };
        }
        return { ok: upstream.ok, status: upstream.status, retryAfter, parsedUpstream };
      };

      try {
        const first = await callOpenAICompat(promptText);
        if (!first.ok) {
          if (first.retryAfter) res.setHeader('Retry-After', first.retryAfter);
          sendStructuredApiError(res, first.status, first.parsedUpstream, trimmedModel, first.retryAfter);
          return;
        }

        const choice = (first.parsedUpstream as {
          choices?: Array<{ finish_reason?: string; message?: { content?: string } }>;
        })?.choices?.[0];

        if (choice?.finish_reason === 'length') {
          res.json({ status: 'MAX_TOKENS', finishReason: 'MAX_TOKENS' });
          return;
        }

        const rawContent = choice?.message?.content ?? '';
        try {
          const validated = validateRawChunk(rawContent);
          res.json({ status: 'OK', finishReason: choice?.finish_reason || 'stop', chunk: validated });
          return;
        } catch (schemaErr) {
          // Max 1 AI JSON repair retry
          if (schemaErr instanceof EdlSchemaError) {
            const repairResp = await callOpenAICompat(
              `Fix this JSON to match the schema, return only JSON:\nError: ${schemaErr.message}\n\n${rawContent}`
            );
            if (!repairResp.ok) {
              sendStructuredApiError(
                res,
                repairResp.status,
                repairResp.parsedUpstream,
                trimmedModel,
                repairResp.retryAfter
              );
              return;
            }
            const repairedContent =
              (repairResp.parsedUpstream as {
                choices?: Array<{ message?: { content?: string } }>;
              })?.choices?.[0]?.message?.content ?? '';
            const validated = validateRawChunk(repairedContent);
            res.json({ status: 'OK', finishReason: 'stop', chunk: validated, repairedByAi: true });
            return;
          }
          throw schemaErr;
        }
      } catch (err) {
        if (err instanceof EdlSchemaError) {
          res.status(422).json({
            code: 'SCHEMA_VALIDATION_ERROR',
            ...buildStructuredErrorPayload(422, { error: { message: err.message } }, trimmedModel),
          });
          return;
        }
        const errStatus = mapNetworkErrorStatus(err);
        sendStructuredApiError(res, errStatus, {
          error: {
            message:
              errStatus === 504
                ? 'Custom provider timed out during chunk analysis.'
                : 'Custom provider request failed.',
          },
        });
        return;
      }
    }

    // Gemini provider: validate video attachment before checking API key
    if (!isTranscriptOnly) {
      if (
        !isSafeGeminiFileUri(fileUri) ||
        typeof mimeType !== 'string' ||
        !MEDIA_MIME_REGEX.test(mimeType.trim())
      ) {
        sendStructuredApiError(res, 400, {
          error: {
            message:
              'Valid Gemini fileUri and video/* or audio/* mimeType are required in video analysis mode.',
          },
        });
        return;
      }
    }

    const ai = getGeminiClient();
    if (!ai) {
      sendStructuredApiError(res, 401, {
        error: { message: 'GEMINI_API_KEY is not configured on the server.' },
      });
      return;
    }

    try {
      const parts: Array<Record<string, unknown>> = [];
      if (!isTranscriptOnly && typeof fileUri === 'string' && typeof mimeType === 'string') {
        parts.push({
          fileData: { fileUri: fileUri.trim(), mimeType: mimeType.trim() },
          videoMetadata: {
            startOffset: `${Math.max(0, Math.floor(chunkStart))}s`,
            endOffset: `${Math.max(1, Math.ceil(chunkEnd))}s`,
          },
        });
      }
      parts.push({ text: promptText });

      const response = await ai.models.generateContent({
        model: trimmedModel,
        contents: { parts },
        config: {
          mediaResolution: isTranscriptOnly ? undefined : MediaResolution.MEDIA_RESOLUTION_LOW,
          responseMimeType: 'application/json',
          responseSchema: CHUNK_EDL_RESPONSE_SCHEMA,
        },
      });

      const finishReason = response.candidates?.[0]?.finishReason;
      if (finishReason === 'MAX_TOKENS') {
        res.json({ status: 'MAX_TOKENS', finishReason: 'MAX_TOKENS' });
        return;
      }

      const rawText = response.text ?? '';
      try {
        const validated = validateRawChunk(rawText);
        res.json({ status: 'OK', finishReason: finishReason || 'STOP', chunk: validated });
      } catch (schemaErr) {
        if (schemaErr instanceof EdlSchemaError) {
          // 1x AI JSON repair retry
          const repairResp = await ai.models.generateContent({
            model: trimmedModel,
            contents: `Fix this JSON to match the schema, return only JSON. Validation error: ${schemaErr.message}\n\n${rawText}`,
            config: {
              responseMimeType: 'application/json',
              responseSchema: CHUNK_EDL_RESPONSE_SCHEMA,
            },
          });
          const validated = validateRawChunk(repairResp.text ?? '');
          res.json({
            status: 'OK',
            finishReason: repairResp.candidates?.[0]?.finishReason || 'STOP',
            chunk: validated,
            repairedByAi: true,
          });
          return;
        }
        throw schemaErr;
      }
    } catch (err) {
      if (err instanceof EdlSchemaError) {
        res.status(422).json({
          code: 'SCHEMA_VALIDATION_ERROR',
          ...buildStructuredErrorPayload(422, { error: { message: err.message } }, trimmedModel),
        });
        return;
      }
      const extracted = extractSdkErrorPayload(err);
      sendStructuredApiError(res, extracted.status, extracted.body, trimmedModel);
    }
  });

  // 9. Chat Refine & Section Re-Analysis (patches only, 1x AI JSON repair retry)
  app.post('/api/edl/refine', async (req, res) => {
    const { providerKind, baseUrl, envVarName, model, promptText } = (req.body || {}) as {
      providerKind?: unknown;
      baseUrl?: unknown;
      envVarName?: unknown;
      model?: unknown;
      promptText?: unknown;
    };

    if (
      providerKind !== undefined &&
      providerKind !== 'gemini' &&
      providerKind !== 'openai_compatible'
    ) {
      sendStructuredApiError(res, 400, { error: { message: 'Invalid providerKind.' } });
      return;
    }

    const trimmedModel = typeof model === 'string' ? model.trim() : '';
    if (!SAFE_MODEL_ID_REGEX.test(trimmedModel)) {
      sendStructuredApiError(res, 400, { error: { message: 'Valid model identifier is required.' } });
      return;
    }

    if (typeof promptText !== 'string' || promptText.trim().length === 0) {
      sendStructuredApiError(res, 400, { error: { message: 'promptText is required.' } });
      return;
    }

    if (promptText.length > MAX_PROMPT_CHARS) {
      sendStructuredApiError(res, 413, {
        error: { message: `promptText exceeds maximum allowed length (${MAX_PROMPT_CHARS} characters).` },
      });
      return;
    }

    if (providerKind === 'openai_compatible') {
      if (typeof baseUrl !== 'string' || typeof envVarName !== 'string' || !baseUrl.trim() || !envVarName.trim()) {
        sendStructuredApiError(res, 400, { error: { message: 'baseUrl and envVarName are required.' } });
        return;
      }
      const envCheck = validateProviderEnvVarName(envVarName);
      if (!envCheck.ok) {
        sendStructuredApiError(res, 400, { error: { message: envCheck.error } });
        return;
      }
      const urlCheck = await validateSafeExternalBaseUrl(baseUrl);
      if (!urlCheck.ok) {
        sendStructuredApiError(res, 400, { error: { message: urlCheck.error } });
        return;
      }
      const apiKey = process.env[envVarName.trim()];
      if (!apiKey || !apiKey.trim()) {
        sendStructuredApiError(res, 401, {
          error: { message: `Missing server env var "${envVarName.trim()}".` },
        });
        return;
      }

      const callRefine = async (userPrompt: string) => {
        const resp = await fetch(`${urlCheck.normalizedBaseUrl}/chat/completions`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${apiKey.trim()}`,
          },
          body: JSON.stringify({
            model: trimmedModel,
            temperature: 0.2,
            messages: [
              {
                role: 'system',
                content:
                  'Return ONLY a JSON array (or {"patches":[...]}) of patch operations: { op: "add"|"update"|"remove", track: "cuts"|"subtitles"|"vfx"|"sfx"|"motionGraphics"|"scenes"|"highlights", id?, item? }.',
              },
              { role: 'user', content: userPrompt },
            ],
          }),
          redirect: 'error',
          signal: AbortSignal.timeout(90_000),
        });
        const retryAfter = resp.headers.get('retry-after');
        const txt = await resp.text();
        let data: unknown = null;
        try {
          data = txt ? JSON.parse(txt) : null;
        } catch {
          data = { error: { message: txt } };
        }
        return { ok: resp.ok, status: resp.status, retryAfter, data };
      };

      try {
        const first = await callRefine(promptText);
        if (!first.ok) {
          if (first.retryAfter) res.setHeader('Retry-After', first.retryAfter);
          sendStructuredApiError(res, first.status, first.data, trimmedModel, first.retryAfter);
          return;
        }
        const content =
          (first.data as { choices?: Array<{ message?: { content?: string } }> })?.choices?.[0]?.message
            ?.content ?? '';
        try {
          const patches = validatePatchOperationsResponse(content);
          res.json({ patches });
          return;
        } catch (schemaErr) {
          if (schemaErr instanceof EdlSchemaError) {
            const repair = await callRefine(
              `Fix this JSON to match the schema, return only JSON:\nError: ${schemaErr.message}\n\n${content}`
            );
            if (!repair.ok) {
              sendStructuredApiError(res, repair.status, repair.data, trimmedModel, repair.retryAfter);
              return;
            }
            const repairedContent =
              (repair.data as { choices?: Array<{ message?: { content?: string } }> })?.choices?.[0]?.message
                ?.content ?? '';
            const patches = validatePatchOperationsResponse(repairedContent);
            res.json({ patches, repairedByAi: true });
            return;
          }
          throw schemaErr;
        }
      } catch (err) {
        if (err instanceof EdlSchemaError) {
          res.status(422).json({
            code: 'SCHEMA_VALIDATION_ERROR',
            ...buildStructuredErrorPayload(422, { error: { message: err.message } }, trimmedModel),
          });
          return;
        }
        const errStatus = mapNetworkErrorStatus(err);
        sendStructuredApiError(res, errStatus, {
          error: {
            message: errStatus === 504 ? 'Refine request timed out.' : 'Refine request failed.',
          },
        });
        return;
      }
    }

    const ai = getGeminiClient();
    if (!ai) {
      sendStructuredApiError(res, 401, {
        error: { message: 'GEMINI_API_KEY is not configured on the server.' },
      });
      return;
    }

    try {
      const response = await ai.models.generateContent({
        model: trimmedModel,
        contents: promptText,
        config: {
          responseMimeType: 'application/json',
        },
      });
      const rawText = response.text ?? '';
      try {
        const patches = validatePatchOperationsResponse(rawText);
        res.json({ patches });
      } catch (schemaErr) {
        if (schemaErr instanceof EdlSchemaError) {
          const repairResp = await ai.models.generateContent({
            model: trimmedModel,
            contents: `Fix this JSON to match the schema, return only JSON. Error: ${schemaErr.message}\n\n${rawText}`,
            config: {
              responseMimeType: 'application/json',
            },
          });
          const patches = validatePatchOperationsResponse(repairResp.text ?? '');
          res.json({ patches, repairedByAi: true });
          return;
        }
        throw schemaErr;
      }
    } catch (err) {
      if (err instanceof EdlSchemaError) {
        res.status(422).json({
          code: 'SCHEMA_VALIDATION_ERROR',
          ...buildStructuredErrorPayload(422, { error: { message: err.message } }, trimmedModel),
        });
        return;
      }
      const extracted = extractSdkErrorPayload(err);
      sendStructuredApiError(res, extracted.status, extracted.body, trimmedModel);
    }
  });

  // Catch-all 404 JSON response for unmatched /api/* endpoints (prevents HTML SPA fallback)
  app.all('/api/*', (req, res) => {
    sendStructuredApiError(res, 404, {
      error: { message: `Unknown API endpoint: ${req.method} ${req.path}` },
    });
  });

  // Structured JSON error handler for malformed JSON / oversized payloads on /api/*
  app.use(
    (
      err: unknown,
      req: express.Request,
      res: express.Response,
      next: express.NextFunction
    ) => {
      if (req.path === '/api' || req.path.startsWith('/api/')) {
        const errObj = (err && typeof err === 'object' ? err : {}) as {
          status?: unknown;
          type?: unknown;
          message?: unknown;
        };
        let status = normalizeHttpErrorStatus(errObj.status, 400);
        if (errObj.type === 'entity.too.large') status = 413;
        const message =
          errObj.type === 'entity.too.large'
            ? 'Request payload exceeds maximum allowed size.'
            : errObj.type === 'entity.parse.failed'
              ? 'Malformed JSON in request body.'
              : typeof errObj.message === 'string' && status < 500
                ? errObj.message
                : 'Invalid API request.';
        sendStructuredApiError(res, status, { error: { message } });
        return;
      }
      next(err);
    }
  );

  const httpServer = http.createServer(app);
  httpServer.on('clientError', (err, socket) => {
    if ((err as NodeJS.ErrnoException)?.code === 'ECONNRESET' || !socket.writable) {
      return;
    }
    socket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
  });

  // Frontend serving (Vite dev middleware in dev, dist/ in prod)
  if (!isProduction) {
    const disableHmr = process.env.DISABLE_HMR === 'true';
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: {
        middlewareMode: true,
        hmr: !disableHmr,
        ws: disableHmr ? false : { server: httpServer },
      },
      appType: 'spa',
    });

    app.use(async (req, res, next) => {
      if (req.url && req.url.split('?')[0] === '/@vite/client') {
        try {
          const transformed = await vite.transformRequest('/@vite/client');
          if (transformed?.code) {
            const hmrIsDisabled = disableHmr || vite.config.server.hmr === false;
            const patchedCode = transformed.code.replace(
              'transport.connect(createHMRHandler(handleMessage));',
              hmrIsDisabled
                ? '/* HMR disabled */'
                : 'Promise.resolve(transport.connect(createHMRHandler(handleMessage))).catch(() => {});'
            );
            res.setHeader('Cache-Control', 'no-store');
            res.status(200).type('application/javascript').send(patchedCode);
            return;
          }
        } catch {
          // Fall through to default vite middleware on unexpected transform error
        }
      }
      next();
    });

    app.use(vite.middlewares);
  } else {
    const distPath = path.resolve(__dirname, 'dist');
    app.use(express.static(distPath));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  httpServer.on('error', (err) => {
    console.error('AutoCut Studio HTTP server error:', err);
  });

  httpServer.listen(PORT, '0.0.0.0', () => {
    console.log(`AutoCut Studio server running on http://0.0.0.0:${PORT}`);
  });
}

createServer().catch((err) => {
  console.error('Failed to start AutoCut Studio server:', err);
  process.exit(1);
});
