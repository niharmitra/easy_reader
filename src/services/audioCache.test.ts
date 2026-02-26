import { describe, it, expect, beforeEach, vi } from 'vitest';
import { ScriptAnnotation } from '../types';

// Mock navigator.storage so AudioCache.init() is a no-op in jsdom
Object.defineProperty(globalThis.navigator, 'storage', {
  value: { getDirectory: undefined },
  configurable: true,
});

// Import after mocking navigator.storage
import { audioCache } from './audioCache';

const ann = (type: 'pause' | 'tone', value: string, position: 'before' | 'after' | 'inline' = 'before'): ScriptAnnotation => ({
  id: 'ignored-id',
  type,
  value,
  position,
});

describe('audioCache.buildCacheKey', () => {
  it('same text + same settings → same key (cache hit)', async () => {
    const key1 = await audioCache.buildCacheKey('Hello world', [], 'chirp', false);
    const key2 = await audioCache.buildCacheKey('Hello world', [], 'chirp', false);
    expect(key1).toBe(key2);
  });

  it('different text → different key (cache miss)', async () => {
    const key1 = await audioCache.buildCacheKey('Hello', [], 'chirp', false);
    const key2 = await audioCache.buildCacheKey('Hello?', [], 'chirp', false);
    expect(key1).not.toBe(key2);
  });

  it('different ttsProvider → different key (cache miss)', async () => {
    const key1 = await audioCache.buildCacheKey('Hello world', [], 'chirp', false);
    const key2 = await audioCache.buildCacheKey('Hello world', [], 'gemini', false);
    expect(key1).not.toBe(key2);
  });

  it('different isAdvancedParsing → different key (cache miss)', async () => {
    const key1 = await audioCache.buildCacheKey('Hello world', [], 'chirp', false);
    const key2 = await audioCache.buildCacheKey('Hello world', [], 'chirp', true);
    expect(key1).not.toBe(key2);
  });

  it('different annotation values → different key (cache miss)', async () => {
    const key1 = await audioCache.buildCacheKey('Hello world', [ann('tone', 'happy')], 'chirp', true);
    const key2 = await audioCache.buildCacheKey('Hello world', [ann('tone', 'sad')], 'chirp', true);
    expect(key1).not.toBe(key2);
  });

  it('annotation id is ignored — same annotation content, different ids → same key', async () => {
    const anns1: ScriptAnnotation[] = [{ id: 'uuid-aaa', type: 'pause', value: '0.5s', position: 'before' }];
    const anns2: ScriptAnnotation[] = [{ id: 'uuid-bbb', type: 'pause', value: '0.5s', position: 'before' }];
    const key1 = await audioCache.buildCacheKey('Hello world', anns1, 'chirp', false);
    const key2 = await audioCache.buildCacheKey('Hello world', anns2, 'chirp', false);
    expect(key1).toBe(key2);
  });

  it('same text from different scripts → same key (cross-script cache hit)', async () => {
    // Simulate the same line text appearing in two different scripts
    const keyScript1 = await audioCache.buildCacheKey('To be or not to be.', [], 'chirp', false);
    const keyScript2 = await audioCache.buildCacheKey('To be or not to be.', [], 'chirp', false);
    expect(keyScript1).toBe(keyScript2);
  });

  it('returns a 64-character hex string (SHA-256)', async () => {
    const key = await audioCache.buildCacheKey('Hello', [], 'chirp', false);
    expect(key).toMatch(/^[0-9a-f]{64}$/);
  });
});
