// ─────────────────────────────────────────────
// Turning an error string into a next step
// ─────────────────────────────────────────────
// Classifies a provider/network error string into a user-actionable Diagnosis.
// Pure and string-only: no DOM, no chrome APIs.

/** What the user can do about it. The UI maps each to a button. */
export type RecoveryAction = 'settings' | 'retry' | 'none';

export interface Diagnosis {
  /** One short line naming what went wrong. */
  title: string;
  /** The offered recovery. */
  action: RecoveryAction;
  /** Label for the action button, or null when action is 'none'. */
  actionLabel: string | null;
  /** The original message, kept so the user can see the raw detail. */
  detail: string;
}

interface ErrorRule {
  match: (s: string) => boolean;
  title: string;
  action: RecoveryAction;
  actionLabel: string | null;
}

const has = (s: string, ...needles: string[]) => needles.some(n => s.includes(n));

const settingsRule = (match: (s: string) => boolean, title: string, actionLabel = 'Open Settings'): ErrorRule =>
  ({ match, title, action: 'settings', actionLabel });

const retryRule = (match: (s: string) => boolean, title: string): ErrorRule =>
  ({ match, title, action: 'retry', actionLabel: 'Retry' });

const VISION_REJECTION = [
  'not support', 'unsupported', 'cannot', "can't", 'invalid',
  'unable', 'not accepted', 'disabled',
];
const HTTP_415_RE = /\b415\b/;

const isVisionError = (s: string): boolean =>
  (has(s, 'vision', 'multimodal', 'modalit', 'image') &&
    (has(s, ...VISION_REJECTION) || HTTP_415_RE.test(s))) ||
  has(s, 'image_url', 'unsupported media type') ||
  HTTP_415_RE.test(s);

const isUnavailableModelError = (s: string): boolean =>
  (has(s, 'model') && has(s, 'not found', 'does not exist', 'no such', 'unavailable', 'decommission', 'invalid model')) ||
  has(s, 'unknown model');

/**
 * Ordered classification rules: most specific and actionable causes first.
 */
const ERROR_RULES: readonly ErrorRule[] = [
  {
    match: s => has(s, 'abort') || has(s, 'cancel'),
    title: 'Stopped.',
    action: 'none',
    actionLabel: null,
  },
  settingsRule(
    s => has(s, 'endpoint missing', 'no endpoint', 'configure an openai', 'built-in gemini removed'),
    'No AI provider is set up yet.',
    'Set up a provider',
  ),
  settingsRule(
    s => has(s, 'api key', 'apikey') && has(s, 'missing', 'not set', 'no api key'),
    'No API key is set.',
    'Add your key',
  ),
  settingsRule(
    s => has(s, 'copilot sso', 'sign in again'),
    'Your Copilot sign-in expired.',
    'Sign in again',
  ),
  settingsRule(
    s => has(s, '401', 'unauthor', 'rejected the api key', 'invalid api key', 'invalid_api_key'),
    'The provider rejected your API key.',
    'Fix the key',
  ),
  settingsRule(
    s => has(s, '402', 'needs credits', 'insufficient', 'quota', 'billing', 'payment required'),
    'The provider needs credits or has hit a quota.',
  ),
  retryRule(
    s => has(s, '429', 'rate-limit', 'rate limit', 'too many requests'),
    'The provider rate-limited the request.',
  ),
  settingsRule(isUnavailableModelError, 'That model is not available.', 'Pick a model'),
  retryRule(
    s => has(s, 'failed to fetch', 'networkerror', 'load failed', 'err_', 'econnrefused', 'enotfound', 'dns', 'cors'),
    'Could not reach the provider — check your connection or the endpoint URL in Settings.',
  ),
  retryRule(
    s => has(s, 'timed out', 'timeout', 'etimedout', 'deadline'),
    'The request timed out.',
  ),
  retryRule(
    s => has(s, '500', '502', '503', '504', 'having trouble', 'internal error', 'bad gateway', 'service unavailable'),
    'The provider is having trouble.',
  ),
  settingsRule(isVisionError, "This model can't read images.", 'Pick a vision model'),
];

/**
 * Classify an error message into a recovery.
 */
export function diagnoseError(raw: string | null | undefined): Diagnosis {
  const detail = (raw || '').trim() || 'Something went wrong.';
  const s = detail.toLowerCase();
  const matched = ERROR_RULES.find(rule => rule.match(s));
  if (matched) {
    return { title: matched.title, action: matched.action, actionLabel: matched.actionLabel, detail };
  }
  return { title: 'That request failed.', action: 'retry', actionLabel: 'Retry', detail };
}
