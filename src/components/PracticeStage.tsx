/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useState, useCallback, useRef, useEffect } from 'react';
import { motion } from 'motion/react';
import {
  User,
  Play,
  Pause,
  Mic,
  ChevronRight,
  RotateCcw,
  AlertCircle
} from 'lucide-react';
import Markdown from 'react-markdown';
import { GoogleGenAI, LiveServerMessage, Modality, Type } from "@google/genai";

import { Script, ScriptLine, LiveSession } from '../types';
import { cn } from '../utils/cn';

// SpeechRecognition types (not in standard TypeScript DOM lib)
interface SpeechRecognitionEvent extends Event {
  resultIndex: number;
  results: SpeechRecognitionResultList;
}
interface SpeechRecognitionErrorEvent extends Event {
  error: string;
}
interface SpeechRecognition extends EventTarget {
  continuous: boolean;
  interimResults: boolean;
  lang: string;
  onresult: ((event: SpeechRecognitionEvent) => void) | null;
  onerror: ((event: SpeechRecognitionErrorEvent) => void) | null;
  onend: (() => void) | null;
  start(): void;
  stop(): void;
}

function downsampleTo16k(buffer: Float32Array, inputRate: number): Float32Array {
  if (inputRate === 16000) return buffer;
  const ratio = inputRate / 16000;
  const length = Math.ceil(buffer.length / ratio);
  const out = new Float32Array(length);
  for (let i = 0; i < length; i++) {
    const src = i * ratio;
    const lo = Math.floor(src);
    const hi = Math.min(lo + 1, buffer.length - 1);
    out[i] = buffer[lo] * (1 - (src - lo)) + buffer[hi] * (src - lo);
  }
  return out;
}

interface PracticeStageProps {
  script: Script;
  userRole: string;
  lineDetectionMode: 'local' | 'ai';
  audioRefs: React.RefObject<Record<string, HTMLAudioElement>>;
  onNewScript: () => void;
}

export default function PracticeStage({
  script,
  userRole,
  lineDetectionMode,
  audioRefs,
  onNewScript,
}: PracticeStageProps) {
  const [currentLineIndex, setCurrentLineIndex] = useState(-1);
  const [isPracticing, setIsPracticing] = useState(false);
  const [isListening, setIsListening] = useState(false);
  const [practiceError, setPracticeError] = useState<string | null>(null);
  const [highlightedWordIndex, setHighlightedWordIndex] = useState(-1);
  const [lineProgress, setLineProgress] = useState(0);

  const scrollContainerRef = useRef<HTMLDivElement>(null);
  const liveSessionRef = useRef<LiveSession | null>(null);
  const pendingMicStreamRef = useRef<MediaStream | null>(null);
  const currentLineIndexRef = useRef(-1);
  const recognitionRef = useRef<SpeechRecognition | null>(null);
  const audioRafRef = useRef<number | null>(null);
  const matchedWordCountRef = useRef(0);

  // Keep ref in sync with state
  useEffect(() => {
    currentLineIndexRef.current = currentLineIndex;
  }, [currentLineIndex]);

  // Reset progress and word highlight on line change
  useEffect(() => {
    setLineProgress(0);
    setHighlightedWordIndex(-1);
  }, [currentLineIndex]);

  // Auto-scroll active line into view
  useEffect(() => {
    if (currentLineIndex < 0 || !scrollContainerRef.current) return;
    const container = scrollContainerRef.current;
    const el = container.querySelector(`[data-line-index="${currentLineIndex}"]`) as HTMLElement | null;
    if (!el) return;
    const containerBottom = container.getBoundingClientRect().bottom;
    const elBottom = el.getBoundingClientRect().bottom;
    if (elBottom > containerBottom - container.clientHeight * 0.2) {
      el.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }
  }, [currentLineIndex]);

  // Prompt mic permission immediately on mount (all modes)
  useEffect(() => {
    navigator.mediaDevices.getUserMedia({ audio: true })
      .then(stream => {
        if (lineDetectionMode === 'local') {
          stream.getTracks().forEach(t => t.stop()); // just triggering dialog
        }
        // AI mode stream is stored by the effect below
      })
      .catch(err => {
        console.error("Microphone access failed:", err);
        setPracticeError("Microphone access denied. Please allow microphone access and try again.");
      });
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  // Pre-request and hold mic stream for AI mode reuse
  useEffect(() => {
    if (lineDetectionMode !== 'ai') return;
    navigator.mediaDevices.getUserMedia({ audio: true })
      .then(stream => { pendingMicStreamRef.current = stream; })
      .catch(() => { /* already reported by the effect above */ });
    return () => {
      if (pendingMicStreamRef.current) {
        pendingMicStreamRef.current.getTracks().forEach(t => t.stop());
        pendingMicStreamRef.current = null;
      }
    };
  }, [lineDetectionMode]);

  // Unmount cleanup
  useEffect(() => {
    return () => {
      if (audioRafRef.current !== null) {
        cancelAnimationFrame(audioRafRef.current);
        audioRafRef.current = null;
      }
      Object.values(audioRefs.current).forEach(a => {
        a.pause();
        a.onended = null;
      });
      if (recognitionRef.current) {
        recognitionRef.current.onend = null;
        recognitionRef.current.stop();
        recognitionRef.current = null;
      }
      if (liveSessionRef.current) {
        const { session, audioContext, stream, processor } = liveSessionRef.current;
        session.close();
        stream.getTracks().forEach((t: any) => t.stop());
        processor.disconnect();
        audioContext.close();
        liveSessionRef.current = null;
      }
      if (pendingMicStreamRef.current) {
        pendingMicStreamRef.current.getTracks().forEach(t => t.stop());
        pendingMicStreamRef.current = null;
      }
    };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const stopLocalListening = () => {
    if (recognitionRef.current) {
      recognitionRef.current.onend = null;
      recognitionRef.current.stop();
      recognitionRef.current = null;
    }
    setHighlightedWordIndex(-1);
  };

  const stopListening = useCallback(() => {
    setIsListening(false);
    stopLocalListening();
    if (liveSessionRef.current) {
      const { session, audioContext, stream, processor } = liveSessionRef.current;
      session.close();
      stream.getTracks().forEach((t: any) => t.stop());
      processor.disconnect();
      audioContext.close();
      liveSessionRef.current = null;
    }
    if (pendingMicStreamRef.current) {
      pendingMicStreamRef.current.getTracks().forEach(t => t.stop());
      pendingMicStreamRef.current = null;
    }
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const handleLineCompleted = useCallback(() => {
    stopListening();

    const nextIndex = currentLineIndexRef.current + 1;
    if (nextIndex < script.lines.length) {
      currentLineIndexRef.current = nextIndex;
      setCurrentLineIndex(nextIndex);
      if (!script.lines[nextIndex].isUser) {
        playLine(nextIndex);
      } else {
        startListening();
      }
    } else {
      currentLineIndexRef.current = -1;
      setCurrentLineIndex(-1);
      setIsPracticing(false);
    }
  }, [script]); // eslint-disable-line react-hooks/exhaustive-deps

  const playLine = useCallback((index: number) => {
    const line = script.lines[index];
    const audio = audioRefs.current[line.id];
    if (!audio) return;

    // Cancel any existing rAF loop and reset progress
    if (audioRafRef.current !== null) {
      cancelAnimationFrame(audioRafRef.current);
      audioRafRef.current = null;
    }
    setLineProgress(0);

    audio.currentTime = 0;
    audio.onended = () => {
      if (audioRafRef.current !== null) {
        cancelAnimationFrame(audioRafRef.current);
        audioRafRef.current = null;
      }
      setLineProgress(1);

      const nextIndex = index + 1;
      if (nextIndex < script.lines.length) {
        currentLineIndexRef.current = nextIndex;
        setCurrentLineIndex(nextIndex);
        if (script.lines[nextIndex].isUser) {
          startListening();
        } else {
          playLine(nextIndex);
        }
      } else {
        currentLineIndexRef.current = -1;
        setCurrentLineIndex(-1);
        setIsPracticing(false);
      }
    };
    audio.onerror = (e) => {
      console.error("Audio playback error:", e);
      setPracticeError("Audio playback failed. Skipping to next line.");
      setTimeout(() => setPracticeError(null), 3000);
      audio.onended?.(new Event('ended') as any);
    };
    audio.play().then(() => {
      const tick = () => {
        if (audio.duration > 0) setLineProgress(audio.currentTime / audio.duration);
        audioRafRef.current = requestAnimationFrame(tick);
      };
      audioRafRef.current = requestAnimationFrame(tick);
    }).catch(err => {
      if (err.name === 'AbortError') return;
      console.error("Playback failed:", err);
      setPracticeError("Could not play audio. Skipping to next line.");
      setTimeout(() => setPracticeError(null), 3000);
    });
  }, [script, audioRefs]); // eslint-disable-line react-hooks/exhaustive-deps

  const startLocalListening = useCallback(() => {
    const SpeechRecognitionImpl =
      (window as any).SpeechRecognition || (window as any).webkitSpeechRecognition;
    if (!SpeechRecognitionImpl) {
      setPracticeError("Speech recognition is not supported in this browser. Switch to AI mode.");
      return;
    }
    const line = script.lines[currentLineIndexRef.current];
    if (!line) return;

    const words = line.text.split(/\s+/).filter(Boolean);
    const recognition = new SpeechRecognitionImpl() as SpeechRecognition;
    recognition.continuous = true;
    recognition.interimResults = true;
    recognition.lang = 'en-US';
    recognitionRef.current = recognition;

    setIsListening(true);
    setHighlightedWordIndex(-1);
    setPracticeError(null);

    let finalTranscript = '';
    let completed = false;
    matchedWordCountRef.current = 0;

    recognition.onresult = (event: SpeechRecognitionEvent) => {
      let newFinalText = '';
      let interimText = '';
      for (let i = event.resultIndex; i < event.results.length; i++) {
        if (event.results[i].isFinal) {
          newFinalText += event.results[i][0].transcript + ' ';
        } else {
          interimText += event.results[i][0].transcript;
        }
      }
      finalTranscript += newFinalText;

      // Build candidate: confirmed finals + current interim guess
      const candidateWords = (finalTranscript + interimText).toLowerCase().split(/\s+/).filter(Boolean);

      // Start from last confirmed position (incremental scan)
      let matchedCount = matchedWordCountRef.current;
      let transcriptIdx = 0;
      for (let i = matchedCount; i < words.length && transcriptIdx < candidateWords.length; i++) {
        const lineWord = words[i].toLowerCase().replace(/[^a-z0-9]/g, '');
        for (let j = transcriptIdx; j < candidateWords.length; j++) {
          const tWord = candidateWords[j].replace(/[^a-z0-9]/g, '');
          if (tWord === lineWord || tWord.startsWith(lineWord) || lineWord.startsWith(tWord)) {
            matchedCount = i + 1;
            transcriptIdx = j + 1;
            break;
          }
        }
      }

      // Commit matched count only on final results (prevents regression from interim noise)
      if (newFinalText) matchedWordCountRef.current = matchedCount;

      setHighlightedWordIndex(matchedCount - 1);

      if (!completed && words.length > 0 && matchedCount / words.length >= 0.8) {
        completed = true;
        handleLineCompleted();
      }
    };

    recognition.onerror = (event: SpeechRecognitionErrorEvent) => {
      console.error("Speech recognition error:", event.error);
      if (event.error === 'not-allowed') {
        setPracticeError("Microphone access was denied. Please progress lines manually.");
        setIsListening(false);
      } else if (event.error !== 'no-speech' && event.error !== 'aborted') {
        setPracticeError(`Speech recognition error: ${event.error}`);
        setIsListening(false);
      }
    };

    recognition.onend = () => {
      // Restart automatically if still active (recognition stops on silence)
      if (recognitionRef.current) {
        try { recognitionRef.current.start(); } catch { /* already stopped */ }
      }
    };

    recognition.start();
  }, [script, handleLineCompleted]);

  const startAIListening = useCallback(async () => {
    if (currentLineIndexRef.current === -1) return;
    setIsListening(true);
    setPracticeError(null);

    const apiKey = process.env.GEMINI_API_KEY;
    if (!apiKey) {
      console.error("API Key missing");
      setIsListening(false);
      setPracticeError("API key not configured.");
      return;
    }

    const ai = new GoogleGenAI({ apiKey });
    const targetLine = script.lines[currentLineIndexRef.current];

    try {
      const session = await ai.live.connect({
        model: "gemini-2.5-flash-native-audio-preview-09-2025",
        config: {
          responseModalities: [Modality.AUDIO],
          systemInstruction: `You are a script supervisor. Listen to the user perform their line: "${targetLine.text}".
          The user might make slight deviations. When you are confident they have finished saying this line,
          call the 'line_completed' function. Do not speak yourself.`,
          tools: [{
            functionDeclarations: [{
              name: "line_completed",
              parameters: {
                type: Type.OBJECT,
                properties: {
                  confidence: { type: Type.NUMBER, description: "Confidence score from 0 to 1" }
                },
                required: ["confidence"]
              }
            }]
          }]
        },
        callbacks: {
          onopen: () => {
            (async () => {
              try {
                const stream = pendingMicStreamRef.current
                  ?? await navigator.mediaDevices.getUserMedia({ audio: true });
                pendingMicStreamRef.current = null;
                const audioContext = new AudioContext();
                const source = audioContext.createMediaStreamSource(stream);
                // TODO: Replace createScriptProcessor (deprecated) with AudioWorkletNode
                const processor = audioContext.createScriptProcessor(4096, 1, 1);

                processor.onaudioprocess = (e) => {
                  const raw = e.inputBuffer.getChannelData(0);
                  const inputData = downsampleTo16k(raw, audioContext.sampleRate);
                  const pcm16 = new Int16Array(inputData.length);
                  for (let i = 0; i < inputData.length; i++) {
                    pcm16[i] = Math.max(-1, Math.min(1, inputData[i])) * 0x7FFF;
                  }
                  const base64Data = btoa(String.fromCharCode(...new Uint8Array(pcm16.buffer)));
                  session.sendRealtimeInput({ media: { data: base64Data, mimeType: 'audio/pcm;rate=16000' } });
                };

                source.connect(processor);
                processor.connect(audioContext.destination);
                liveSessionRef.current = { session, audioContext, stream, processor };
              } catch (err) {
                console.error("Microphone access failed:", err);
                setIsListening(false);
                setPracticeError("Microphone access denied. Please allow microphone access and try again.");
              }
            })();
          },
          onmessage: async (message: LiveServerMessage) => {
            if (message.toolCall?.functionCalls) {
              for (const fc of message.toolCall.functionCalls) {
                if (fc.name === 'line_completed') {
                  handleLineCompleted();
                }
              }
            }
          }
        }
      });
    } catch (error: any) {
      console.error("Live API error:", error);
      setIsListening(false);
      setPracticeError(`Live API connection failed: ${error.message || 'Unknown error'}`);
    }
  }, [script, handleLineCompleted]);

  const startListening = useCallback(() => {
    if (lineDetectionMode === 'local') {
      startLocalListening();
    } else {
      startAIListening();
    }
  }, [lineDetectionMode, startLocalListening, startAIListening]);

  const startPractice = useCallback(() => {
    const startIndex = currentLineIndex >= 0 ? currentLineIndex : 0;
    if (startIndex === 0) {
      setCurrentLineIndex(0);
      currentLineIndexRef.current = 0;
    }
    setIsPracticing(true);
    if (!script.lines[startIndex].isUser) {
      playLine(startIndex);
    } else {
      startListening();
    }
  }, [currentLineIndex, script, playLine, startListening]);

  const pausePractice = useCallback(() => {
    stopListening();
    if (audioRafRef.current !== null) {
      cancelAnimationFrame(audioRafRef.current);
      audioRafRef.current = null;
    }
    Object.values(audioRefs.current).forEach(audio => {
      audio.pause();
      audio.onended = null;
    });
    setIsPracticing(false);
  }, [stopListening, audioRefs]);

  const jumpToLine = useCallback((index: number) => {
    stopListening();
    if (audioRafRef.current !== null) {
      cancelAnimationFrame(audioRafRef.current);
      audioRafRef.current = null;
    }
    setLineProgress(0);
    Object.values(audioRefs.current).forEach(audio => {
      audio.pause();
      audio.currentTime = 0;
    });
    currentLineIndexRef.current = index;
    setCurrentLineIndex(index);
    setIsPracticing(true);
    if (!script.lines[index].isUser) {
      playLine(index);
    } else {
      startListening();
    }
  }, [script, stopListening, audioRefs, playLine, startListening]);

  const startOver = useCallback(() => {
    stopListening();
    if (audioRafRef.current !== null) {
      cancelAnimationFrame(audioRafRef.current);
      audioRafRef.current = null;
    }
    Object.values(audioRefs.current).forEach(a => { a.pause(); a.onended = null; });
    currentLineIndexRef.current = 0;
    setCurrentLineIndex(0);
    setIsPracticing(true);
    if (!script.lines[0].isUser) {
      playLine(0);
    } else {
      startListening();
    }
  }, [stopListening, audioRefs, script, playLine, startListening]);

  return (
    <div className="max-w-4xl mx-auto h-[calc(100vh-12rem)] flex flex-col gap-8">
      <div className="flex items-center justify-between shrink-0">
        <div className="flex items-center gap-4">
          <div className="bg-white border border-zinc-200 px-4 py-2 rounded-2xl flex items-center gap-2">
            <User className="w-4 h-4 text-zinc-400" />
            <span className="text-sm font-bold text-zinc-900">{userRole}</span>
          </div>
          <h2 className="text-xl font-bold text-zinc-900">{script.title}</h2>
          {isListening && (
            <div className="flex items-center gap-2 px-3 py-1.5 bg-red-50 border border-red-200 rounded-xl">
              <Mic className="w-3.5 h-3.5 text-red-500" />
              <span className="text-xs font-medium text-red-600">Listening...</span>
            </div>
          )}
        </div>
        <div className="flex items-center gap-2">
          <button
            onClick={handleLineCompleted}
            disabled={!isListening}
            className="p-3 bg-white border border-zinc-200 rounded-2xl hover:bg-zinc-50 text-zinc-600 disabled:opacity-30"
            title="Manual Next"
          >
            <ChevronRight className="w-5 h-5" />
          </button>
          {isPracticing && (
            <button
              onClick={startOver}
              className="p-3 bg-white border border-zinc-200 rounded-2xl hover:bg-zinc-50 text-zinc-600"
              title="Restart"
            >
              <RotateCcw className="w-5 h-5" />
            </button>
          )}
          <button
            onClick={onNewScript}
            className="flex items-center gap-2 px-4 py-3 bg-white border border-zinc-200 rounded-2xl hover:bg-zinc-50 text-zinc-600 text-sm font-medium"
          >
            New Script
          </button>
          {isPracticing ? (
            <button
              onClick={pausePractice}
              className="bg-zinc-900 text-white px-8 py-3 rounded-2xl font-bold hover:bg-zinc-800 flex items-center gap-2"
            >
              <Pause className="w-4 h-4 fill-current" /> Pause
            </button>
          ) : (
            <button
              onClick={startPractice}
              className="bg-zinc-900 text-white px-8 py-3 rounded-2xl font-bold hover:bg-zinc-800 flex items-center gap-2"
            >
              <Play className="w-4 h-4 fill-current" />
              {currentLineIndex >= 0 ? 'Resume' : 'Start Run'}
            </button>
          )}
        </div>
      </div>

      {practiceError && (
        <div className="flex items-center gap-3 px-4 py-3 bg-red-50 border border-red-200 rounded-xl text-red-800 text-sm">
          <AlertCircle className="w-4 h-4 flex-shrink-0" />
          <span>{practiceError}</span>
        </div>
      )}

      <div className="flex-1 bg-white border border-zinc-200 rounded-[40px] overflow-hidden shadow-sm flex flex-col">
        <div ref={scrollContainerRef} className="flex-1 overflow-y-auto px-12 pt-12 pb-4 space-y-12 scroll-smooth">
          {script.lines.map((line, i) => {
            const isActive = i === currentLineIndex;
            const isPast = i < currentLineIndex && currentLineIndex !== -1;

            const lineWords = line.text.split(/\s+/).filter(Boolean);
            const showWordHighlight = isActive && line.isUser && lineDetectionMode === 'local' && isListening;

            const totalWords = lineWords.length;
            const progressFraction = isActive
              ? (line.isUser
                  ? (totalWords > 0 ? Math.min(1, (highlightedWordIndex + 1) / totalWords) : 0)
                  : lineProgress)
              : 0;

            return (
              <motion.div
                key={line.id}
                data-line-index={i}
                initial={false}
                animate={{
                  opacity: isActive ? 1 : isPast ? 0.6 : 0.4,
                  scale: isActive ? 1 : 0.98,
                  x: isActive ? 0 : -10
                }}
                className={cn(
                  "flex gap-8 transition-all duration-500 cursor-pointer relative",
                  isActive && "pt-5"
                )}
                onClick={() => jumpToLine(i)}
              >
                {isActive && (
                  <div className="absolute top-0 left-0 right-0 h-[2px] bg-zinc-200">
                    <div
                      className="h-full bg-zinc-900"
                      style={{ width: `${progressFraction * 100}%` }}
                    />
                  </div>
                )}
                <div className="w-32 shrink-0">
                  <span className={cn(
                    "text-xs font-black uppercase tracking-widest",
                    line.isUser ? "text-zinc-400" : "text-zinc-900"
                  )}>
                    {line.character}
                  </span>
                </div>
                <div className={cn(
                  "flex-1 text-2xl font-medium leading-tight",
                  line.isUser ? "text-zinc-400" : "text-zinc-900"
                )}>
                  <div className="space-y-2">
                    {/* Visual Annotations in Practice View */}
                    <div className="flex flex-wrap gap-2">
                      {line.annotations.filter(a => a.position === 'before').map(ann => (
                        <span key={ann.id} className="text-xs font-bold uppercase tracking-widest text-zinc-400 bg-zinc-100 px-2 py-0.5 rounded">
                          {ann.type}: {ann.value}
                        </span>
                      ))}
                    </div>

                    {showWordHighlight ? (
                      <div>
                        {lineWords.map((word, wi) => (
                          <span
                            key={wi}
                            className={wi <= highlightedWordIndex ? "text-zinc-900" : "text-zinc-300"}
                          >
                            {word.replace(/^[*_]+|[*_]+$/g, '')}{' '}
                          </span>
                        ))}
                      </div>
                    ) : (
                      <div className="markdown-body">
                        <Markdown>{line.text}</Markdown>
                      </div>
                    )}

                    <div className="flex flex-wrap gap-2">
                      {line.annotations.filter(a => a.position !== 'before').map(ann => (
                        <span key={ann.id} className="text-xs font-bold uppercase tracking-widest text-zinc-400 bg-zinc-100 px-2 py-0.5 rounded">
                          {ann.type}: {ann.value}
                        </span>
                      ))}
                    </div>
                  </div>
                </div>
              </motion.div>
            );
          })}
        </div>
      </div>
    </div>
  );
}
