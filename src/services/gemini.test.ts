import { describe, it, expect, vi } from 'vitest';

vi.mock('@google/genai', () => ({
  GoogleGenAI: class {
    constructor() {}
  },
}));

import { parseRetryDelay } from './gemini';

function make429Error(retryDelay?: string): Error {
  const details: any[] = [
    { '@type': 'type.googleapis.com/google.rpc.QuotaFailure' },
  ];
  if (retryDelay !== undefined) {
    details.push({
      '@type': 'type.googleapis.com/google.rpc.RetryInfo',
      retryDelay,
    });
  }
  return new Error(JSON.stringify({ error: { code: 429, details } }));
}

describe('parseRetryDelay', () => {
  it('returns correct ms for whole-second retryDelay', () => {
    expect(parseRetryDelay(make429Error('36s'))).toBe(36 * 1000 + 1000);
  });

  it('handles fractional seconds', () => {
    // Math.ceil(36257.660603) + 1000 = 36258 + 1000 = 37258
    expect(parseRetryDelay(make429Error('36.257660603s'))).toBe(37258);
  });

  it('returns null when details array has no RetryInfo entry', () => {
    expect(parseRetryDelay(make429Error())).toBeNull();
  });

  it('returns null when error has no details array', () => {
    const err = new Error(JSON.stringify({ error: { code: 429 } }));
    expect(parseRetryDelay(err)).toBeNull();
  });

  it('returns null for non-JSON error messages', () => {
    expect(parseRetryDelay(new Error('Rate limit exceeded'))).toBeNull();
  });

  it('returns null for null input', () => {
    expect(parseRetryDelay(null)).toBeNull();
  });

  it('returns null for undefined input', () => {
    expect(parseRetryDelay(undefined)).toBeNull();
  });
});
