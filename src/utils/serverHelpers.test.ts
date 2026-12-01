import assert from 'node:assert/strict';
import test from 'node:test';
import {
  GEMINI_FILE_NAME_REGEX,
  MEDIA_MIME_REGEX,
  SAFE_MODEL_ID_REGEX,
  VIDEO_MIME_REGEX,
  buildStructuredErrorPayload,
  extractSdkErrorPayload,
  isSafeGeminiFileUri,
  mapNetworkErrorStatus,
  normalizeHttpErrorStatus,
  validateProviderEnvVarName,
  validateSafeExternalBaseUrl,
} from '../../server/geminiHelpers.ts';

test('GEMINI_FILE_NAME_REGEX validates strictly against /^files\\/[a-z0-9-]+$/', () => {
  assert.equal(GEMINI_FILE_NAME_REGEX.test('files/abc-123-xyz'), true);
  assert.equal(GEMINI_FILE_NAME_REGEX.test('files/0'), true);
  assert.equal(GEMINI_FILE_NAME_REGEX.test('abc-123'), false);
  assert.equal(GEMINI_FILE_NAME_REGEX.test('files/ABC-123'), false);
  assert.equal(GEMINI_FILE_NAME_REGEX.test('files/abc/../../etc'), false);
  assert.equal(GEMINI_FILE_NAME_REGEX.test('files/abc?foo=bar'), false);
  assert.equal(GEMINI_FILE_NAME_REGEX.test('files/'), false);
});

test('model ID and media MIME regexes enforce safe character bounds', () => {
  assert.equal(SAFE_MODEL_ID_REGEX.test('gemini-2.5-flash'), true);
  assert.equal(SAFE_MODEL_ID_REGEX.test('meta-llama/llama-3.3-70b-instruct:free'), true);
  assert.equal(SAFE_MODEL_ID_REGEX.test('bad\nmodel'), false);
  assert.equal(SAFE_MODEL_ID_REGEX.test('a'.repeat(129)), false);

  assert.equal(VIDEO_MIME_REGEX.test('video/mp4'), true);
  assert.equal(VIDEO_MIME_REGEX.test('video/x-matroska'), true);
  assert.equal(VIDEO_MIME_REGEX.test('video/mp4\r\nX-Injected: 1'), false);
  assert.equal(VIDEO_MIME_REGEX.test('audio/mp3'), false);

  assert.equal(MEDIA_MIME_REGEX.test('audio/mpeg'), true);
  assert.equal(MEDIA_MIME_REGEX.test('text/html'), false);
});

test('isSafeGeminiFileUri accepts official Gemini Files API URIs and rejects untrusted hosts', () => {
  assert.equal(
    isSafeGeminiFileUri('https://generativelanguage.googleapis.com/v1beta/files/abc-123'),
    true
  );
  assert.equal(
    isSafeGeminiFileUri('https://generativelanguage.googleapis.com/v1/files/abc-123'),
    true
  );
  assert.equal(
    isSafeGeminiFileUri('http://generativelanguage.googleapis.com/v1beta/files/abc-123'),
    false
  );
  assert.equal(isSafeGeminiFileUri('https://evil.example.com/v1beta/files/abc-123'), false);
  assert.equal(
    isSafeGeminiFileUri(`https://generativelanguage.googleapis.com/v1beta/files/${'a'.repeat(500)}`),
    false
  );
});

test('validateProviderEnvVarName blocks reserved platform variables and permits safe API key names', () => {
  assert.equal(validateProviderEnvVarName('GROQ_API_KEY').ok, true);
  assert.equal(validateProviderEnvVarName('OPENROUTER_API_KEY').ok, true);
  assert.equal(validateProviderEnvVarName('GEMINI_API_KEY').ok, false);
  assert.equal(validateProviderEnvVarName('GOOGLE_CLOUD_PROJECT').ok, false);
  assert.equal(validateProviderEnvVarName('AWS_SECRET_ACCESS_KEY').ok, false);
  assert.equal(validateProviderEnvVarName('lowercase_var').ok, false);
});

test('validateSafeExternalBaseUrl rejects local, private, credentialed, and non-HTTPS URLs', async () => {
  assert.equal((await validateSafeExternalBaseUrl('http://api.groq.com/openai/v1')).ok, false);
  assert.equal((await validateSafeExternalBaseUrl('https://localhost:8080/v1')).ok, false);
  assert.equal((await validateSafeExternalBaseUrl('https://127.0.0.1/v1')).ok, false);
  assert.equal((await validateSafeExternalBaseUrl('https://169.254.169.254/latest')).ok, false);
  assert.equal((await validateSafeExternalBaseUrl('https://10.0.0.5/v1')).ok, false);
  assert.equal((await validateSafeExternalBaseUrl('https://user:pass@api.groq.com/v1')).ok, false);
  assert.equal((await validateSafeExternalBaseUrl('https://metadata.google.internal/v1')).ok, false);
});

test('mapNetworkErrorStatus and extractSdkErrorPayload map timeouts to 504 and network faults to 502', () => {
  const timeoutErr = Object.assign(new Error('Request timed out'), { name: 'TimeoutError' });
  assert.equal(mapNetworkErrorStatus(timeoutErr), 504);

  const etimedoutErr = Object.assign(new Error('connect ETIMEDOUT'), {
    cause: { code: 'ETIMEDOUT' },
  });
  assert.equal(mapNetworkErrorStatus(etimedoutErr), 504);

  const connRefusedErr = Object.assign(new Error('connect ECONNREFUSED'), {
    code: 'ECONNREFUSED',
  });
  assert.equal(mapNetworkErrorStatus(connRefusedErr), 502);

  assert.equal(extractSdkErrorPayload(timeoutErr).status, 504);
  assert.equal(extractSdkErrorPayload({ status: 429, message: 'Rate limited' }).status, 429);
  assert.equal(normalizeHttpErrorStatus(200, 502), 502);
  assert.equal(normalizeHttpErrorStatus(413, 502), 413);
});

test('buildStructuredErrorPayload omits retryDelay on 400 errors, preserves it on 429, and sanitizes HTML dumps', () => {
  const badReq = buildStructuredErrorPayload(400, {
    error: { message: 'Body "name" must match /^files\\/[a-z0-9-]+$/.' },
  });
  assert.equal(badReq.error.status, 400);
  assert.equal(badReq.error.retryDelay, undefined);

  const rateLimited = buildStructuredErrorPayload(
    429,
    {
      error: {
        message: 'Quota exceeded for GenerateRequestsPerMinutePerProjectPerModel',
        details: [
          {
            '@type': 'type.googleapis.com/google.rpc.QuotaFailure',
            violations: [
              {
                quotaId: 'GenerateRequestsPerMinutePerProjectPerModel',
                quotaDimensions: { model: 'gemini-2.5-flash' },
              },
            ],
          },
          {
            '@type': 'type.googleapis.com/google.rpc.RetryInfo',
            retryDelay: '22s',
          },
        ],
      },
    },
    'gemini-2.5-flash'
  );
  assert.equal(rateLimited.error.status, 429);
  assert.equal(rateLimited.error.retryDelay, '22s');
  assert.equal(rateLimited.error.quotaId, 'GenerateRequestsPerMinutePerProjectPerModel');
  assert.equal(rateLimited.error.errorModel, 'gemini-2.5-flash');

  const htmlProxyError = buildStructuredErrorPayload(
    502,
    '<!DOCTYPE html><html><body><h1>502 Bad Gateway</h1></body></html>'
  );
  assert.equal(htmlProxyError.error.status, 502);
  assert.equal(
    htmlProxyError.error.message,
    'Upstream service returned an invalid or unreachable response.'
  );
});
