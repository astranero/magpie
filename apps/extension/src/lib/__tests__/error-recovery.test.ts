import { describe, it, expect } from 'vitest';
import { diagnoseError } from '../error-recovery';

describe('diagnoseError', () => {
  it('sends missing-config to Settings, never retry', () => {
    for (const raw of [
      'Custom endpoint missing.',
      'Configure an OpenAI-compatible API endpoint in Settings.',
      'Built-in Gemini removed. Configure an OpenAI-compatible API endpoint in Settings.',
    ]) {
      expect(diagnoseError(raw).action).toBe('settings');
    }
  });

  it('routes a rejected key to Settings, because retry resends the same key', () => {
    for (const raw of [
      'Provider rejected the API key (401): invalid token',
      'Error: 401 Unauthorized',
      'invalid_api_key: the key is wrong',
    ]) {
      const d = diagnoseError(raw);
      expect(d.action).toBe('settings');
    }
  });

  it('routes expired Copilot sign-in to Settings', () => {
    expect(diagnoseError('Copilot SSO: token refresh failed — sign in again in Settings.').action).toBe('settings');
  });

  it('routes Copilot SSO 401 token exchange failures to Sign in again, not Fix the key', () => {
    const d1 = diagnoseError('Copilot SSO: Copilot token exchange failed (401): Unauthorized — sign in again in Settings.');
    expect(d1.action).toBe('settings');
    expect(d1.title).toBe('Your Copilot sign-in expired.');
    expect(d1.actionLabel).toBe('Sign in again');

    const d2 = diagnoseError('Copilot SSO: Copilot token exchange failed (401): bad token');
    expect(d2.action).toBe('settings');
    expect(d2.actionLabel).toBe('Sign in again');
  });

  it('treats a rate limit as retryable', () => {
    for (const raw of [
      'Provider rate-limited the request (429)',
      'Error: 429 too many requests',
    ]) {
      expect(diagnoseError(raw).action).toBe('retry');
    }
  });

  it('names an unavailable model and sends it to Settings', () => {
    for (const raw of [
      'The model `gpt-9` does not exist',
      'model not found',
      'unknown model: foo',
    ]) {
      expect(diagnoseError(raw).action).toBe('settings');
    }
  });

  it('treats a bare fetch failure as retryable and mentions the endpoint', () => {
    const d = diagnoseError('TypeError: Failed to fetch');
    expect(d.action).toBe('retry');
    expect(d.title.toLowerCase()).toContain('reach');
  });

  it('classifies a timeout as retryable', () => {
    expect(diagnoseError('Request timed out after 60s').action).toBe('retry');
  });

  it('classifies a 5xx as retryable', () => {
    expect(diagnoseError('Provider is having trouble (503)').action).toBe('retry');
  });

  it('does not offer retry for a user cancel', () => {
    expect(diagnoseError('AbortError: The operation was aborted').action).toBe('none');
    expect(diagnoseError('Cancelled').action).toBe('none');
  });

  it('names an image-input failure and routes to a vision model', () => {
    for (const raw of [
      "This model does not support image input.",
      'Vision is not supported by this model',
      "400: modality 'image' not supported",
      'Unsupported media type (415)',
      'image_url is not accepted by model gpt-4-text',
    ]) {
      const d = diagnoseError(raw);
      expect(d.action, raw).toBe('settings');
      expect(d.actionLabel, raw).toMatch(/vision/i);
    }
  });

  it('does not misclassify unavailable vision models, transient 5xx/network/timeout errors, or non-status 415 numbers as vision errors', () => {
    const unavailable = diagnoseError("The model 'gpt-4-vision-preview' does not exist");
    expect(unavailable.action).toBe('settings');
    expect(unavailable.title).toBe('That model is not available.');
    expect(unavailable.actionLabel).toBe('Pick a model');

    const invalidModel = diagnoseError("Invalid model 'gpt-4-vision-preview'");
    expect(invalidModel.action).toBe('settings');
    expect(invalidModel.title).toBe('That model is not available.');

    const outage = diagnoseError('503 Service Unavailable for llama-3.2-vision');
    expect(outage.action).toBe('retry');
    expect(outage.title).toBe('The provider is having trouble.');

    const timeout = diagnoseError('Request timed out for multimodal endpoint');
    expect(timeout.action).toBe('retry');
    expect(timeout.title).toBe('The request timed out.');

    const net = diagnoseError('Failed to fetch https://api.example.com/vision');
    expect(net.action).toBe('retry');
    expect(net.title.toLowerCase()).toContain('reach');

    const traceId = diagnoseError('Request failed with trace 14159 on port 4150');
    expect(traceId.action).toBe('retry');
    expect(traceId.title).toBe('That request failed.');
  });

  it('falls through to retry for anything unrecognised', () => {
    const d = diagnoseError('some brand new error nobody has seen');
    expect(d.action).toBe('retry');
  });

  it('is empty-safe', () => {
    const d = diagnoseError('');
    expect(d.action).toBe('retry');
    expect(d.detail).toBeTruthy();
  });

  it('always keeps the raw detail so nothing is hidden from the user', () => {
    const raw = 'Provider rejected the API key (401): key ends in ...9f2';
    expect(diagnoseError(raw).detail).toBe(raw);
  });

  it('gives every diagnosis a label exactly when it has an action', () => {
    for (const raw of ['401', '429', 'Failed to fetch', 'endpoint missing', 'Cancelled', 'weird']) {
      const d = diagnoseError(raw);
      if (d.action === 'none') expect(d.actionLabel).toBeNull();
      else expect(d.actionLabel).toBeTruthy();
    }
  });

  it('prefers the auth verdict over the generic tail when both could match', () => {
    // "401 … failed" contains 'failed', which the fallthrough would call retry.
    // Auth must win: retrying an unauthorized call is pointless.
    expect(diagnoseError('Request failed: 401 unauthorized').action).toBe('settings');
  });
});
