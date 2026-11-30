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
  MAX_UPLOAD_CHUNK_BYTES,
  MAX_VIDEO_SIZE_BYTES,
  buildStructuredErrorPayload,
  extractSdkErrorPayload,
  getGeminiClient,
  mapDiscoveredModels,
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

const uploadSessions = new Map<string, UploadSession>();

function pruneStaleUploadSessions() {
  const cutoff = Date.now() - 2 * 3600_000;
  for (const [id, sess] of uploadSessions.entries()) {
    if (sess.createdAt < cutoff) {
      uploadSessions.delete(id);
    }
  }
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
        res.status(401).json(
          buildStructuredErrorPayload(401, { error: { message: 'GEMINI_API_KEY is not configured on the server.' } })
        );
        return;
      }

      const sessionId = String(req.header('x-upload-session-id') || '').trim();
      const rawOffset = req.header('x-upload-offset');
      const uploadCommand = String(req.header('x-upload-command') || '').trim();

      if (!sessionId || !/^[a-f0-9]{24,64}$/.test(sessionId)) {
        res.status(400).json(
          buildStructuredErrorPayload(400, { error: { message: 'Missing or invalid x-upload-session-id.' } })
        );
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

      const chunkBuffer = Buffer.isBuffer(req.body) ? req.body : Buffer.from(req.body || '');
      if (chunkBuffer.length === 0 || chunkBuffer.length > MAX_UPLOAD_CHUNK_BYTES) {
        res.status(400).json(
          buildStructuredErrorPayload(400, {
            error: {
              message: `Chunk size (${chunkBuffer.length} bytes) must be between 1 byte and ${MAX_UPLOAD_CHUNK_BYTES} bytes (8 MiB).`,
            },
          })
        );
        return;
      }

      if (offset + chunkBuffer.length > session.totalSizeBytes) {
        res.status(400).json(
          buildStructuredErrorPayload(400, {
            error: { message: 'Chunk exceeds declared upload totalSizeBytes.' },
          })
        );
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
        });

        const text = await upstream.text();
        let data: unknown = null;
        try {
          data = text ? JSON.parse(text) : null;
        } catch {
          data = { error: { message: text } };
        }

        if (!upstream.ok) {
          res
            .status(upstream.status)
            .json(
              buildStructuredErrorPayload(
                upstream.status,
                data,
                '',
                upstream.headers.get('retry-after')
              )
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
        res.status(502).json(
          buildStructuredErrorPayload(502, {
            error: { message: err instanceof Error ? err.message : 'Failed to stream upload chunk.' },
          })
        );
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
      res
        .status(extracted.status)
        .json(buildStructuredErrorPayload(extracted.status, extracted.body));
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

    if (!baseUrl || !modelName || !envVarName) {
      res.status(400).json(
        buildStructuredErrorPayload(400, {
          error: { message: 'baseUrl, modelName, and envVarName are required.' },
        })
      );
      return;
    }

    const envCheck = validateProviderEnvVarName(envVarName);
    if (!envCheck.ok) {
      res.status(400).json(buildStructuredErrorPayload(400, { error: { message: envCheck.error } }));
      return;
    }

    const urlCheck = await validateSafeExternalBaseUrl(baseUrl);
    if (!urlCheck.ok) {
      res.status(400).json(buildStructuredErrorPayload(400, { error: { message: urlCheck.error } }));
      return;
    }

    const apiKey = process.env[envVarName.trim()];
    if (!apiKey || !apiKey.trim()) {
      res.status(401).json(
        buildStructuredErrorPayload(401, {
          error: {
            message: `Environment variable "${envVarName.trim()}" is not set on the Express server.`,
          },
        })
      );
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
          model: modelName.trim(),
          max_tokens: 80,
          temperature: 0.2,
          messages: [
            { role: 'system', content: 'Reply concisely in plain text.' },
            { role: 'user', content: userPrompt },
          ],
        }),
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
        res
          .status(tiny.status)
          .json(buildStructuredErrorPayload(tiny.status, tiny.parsed, modelName, tiny.retryAfter));
        return;
      }

      const arabic = await callProvider('أهلاً! اكتب جملة قصيرة جداً بالعربية ترحب بالمشاهدين.');
      if (!arabic.ok) {
        res
          .status(arabic.status)
          .json(buildStructuredErrorPayload(arabic.status, arabic.parsed, modelName, arabic.retryAfter));
        return;
      }

      const getContent = (p: unknown): string => {
        const choices = (p as { choices?: Array<{ message?: { content?: string } }> })?.choices;
        return choices?.[0]?.message?.content?.trim() || '';
      };

      res.json({
        ok: true,
        providerName: name || modelName,
        latencyMs: Date.now() - started,
        tinyReply: getContent(tiny.parsed),
        arabicReply: getContent(arabic.parsed),
      });
    } catch (err) {
      res.status(502).json(
        buildStructuredErrorPayload(502, {
          error: { message: err instanceof Error ? err.message : 'Failed to connect to provider.' },
        })
      );
    }
  });

  // 4. Gemini Files API resumable upload init (returns opaque uploadSessionId)
  app.post('/api/upload/init', async (req, res) => {
    const apiKey = process.env.GEMINI_API_KEY;
    if (!apiKey || apiKey === 'MY_GEMINI_API_KEY') {
      res.status(401).json(
        buildStructuredErrorPayload(401, { error: { message: 'GEMINI_API_KEY is not configured on the server.' } })
      );
      return;
    }

    const { fileName, mimeType, sizeBytes } = (req.body || {}) as {
      fileName?: string;
      mimeType?: string;
      sizeBytes?: number;
    };

    if (
      typeof fileName !== 'string' ||
      !fileName.trim() ||
      typeof mimeType !== 'string' ||
      !mimeType.startsWith('video/') ||
      !Number.isFinite(sizeBytes) ||
      (sizeBytes ?? 0) <= 0 ||
      (sizeBytes ?? 0) > MAX_VIDEO_SIZE_BYTES
    ) {
      res.status(400).json(
        buildStructuredErrorPayload(400, {
          error: {
            message: 'fileName, video/* mimeType, and valid sizeBytes (<= 2.5 GiB) are required.',
          },
        })
      );
      return;
    }

    try {
      pruneStaleUploadSessions();
      const initResp = await fetch('https://generativelanguage.googleapis.com/upload/v1beta/files', {
        method: 'POST',
        headers: {
          'x-goog-api-key': apiKey,
          'X-Goog-Upload-Protocol': 'resumable',
          'X-Goog-Upload-Command': 'start',
          'X-Goog-Upload-Header-Content-Length': String(Math.floor(sizeBytes!)),
          'X-Goog-Upload-Header-Content-Type': mimeType,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ file: { display_name: fileName.trim() } }),
      });

      if (!initResp.ok) {
        const bodyText = await initResp.text();
        res
          .status(initResp.status)
          .json(buildStructuredErrorPayload(initResp.status, bodyText, '', initResp.headers.get('retry-after')));
        return;
      }

      const uploadUrl = initResp.headers.get('x-goog-upload-url');
      if (!uploadUrl || !uploadUrl.startsWith('https://generativelanguage.googleapis.com/upload/')) {
        res.status(502).json(
          buildStructuredErrorPayload(502, {
            error: { message: 'Gemini upload init did not return a valid upload URL.' },
          })
        );
        return;
      }

      const uploadSessionId = crypto.randomBytes(24).toString('hex');
      uploadSessions.set(uploadSessionId, {
        uploadUrl,
        fileName: fileName.trim(),
        mimeType,
        totalSizeBytes: Math.floor(sizeBytes!),
        receivedBytes: 0,
        createdAt: Date.now(),
      });

      res.json({ uploadSessionId });
    } catch (err) {
      res.status(502).json(
        buildStructuredErrorPayload(502, {
          error: { message: err instanceof Error ? err.message : 'Failed to initialize resumable upload.' },
        })
      );
    }
  });

  // 5. Gemini Files API status polling
  app.get('/api/files/status', async (req, res) => {
    const ai = getGeminiClient();
    if (!ai) {
      res.status(401).json(
        buildStructuredErrorPayload(401, { error: { message: 'GEMINI_API_KEY is not configured.' } })
      );
      return;
    }
    const name = String(req.query.name || '').trim();
    if (!GEMINI_FILE_NAME_REGEX.test(name)) {
      res.status(400).json(
        buildStructuredErrorPayload(400, {
          error: { message: 'Invalid file resource name (must match /^files\\/[a-z0-9-]+$/).' },
        })
      );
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
      res
        .status(extracted.status)
        .json(buildStructuredErrorPayload(extracted.status, extracted.body));
    }
  });

  // 6. Stateless Gemini Files API deletion (reads name from JSON body)
  app.delete('/api/files', async (req, res) => {
    const ai = getGeminiClient();
    if (!ai) {
      res.status(401).json(
        buildStructuredErrorPayload(401, { error: { message: 'GEMINI_API_KEY is not configured.' } })
      );
      return;
    }
    const bodyName = (req.body as { name?: unknown } | undefined)?.name;
    const name = typeof bodyName === 'string' ? bodyName.trim() : '';
    if (!GEMINI_FILE_NAME_REGEX.test(name)) {
      res.status(400).json(
        buildStructuredErrorPayload(400, {
          error: { message: 'Body "name" must match /^files\\/[a-z0-9-]+$/.' },
        })
      );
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
      res
        .status(extracted.status)
        .json(buildStructuredErrorPayload(extracted.status, extracted.body));
    }
  });

  // 7. Free pre-flight countTokens endpoint (does not count against inference quota)
  app.post('/api/tokens/count', async (req, res) => {
    const { providerKind, model, fileUri, mimeType, chunkStart, chunkEnd, promptText } = (req.body || {}) as {
      providerKind?: 'gemini' | 'openai_compatible';
      model?: string;
      fileUri?: string;
      mimeType?: string;
      chunkStart?: number;
      chunkEnd?: number;
      promptText?: string;
    };

    if (!model || typeof promptText !== 'string') {
      res.status(400).json(
        buildStructuredErrorPayload(400, { error: { message: 'model and promptText are required.' } })
      );
      return;
    }

    if (providerKind === 'openai_compatible') {
      const estimated = Math.max(1, Math.ceil(promptText.length / 3.4));
      res.json({ totalTokens: estimated, estimated: true });
      return;
    }

    const ai = getGeminiClient();
    if (!ai) {
      res.status(401).json(
        buildStructuredErrorPayload(401, { error: { message: 'GEMINI_API_KEY is not configured.' } })
      );
      return;
    }

    try {
      const parts: Array<Record<string, unknown>> = [];
      if (fileUri && mimeType) {
        const videoPart: Record<string, unknown> = {
          fileData: { fileUri, mimeType },
        };
        if (Number.isFinite(chunkStart) && Number.isFinite(chunkEnd)) {
          videoPart.videoMetadata = {
            startOffset: `${Math.max(0, Math.floor(chunkStart!))}s`,
            endOffset: `${Math.max(1, Math.ceil(chunkEnd!))}s`,
          };
        }
        parts.push(videoPart);
      }
      parts.push({ text: promptText });

      const counted = await ai.models.countTokens({
        model,
        contents: { parts },
      });
      res.json({ totalTokens: counted.totalTokens ?? 0, estimated: false });
    } catch (err) {
      const extracted = extractSdkErrorPayload(err);
      res
        .status(extracted.status)
        .json(buildStructuredErrorPayload(extracted.status, extracted.body, model));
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
      providerKind?: 'gemini' | 'openai_compatible';
      baseUrl?: string;
      envVarName?: string;
      model?: string;
      analysisMode?: 'video' | 'transcript_only';
      fileUri?: string;
      mimeType?: string;
      chunkIndex?: number;
      chunkStart?: number;
      chunkEnd?: number;
      videoDuration?: number;
      promptText?: string;
    };

    if (
      !model ||
      !Number.isFinite(chunkIndex) ||
      !Number.isFinite(chunkStart) ||
      !Number.isFinite(chunkEnd) ||
      !Number.isFinite(videoDuration) ||
      typeof promptText !== 'string'
    ) {
      res.status(400).json(
        buildStructuredErrorPayload(400, { error: { message: 'Missing required chunk analysis fields.' } })
      );
      return;
    }

    const isTranscriptOnly = analysisMode === 'transcript_only';

    const validateRawChunk = (rawText: string) => {
      const repaired = repairAndParseJson(rawText);
      return validateAndNormalizeChunkEdl(repaired, {
        chunkIndex: chunkIndex!,
        chunkStart: chunkStart!,
        chunkEnd: chunkEnd!,
        videoDuration: videoDuration!,
        isTranscriptOnly,
        producedByModel: model,
      });
    };

    if (providerKind === 'openai_compatible') {
      if (!isTranscriptOnly) {
        res.status(400).json(
          buildStructuredErrorPayload(400, {
            error: { message: 'OpenAI-compatible providers can only be used in textAnalysis mode.' },
          })
        );
        return;
      }
      if (!baseUrl || !envVarName) {
        res.status(400).json(
          buildStructuredErrorPayload(400, { error: { message: 'baseUrl and envVarName are required.' } })
        );
        return;
      }
      const envCheck = validateProviderEnvVarName(envVarName);
      if (!envCheck.ok) {
        res.status(400).json(buildStructuredErrorPayload(400, { error: { message: envCheck.error } }));
        return;
      }
      const urlCheck = await validateSafeExternalBaseUrl(baseUrl);
      if (!urlCheck.ok) {
        res.status(400).json(buildStructuredErrorPayload(400, { error: { message: urlCheck.error } }));
        return;
      }
      const apiKey = process.env[envVarName.trim()];
      if (!apiKey || !apiKey.trim()) {
        res.status(401).json(
          buildStructuredErrorPayload(401, {
            error: { message: `Missing server env var "${envVarName.trim()}" for custom provider.` },
          })
        );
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
            model,
            temperature: 0.2,
            response_format: { type: 'json_object' },
            messages: [
              { role: 'system', content: schemaHint },
              { role: 'user', content: userContent },
            ],
          }),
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
          res
            .status(first.status)
            .json(buildStructuredErrorPayload(first.status, first.parsedUpstream, model, first.retryAfter));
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
              res
                .status(repairResp.status)
                .json(buildStructuredErrorPayload(repairResp.status, repairResp.parsedUpstream, model, repairResp.retryAfter));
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
            ...buildStructuredErrorPayload(422, { error: { message: err.message } }, model),
          });
          return;
        }
        res.status(502).json(
          buildStructuredErrorPayload(502, {
            error: { message: err instanceof Error ? err.message : 'Custom provider request failed.' },
          })
        );
        return;
      }
    }

    // Gemini provider
    const ai = getGeminiClient();
    if (!ai) {
      res.status(401).json(
        buildStructuredErrorPayload(401, { error: { message: 'GEMINI_API_KEY is not configured on the server.' } })
      );
      return;
    }

    try {
      const parts: Array<Record<string, unknown>> = [];
      if (!isTranscriptOnly) {
        if (!fileUri || !mimeType) {
          res.status(400).json(
            buildStructuredErrorPayload(400, {
              error: { message: 'fileUri and mimeType are required in video analysis mode.' },
            })
          );
          return;
        }
        parts.push({
          fileData: { fileUri, mimeType },
          videoMetadata: {
            startOffset: `${Math.max(0, Math.floor(chunkStart!))}s`,
            endOffset: `${Math.max(1, Math.ceil(chunkEnd!))}s`,
          },
        });
      }
      parts.push({ text: promptText });

      const response = await ai.models.generateContent({
        model,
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
            model,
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
          ...buildStructuredErrorPayload(422, { error: { message: err.message } }, model),
        });
        return;
      }
      const extracted = extractSdkErrorPayload(err);
      res
        .status(extracted.status)
        .json(buildStructuredErrorPayload(extracted.status, extracted.body, model));
    }
  });

  // 9. Chat Refine & Section Re-Analysis (patches only, 1x AI JSON repair retry)
  app.post('/api/edl/refine', async (req, res) => {
    const { providerKind, baseUrl, envVarName, model, promptText } = (req.body || {}) as {
      providerKind?: 'gemini' | 'openai_compatible';
      baseUrl?: string;
      envVarName?: string;
      model?: string;
      promptText?: string;
    };

    if (!model || !promptText) {
      res.status(400).json(
        buildStructuredErrorPayload(400, { error: { message: 'model and promptText are required.' } })
      );
      return;
    }

    if (providerKind === 'openai_compatible') {
      if (!baseUrl || !envVarName) {
        res.status(400).json(
          buildStructuredErrorPayload(400, { error: { message: 'baseUrl and envVarName are required.' } })
        );
        return;
      }
      const envCheck = validateProviderEnvVarName(envVarName);
      if (!envCheck.ok) {
        res.status(400).json(buildStructuredErrorPayload(400, { error: { message: envCheck.error } }));
        return;
      }
      const urlCheck = await validateSafeExternalBaseUrl(baseUrl);
      if (!urlCheck.ok) {
        res.status(400).json(buildStructuredErrorPayload(400, { error: { message: urlCheck.error } }));
        return;
      }
      const apiKey = process.env[envVarName.trim()];
      if (!apiKey || !apiKey.trim()) {
        res.status(401).json(
          buildStructuredErrorPayload(401, { error: { message: `Missing server env var "${envVarName.trim()}".` } })
        );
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
            model,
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
          res
            .status(first.status)
            .json(buildStructuredErrorPayload(first.status, first.data, model, first.retryAfter));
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
              res
                .status(repair.status)
                .json(buildStructuredErrorPayload(repair.status, repair.data, model, repair.retryAfter));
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
            ...buildStructuredErrorPayload(422, { error: { message: err.message } }, model),
          });
          return;
        }
        res.status(502).json(
          buildStructuredErrorPayload(502, {
            error: { message: err instanceof Error ? err.message : 'Refine failed.' },
          })
        );
        return;
      }
    }

    const ai = getGeminiClient();
    if (!ai) {
      res.status(401).json(
        buildStructuredErrorPayload(401, { error: { message: 'GEMINI_API_KEY is not configured on the server.' } })
      );
      return;
    }

    try {
      const response = await ai.models.generateContent({
        model,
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
            model,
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
          ...buildStructuredErrorPayload(422, { error: { message: err.message } }, model),
        });
        return;
      }
      const extracted = extractSdkErrorPayload(err);
      res
        .status(extracted.status)
        .json(buildStructuredErrorPayload(extracted.status, extracted.body, model));
    }
  });

  const httpServer = http.createServer(app);

  // Frontend serving (Vite dev middleware in dev, dist/ in prod)
  if (!isProduction) {
    const disableHmr = process.env.DISABLE_HMR === 'true';
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: {
        middlewareMode: true,
        hmr: disableHmr ? false : { server: httpServer },
        ws: disableHmr ? false : undefined,
      },
      appType: 'spa',
    });

    if (disableHmr || vite.config.server.hmr === false) {
      app.use(async (req, res, next) => {
        if (req.url && req.url.split('?')[0] === '/@vite/client') {
          try {
            const transformed = await vite.transformRequest('/@vite/client');
            if (transformed?.code) {
              const patchedCode = transformed.code.replace(
                'transport.connect(createHMRHandler(handleMessage));',
                '/* HMR disabled */'
              );
              res.status(200).type('application/javascript').send(patchedCode);
              return;
            }
          } catch {
            // Fall through to default vite middleware on unexpected transform error
          }
        }
        next();
      });
    }

    app.use(vite.middlewares);
  } else {
    const distPath = path.resolve(__dirname, 'dist');
    app.use(express.static(distPath));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  httpServer.listen(PORT, '0.0.0.0', () => {
    console.log(`AutoCut Studio server running on http://0.0.0.0:${PORT}`);
  });
}

createServer().catch((err) => {
  console.error('Failed to start AutoCut Studio server:', err);
  process.exit(1);
});
