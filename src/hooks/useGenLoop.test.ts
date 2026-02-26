import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { useState, useRef } from 'react';
import { useGenLoop } from './useGenLoop';
import { makeScriptLine, makeScript } from '../test/fixtures';
import type { Script } from '../types';

vi.mock('../services/gemini', () => ({
  generateAudio: vi.fn(),
}));

// Stub globalThis.Audio with a proper constructor
class MockAudio {
  play = vi.fn();
  pause = vi.fn();
  src = '';
}
globalThis.Audio = MockAudio as any;

import { generateAudio } from '../services/gemini';
const mockGenerateAudio = generateAudio as ReturnType<typeof vi.fn>;

// Wrapper hook with full reactive state — mirrors how App.tsx uses useGenLoop
function useTestWrapper(initialScript: Script | null) {
  const [genStatus, setGenStatus] = useState<'idle' | 'running' | 'paused' | 'waiting' | 'error'>('running');
  const [script, setScript] = useState<Script | null>(initialScript);
  const [waitTimeRemaining, setWaitTimeRemaining] = useState(0);

  const scriptRef = useRef(script);
  scriptRef.current = script;
  const audioRefs = useRef<Record<string, HTMLAudioElement>>({});

  const { isProcessing, consecutiveErrors } = useGenLoop({
    stage: 'generating',
    genStatus,
    setGenStatus,
    setWaitTimeRemaining,
    isPro: false,
    ttsProvider: 'chirp',
    isAdvancedParsing: false,
    scriptRef,
    setScript,
    audioRefs,
  });

  return { script, genStatus, waitTimeRemaining, isProcessing, consecutiveErrors };
}

// Wrapper for test 3: accepts genStatus as an external prop
function useTestWrapperExternalStatus(
  initialScript: Script | null,
  genStatus: 'idle' | 'running' | 'paused' | 'waiting' | 'error'
) {
  const [script, setScript] = useState<Script | null>(initialScript);
  const scriptRef = useRef(script);
  scriptRef.current = script;
  const audioRefs = useRef<Record<string, HTMLAudioElement>>({});

  const { isProcessing } = useGenLoop({
    stage: 'generating',
    genStatus,
    setGenStatus: vi.fn(),
    setWaitTimeRemaining: vi.fn(),
    isPro: false,
    ttsProvider: 'chirp',
    isAdvancedParsing: false,
    scriptRef,
    setScript,
    audioRefs,
  });

  return { script, isProcessing };
}

describe('useGenLoop', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    mockGenerateAudio.mockReset();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('test 1: pending → generating → completed', async () => {
    const line = makeScriptLine({ id: 'line-t1', audioStatus: 'pending' });
    const script = makeScript([line]);

    const fakeUrl = 'data:audio/wav;base64,fake';
    mockGenerateAudio.mockResolvedValueOnce({ url: fakeUrl, fromCache: false });

    const { result } = renderHook(() => useTestWrapper(script));

    // Flush the generateAudio promise resolution
    await act(async () => {});

    expect(mockGenerateAudio).toHaveBeenCalledTimes(1);
    expect(result.current.script?.lines[0].audioStatus).toBe('completed');
    expect(result.current.script?.lines[0].audioUrl).toBe(fakeUrl);
  });

  it('test 2: proceeds to next line after 5s delay', async () => {
    const line1 = makeScriptLine({ id: 'line-t2a', audioStatus: 'pending' });
    const line2 = makeScriptLine({ id: 'line-t2b', audioStatus: 'pending' });
    const script = makeScript([line1, line2]);

    const fakeUrl = 'data:audio/wav;base64,fake2';
    mockGenerateAudio.mockResolvedValue({ url: fakeUrl, fromCache: false });

    const { result } = renderHook(() => useTestWrapper(script));

    // First iteration: generateAudio for line1
    await act(async () => {});
    expect(mockGenerateAudio).toHaveBeenCalledTimes(1);
    expect(result.current.script?.lines[0].audioStatus).toBe('completed');

    // Advance past the 5s delay to trigger genLoopTick → second iteration
    await act(async () => {
      vi.advanceTimersByTime(5001);
    });

    // Flush second generateAudio promise
    await act(async () => {});

    expect(mockGenerateAudio).toHaveBeenCalledTimes(2);
    expect(result.current.script?.lines[1].audioStatus).toBe('completed');
  });

  it('test 3: cancels when paused mid-flight', async () => {
    const line = makeScriptLine({ id: 'line-t3', audioStatus: 'pending' });
    const script = makeScript([line]);

    // Hold generateAudio unresolved
    let resolveAudio!: (v: { url: string; fromCache: boolean }) => void;
    const held = new Promise<{ url: string; fromCache: boolean }>(r => { resolveAudio = r; });
    mockGenerateAudio.mockReturnValueOnce(held);

    const { result, rerender } = renderHook(
      ({ genStatus }: { genStatus: 'running' | 'paused' }) =>
        useTestWrapperExternalStatus(script, genStatus),
      { initialProps: { genStatus: 'running' as 'running' | 'paused' } }
    );

    // Effect started; generateAudio is in-flight
    await act(async () => {});
    expect(mockGenerateAudio).toHaveBeenCalledTimes(1);
    expect(result.current.script?.lines[0].audioStatus).toBe('generating');

    // Pause — triggers effect cleanup (cancelled = true)
    rerender({ genStatus: 'paused' as const });

    // Now resolve the audio (after cancellation)
    await act(async () => {
      resolveAudio({ url: 'data:audio/wav;base64,late', fromCache: false });
      await vi.runAllTimersAsync();
    });

    // The line must NOT have been set to 'completed'
    expect(result.current.script?.lines[0].audioStatus).not.toBe('completed');
  });

  it('test 4: rate limit (429) → genStatus becomes waiting', async () => {
    const line = makeScriptLine({ id: 'line-t4', audioStatus: 'pending' });
    const script = makeScript([line]);

    mockGenerateAudio.mockRejectedValueOnce(new Error('429 rate limit'));

    const { result } = renderHook(() => useTestWrapper(script));

    // Flush the rejection
    await act(async () => {});

    expect(result.current.genStatus).toBe('waiting');
    expect(result.current.waitTimeRemaining).toBe(60);
    expect(result.current.script?.lines[0].audioStatus).toBe('error');
  });

  it('test 5: all lines already completed → setGenStatus idle, generateAudio never called', async () => {
    const line = makeScriptLine({ id: 'line-t5', audioStatus: 'completed' });
    const script = makeScript([line]);

    const { result } = renderHook(() => useTestWrapper(script));

    await act(async () => {});

    expect(result.current.genStatus).toBe('idle');
    expect(mockGenerateAudio).not.toHaveBeenCalled();
  });
});
