import { useState, useEffect, useRef } from 'react';
import { AppStage, Script, ScriptLine } from '../types';
import { generateAudio } from '../services/gemini';

const PARSE_DELAY_MS = 5000;
const RATE_LIMIT_WAIT_SECONDS = 60;

export interface UseGenLoopParams {
  stage: AppStage;
  genStatus: 'idle' | 'running' | 'paused' | 'waiting' | 'error';
  setGenStatus: (s: 'idle' | 'running' | 'paused' | 'waiting' | 'error') => void;
  setWaitTimeRemaining: (n: number) => void;
  isPro: boolean;
  ttsProvider: 'gemini' | 'chirp';
  isAdvancedParsing: boolean;
  scriptRef: React.MutableRefObject<Script | null>;
  setScript: React.Dispatch<React.SetStateAction<Script | null>>;
  audioRefs: React.MutableRefObject<Record<string, HTMLAudioElement>>;
}

export function useGenLoop(params: UseGenLoopParams): { isProcessing: boolean; consecutiveErrors: number } {
  const {
    stage,
    genStatus,
    setGenStatus,
    setWaitTimeRemaining,
    isPro,
    ttsProvider,
    isAdvancedParsing,
    scriptRef,
    setScript,
    audioRefs,
  } = params;

  const [isProcessing, setIsProcessing] = useState(false);
  const [consecutiveErrors, setConsecutiveErrors] = useState(0);
  const [genLoopTick, setGenLoopTick] = useState(0);

  // Keep consecutiveErrors accessible inside effect without being a dep
  const consecutiveErrorsRef = useRef(consecutiveErrors);
  consecutiveErrorsRef.current = consecutiveErrors;

  useEffect(() => {
    const currentScript = scriptRef.current;
    if (stage !== 'generating' || genStatus !== 'running' || !currentScript) return;

    const readerLines = currentScript.lines.filter(
      l => !l.isUser && (l.audioStatus === 'pending' || l.audioStatus === 'error')
    );
    if (readerLines.length === 0) {
      const allDone = currentScript.lines.every(
        l => l.isUser || l.audioStatus === 'completed' || l.audioStatus === 'removed'
      );
      if (allDone) {
        setGenStatus('idle');
      }
      return;
    }

    let cancelled = false;
    const abortController = new AbortController();

    const processNext = async () => {
      console.log('[GenLoop] Processing next batch/line...', { isPro, readerLinesCount: readerLines.length });
      try {
        if (isPro) {
          // PRO MODE: Parallel batching
          const batch = readerLines.slice(0, 3);
          console.log('[GenLoop] Pro Batch:', batch.map(b => b.id));

          setScript(prev =>
            prev
              ? {
                  ...prev,
                  lines: prev.lines.map(l =>
                    batch.find(b => b.id === l.id) ? { ...l, audioStatus: 'generating' } : l
                  ),
                }
              : null
          );

          await Promise.all(
            batch.map(async (line: ScriptLine) => {
              try {
                const { url: audioUrl } = await generateAudio(line.text, line.annotations, true, ttsProvider, isAdvancedParsing, abortController.signal);
                if (cancelled) return;

                audioRefs.current[line.id] = new Audio(audioUrl);
                setScript(prev =>
                  prev
                    ? {
                        ...prev,
                        lines: prev.lines.map(l =>
                          l.id === line.id ? { ...l, audioUrl, audioStatus: 'completed' } : l
                        ),
                      }
                    : null
                );
              } catch (err) {
                if (cancelled) return;
                setScript(prev =>
                  prev
                    ? {
                        ...prev,
                        lines: prev.lines.map(l =>
                          l.id === line.id ? { ...l, audioStatus: 'error' } : l
                        ),
                      }
                    : null
                );
                throw err;
              }
            })
          );
          if (!cancelled) setConsecutiveErrors(0);
        } else {
          // FREE MODE: Strictly Sequential
          const line = readerLines[0];
          console.log('[GenLoop] Free Line:', line.id);

          setScript(prev =>
            prev
              ? {
                  ...prev,
                  lines: prev.lines.map(l =>
                    l.id === line.id ? { ...l, audioStatus: 'generating' } : l
                  ),
                }
              : null
          );

          try {
            const { url: audioUrl, fromCache } = await generateAudio(line.text, line.annotations, isPro, ttsProvider, isAdvancedParsing, abortController.signal);
            if (cancelled) return;

            audioRefs.current[line.id] = new Audio(audioUrl);
            setScript(prev =>
              prev
                ? {
                    ...prev,
                    lines: prev.lines.map(l =>
                      l.id === line.id ? { ...l, audioUrl, audioStatus: 'completed' } : l
                    ),
                  }
                : null
            );
            if (!cancelled) setConsecutiveErrors(0);

            if (!fromCache) {
              console.log('[GenLoop] Free Line Success. Waiting 5s...');
              await new Promise<void>((resolve, reject) => {
                const id = setTimeout(resolve, PARSE_DELAY_MS);
                abortController.signal.addEventListener('abort', () => { clearTimeout(id); reject(new Error('Canceled')); }, { once: true });
              });
            } else {
              console.log('[GenLoop] Free Line Success (cache hit). Skipping delay.');
            }
          } catch (err: any) {
            if (cancelled) return;

            const isRateLimit =
              err.message?.includes('429') ||
              err.message?.includes('quota') ||
              err.message?.includes('Rate limit exceeded');
            console.warn('[GenLoop] Free Line Error:', { isRateLimit, message: err.message });

            setScript(prev =>
              prev
                ? {
                    ...prev,
                    lines: prev.lines.map(l =>
                      l.id === line.id ? { ...l, audioStatus: 'error' } : l
                    ),
                  }
                : null
            );

            if (isRateLimit) {
              setConsecutiveErrors(prev => prev + 1);
              setGenStatus('waiting');
              setWaitTimeRemaining(RATE_LIMIT_WAIT_SECONDS);
            } else {
              setConsecutiveErrors(0);
              setGenStatus('paused');
            }
          }
        }
      } catch (err) {
        console.error('[GenLoop] Error:', err);
        if (!cancelled) setGenStatus('paused');
      } finally {
        console.log('[GenLoop] Iteration finished.');
        if (!cancelled) {
          setIsProcessing(false);
          setGenLoopTick(t => t + 1);
        }
      }
    };

    setIsProcessing(true);
    processNext().catch(err => {
      console.error('Fatal generation loop error:', err);
      if (!cancelled) {
        setGenStatus('paused');
        setIsProcessing(false);
      }
    });

    return () => {
      cancelled = true;
      abortController.abort();
      setIsProcessing(false);
    };
  }, [stage, genStatus, isPro, genLoopTick]); // eslint-disable-line react-hooks/exhaustive-deps

  return { isProcessing, consecutiveErrors };
}
