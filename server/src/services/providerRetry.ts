import { isProviderBillingExhausted } from './externalDeadline.js';

const RETRYABLE_STATUS = new Set([429, 500, 502, 503, 504]);
const RETRYABLE_UNDICI_CODES = new Set([
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_SOCKET',
  'ECONNRESET',
  'ETIMEDOUT',
  'EAI_AGAIN',
]);
const MAX_RETRIES = 2;
const BASE_DELAY_MS = 1000;

function isRetryableError(err: any): boolean {
  // Retrying cannot replenish the provider account and only delays the same
  // deterministic failure while consuming request capacity.
  if (isProviderBillingExhausted(err)) return false;
  for (let current: any = err; current; current = current.cause) {
    if (current?.name === 'AbortError' || current?.name === 'TimeoutError') return false;
  }
  const status = err?.status ?? err?.httpStatusCode;
  if (RETRYABLE_STATUS.has(Number(status))) return true;

  // Walk the error chain to inspect the underlying undici cause (TypeError: fetch failed
  // wraps a HeadersTimeoutError / BodyTimeoutError / etc. via `cause`).
  for (let current: any = err; current; current = current.cause) {
    const code = current?.code;
    if (typeof code === 'string' && RETRYABLE_UNDICI_CODES.has(code)) return true;
  }

  const msg = String(err?.message ?? '');
  return (
    msg.includes('429') ||
    msg.includes('503') ||
    msg.includes('overloaded') ||
    msg.includes('RESOURCE_EXHAUSTED') ||
    msg.includes('UNAVAILABLE') ||
    msg.includes('Rate limit') ||
    msg.includes('fetch failed') ||
    msg.includes('Headers Timeout') ||
    msg.includes('Body Timeout')
  );
}

export async function withRetry<T>(fn: () => T | Promise<T>): Promise<T> {
  let lastError: unknown;
  for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
    try {
      return await fn();
    } catch (err: any) {
      lastError = err;
      if (!isRetryableError(err) || attempt === MAX_RETRIES) throw err;

      const status = err?.status ?? err?.httpStatusCode ?? err?.code ?? err?.cause?.code;
      const msg = String(err?.message ?? '');
      const delay = BASE_DELAY_MS * Math.pow(2, attempt) + Math.random() * 500;
      console.log(
        `[provider] Retrying after ${Math.round(delay)}ms (attempt ${attempt + 1}/${MAX_RETRIES}, ${status || msg.slice(0, 80)})`,
      );
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
  }
  throw lastError;
}
