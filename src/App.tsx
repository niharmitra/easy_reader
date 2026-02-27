/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useState, useCallback, useRef, useEffect, useMemo } from 'react';
import { motion, AnimatePresence } from 'motion/react';
import {
  Upload,
  FileText,
  User,
  CheckCircle2,
  Settings2,
  ChevronRight,
  Loader2,
  RotateCcw,
  Volume2,
  Download,
} from 'lucide-react';
import { useDropzone } from 'react-dropzone';

import { AppStage, Script, ScriptLine, ScriptAnnotation } from './types';
import { parseScript } from './services/gemini';
import { useGenLoop } from './hooks/useGenLoop';
import { extractTextFromPdf } from './utils/pdf';
import { cn } from './utils/cn';
import PracticeStage from './components/PracticeStage';

// Named constants
const MAX_INPUT_CHARS = 100000;
const SESSION_KEY = 'easy_reader_session';

interface PersistedSession {
  script: Script;
  originalScript: Script;
  userRole: string;
  isPro: boolean;
  ttsProvider: 'gemini' | 'chirp';
  isAdvancedParsing: boolean;
  savedAt: number;
}

export default function App() {
  const [stage, setStage] = useState<AppStage>('input');
  const [rawText, setRawText] = useState('');
  const [script, setScript] = useState<Script | null>(null);
  const [originalScript, setOriginalScript] = useState<Script | null>(null);
  const [userRole, setUserRole] = useState<string | null>(null);
  const [isPro, setIsPro] = useState(false);
  const [isAdvancedParsing, setIsAdvancedParsing] = useState(false);
  const [ttsProvider, setTtsProvider] = useState<'gemini' | 'chirp'>('chirp');
  const [genStatus, setGenStatus] = useState<'idle' | 'running' | 'paused' | 'waiting' | 'error'>('idle');
  const [waitTimeRemaining, setWaitTimeRemaining] = useState(0);
  const [genProgress, setGenProgress] = useState(0);
  const [savedSession, setSavedSession] = useState<PersistedSession | null>(null);
  const [lineDetectionMode, setLineDetectionMode] = useState<'local' | 'ai'>('local');

  const isSpeechSupported = useMemo(
    () => typeof window !== 'undefined' && !!((window as any).SpeechRecognition || (window as any).webkitSpeechRecognition),
    []
  );

  useEffect(() => {
    if (!isSpeechSupported) setLineDetectionMode('ai');
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const audioRefs = useRef<Record<string, HTMLAudioElement>>({});
  const scriptRef = useRef<Script | null>(null);

  // Restore session from localStorage on mount
  useEffect(() => {
    try {
      const raw = localStorage.getItem(SESSION_KEY);
      if (raw) {
        const session = JSON.parse(raw) as PersistedSession;
        setSavedSession(session);
      }
    } catch {
      localStorage.removeItem(SESSION_KEY);
    }
  }, []);

  // Save session to localStorage when in generating or practice stage
  useEffect(() => {
    if ((stage === 'generating' || stage === 'practice') && script && userRole && originalScript) {
      try {
        const session: PersistedSession = {
          script: {
            ...script,
            lines: script.lines.map(l => ({ ...l, audioUrl: undefined })),
          },
          originalScript,
          userRole,
          isPro,
          ttsProvider,
          isAdvancedParsing,
          savedAt: Date.now(),
        };
        localStorage.setItem(SESSION_KEY, JSON.stringify(session));
      } catch {
        // localStorage might be full or unavailable
      }
    }
  }, [stage, script, userRole, isPro, ttsProvider, isAdvancedParsing, originalScript]);

  // --- Helpers ---

  const cleanupAudioRefs = useCallback(() => {
    (Object.values(audioRefs.current) as HTMLAudioElement[]).forEach(audio => {
      if (audio.src.startsWith('blob:')) {
        URL.revokeObjectURL(audio.src);
      }
    });
    audioRefs.current = {};
  }, []);

  const updateLine = useCallback((lineId: string, updates: Partial<ScriptLine>) => {
    setScript(prev => prev ? {
      ...prev,
      lines: prev.lines.map(l => l.id === lineId ? { ...l, ...updates } : l)
    } : null);
  }, []);

  // --- Handlers ---

  const handleTextSubmit = useCallback(async (text: string) => {
    if (!text || !text.trim()) {
      alert("Please provide some script text.");
      return;
    }

    if (text.length > MAX_INPUT_CHARS) {
      const proceed = confirm("This script is very long (>100k characters). The AI might truncate the response or fail to parse it correctly. We recommend uploading one scene at a time. Proceed anyway?");
      if (!proceed) return;
    }

    setRawText(text);
    setStage('parsing');
    
    try {
      console.log("Starting script parsing...", { isAdvanced: isAdvancedParsing });
      const parsed = await parseScript(text, isAdvancedParsing);
      
      if (!parsed || !parsed.lines || parsed.lines.length === 0) {
        throw new Error("The AI couldn't find any dialogue in this script. Please check the formatting.");
      }

      setScript(parsed as Script);
      setOriginalScript(JSON.parse(JSON.stringify(parsed))); // Deep copy
      setStage('confirm');
    } catch (error: any) {
      console.error("Parsing error:", error);
      const message = error.message || "An unexpected error occurred while parsing the script.";
      alert(`Oops! ${message}\n\nPlease try again or use a shorter excerpt.`);
      setStage('input');
    }
  }, [isAdvancedParsing]);

  const onDrop = useCallback(async (acceptedFiles: File[]) => {
    const file = acceptedFiles[0];
    if (!file) return;

    if (file.type === 'application/json' || file.name.endsWith('.json')) {
      setStage('parsing');
      try {
        const text = await file.text();
        const parsed = JSON.parse(text);

        // Validate structure
        if (!parsed.lines || !Array.isArray(parsed.lines)) {
          throw new Error("Invalid script JSON format. Missing 'lines' array.");
        }

        // Validate individual lines
        for (let i = 0; i < parsed.lines.length; i++) {
          const line = parsed.lines[i];
          if (typeof line.character !== 'string' || typeof line.text !== 'string') {
            throw new Error(`Line ${i}: each line must have 'character' and 'text' as strings.`);
          }
        }

        console.log("Loaded pre-parsed script from JSON.");
        setScript(parsed as Script);
        setOriginalScript(JSON.parse(JSON.stringify(parsed)));
        setStage('confirm');
      } catch (error: any) {
        console.error("JSON upload error:", error);
        alert(`Failed to load JSON script: ${error.message}`);
        setStage('input');
      }
      return;
    }

    if (file.type === 'application/pdf') {
      setStage('parsing');
      try {
        const text = await extractTextFromPdf(file);
        await handleTextSubmit(text);
      } catch (error: any) {
        console.error(error);
        alert(`Failed to read PDF: ${error.message}`);
        setStage('input');
      }
    } else {
      try {
        const text = await file.text();
        await handleTextSubmit(text);
      } catch (error: any) {
        console.error(error);
        alert(`Failed to read text file: ${error.message}`);
        setStage('input');
      }
    }
  }, [handleTextSubmit]);

  const { getRootProps, getInputProps, isDragActive, fileRejections } = useDropzone({ 
    onDrop,
    accept: { 
      'application/pdf': ['.pdf'], 
      'text/plain': ['.txt'],
      'application/json': ['.json']
    },
    multiple: false
  } as any);

  useEffect(() => {
    if (fileRejections.length > 0) {
      const rejection = fileRejections[0];
      const errors = rejection.errors.map(e => e.message).join(", ");
      alert(`File rejected: ${rejection.file.name}. ${errors}. We support PDF, TXT, and JSON files.`);
    }
  }, [fileRejections]);

  const handleConfirm = () => {
    setStage('role-select');
  };

  const handleRoleSelect = async (role: string) => {
    setUserRole(role);
    if (!script) return;

    cleanupAudioRefs();

    const updatedLines: ScriptLine[] = script.lines.map(line => ({
      ...line,
      isUser: line.character.toLowerCase() === role.toLowerCase(),
      audioStatus: line.character.toLowerCase() === role.toLowerCase() ? undefined : 'pending'
    }));

    setScript({ ...script, lines: updatedLines });
    setStage('generating');
    setGenStatus('running');
  };

  // Keep scriptRef in sync so the genLoop can read latest script without being in deps
  scriptRef.current = script;

  const { isProcessing, consecutiveErrors } = useGenLoop({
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
  });

  // Effect to reset 'generating' status when paused or waiting
  useEffect(() => {
    if (genStatus === 'paused' || genStatus === 'waiting' || genStatus === 'error') {
      setScript(prev => prev ? {
        ...prev,
        lines: prev.lines.map(l => l.audioStatus === 'generating' ? { ...l, audioStatus: 'pending' } : l)
      } : null);
    }
  }, [genStatus]);

  // Effect for wait timer
  useEffect(() => {
    if (genStatus !== 'waiting' || waitTimeRemaining <= 0) {
      if (genStatus === 'waiting' && waitTimeRemaining <= 0) {
        setGenStatus('running');
      }
      return;
    }

    const timer = setInterval(() => {
      setWaitTimeRemaining(prev => prev - 1);
    }, 1000);

    return () => clearInterval(timer);
  }, [genStatus, waitTimeRemaining]);

  // Update progress
  useEffect(() => {
    if (!script) return;
    const readerLines = script.lines.filter(l => !l.isUser);
    const completed = readerLines.filter(l => l.audioStatus === 'completed' || l.audioStatus === 'removed').length;
    setGenProgress(Math.round((completed / readerLines.length) * 100));
  }, [script]);

  const reset = () => {
    cleanupAudioRefs();
    setStage('input');
    setScript(null);
    setUserRole(null);
    localStorage.removeItem(SESSION_KEY);
    setSavedSession(null);
  };

  // --- Render Helpers ---

  const renderSettings = () => (
    <div className="bg-white border border-zinc-200 rounded-3xl p-6 shadow-sm space-y-6">
      <div className="flex items-center justify-between mb-2">
        <div className="flex items-center gap-2">
          <Settings2 className="w-5 h-5 text-zinc-900" />
          <h3 className="font-bold text-zinc-900">Application Settings</h3>
        </div>
        <span className="text-[10px] font-black uppercase tracking-widest text-zinc-400">Cheaper ← → Upgrade</span>
      </div>
      
      <div className="grid grid-cols-1 md:grid-cols-4 gap-8">
        {/* Gemini Usage */}
        <div className="space-y-3">
          <label className="text-xs font-black uppercase tracking-widest text-zinc-400">Gemini Usage</label>
          <div className="flex bg-zinc-100 p-1 rounded-2xl">
            <button 
              onClick={() => setIsPro(false)}
              className={cn(
                "flex-1 py-2 px-4 rounded-xl text-sm font-bold transition-all",
                !isPro ? "bg-white text-zinc-900 shadow-sm" : "text-zinc-500 hover:text-zinc-700"
              )}
            >
              Free
            </button>
            <button 
              onClick={() => setIsPro(true)}
              className={cn(
                "flex-1 py-2 px-4 rounded-xl text-sm font-bold transition-all",
                isPro ? "bg-zinc-900 text-white shadow-sm" : "text-zinc-500 hover:text-zinc-700"
              )}
            >
              Pro
            </button>
          </div>
          <p className="text-[10px] text-zinc-400 leading-tight">Pro uses higher rate limits and more reasoning.</p>
        </div>

        {/* TTS Provider */}
        <div className="space-y-3">
          <label className="text-xs font-black uppercase tracking-widest text-zinc-400">TTS Engine</label>
          <div className="flex bg-zinc-100 p-1 rounded-2xl">
            <button 
              onClick={() => setTtsProvider('chirp')}
              className={cn(
                "flex-1 py-2 px-4 rounded-xl text-sm font-bold transition-all",
                ttsProvider === 'chirp' ? "bg-white text-zinc-900 shadow-sm" : "text-zinc-500 hover:text-zinc-700"
              )}
            >
              Chirp
            </button>
            <button 
              onClick={() => setTtsProvider('gemini')}
              className={cn(
                "flex-1 py-2 px-4 rounded-xl text-sm font-bold transition-all",
                ttsProvider === 'gemini' ? "bg-zinc-900 text-white shadow-sm" : "text-zinc-500 hover:text-zinc-700"
              )}
            >
              Gemini
            </button>
          </div>
          <p className="text-[10px] text-zinc-400 leading-tight">Chirp uses Google Cloud Chirp 3 HD TTS. Gemini TTS is integrated and high-fidelity.</p>
        </div>

        {/* Script Parsing */}
        <div className="space-y-3">
          <label className="text-xs font-black uppercase tracking-widest text-zinc-400">Script Parsing</label>
          <div className="flex bg-zinc-100 p-1 rounded-2xl">
            <button 
              onClick={() => setIsAdvancedParsing(false)}
              className={cn(
                "flex-1 py-2 px-4 rounded-xl text-sm font-bold transition-all",
                !isAdvancedParsing ? "bg-white text-zinc-900 shadow-sm" : "text-zinc-500 hover:text-zinc-700"
              )}
            >
              Basic
            </button>
            <button 
              onClick={() => setIsAdvancedParsing(true)}
              className={cn(
                "flex-1 py-2 px-4 rounded-xl text-sm font-bold transition-all",
                isAdvancedParsing ? "bg-zinc-900 text-white shadow-sm" : "text-zinc-500 hover:text-zinc-700"
              )}
            >
              Tone
            </button>
          </div>
          <p className="text-[10px] text-zinc-400 leading-tight">Tone extraction identifies pauses and emotional cues.</p>
        </div>

        {/* Line Detection */}
        <div className="space-y-3">
          <label className="text-xs font-black uppercase tracking-widest text-zinc-400">Line Detection</label>
          <div className="flex bg-zinc-100 p-1 rounded-2xl">
            <div className="flex-1 relative group">
              <button
                onClick={() => setLineDetectionMode('local')}
                disabled={!isSpeechSupported}
                className={cn(
                  "w-full py-2 px-4 rounded-xl text-sm font-bold transition-all",
                  lineDetectionMode === 'local'
                    ? "bg-white text-zinc-900 shadow-sm"
                    : isSpeechSupported
                    ? "text-zinc-500 hover:text-zinc-700"
                    : "text-zinc-300 cursor-not-allowed"
                )}
              >
                Local
              </button>
              {!isSpeechSupported && (
                <div className="absolute bottom-full left-1/2 -translate-x-1/2 mb-2 px-3 py-1.5 bg-zinc-900 text-white text-[10px] font-medium rounded-lg whitespace-nowrap opacity-0 group-hover:opacity-100 transition-opacity pointer-events-none z-10">
                  Try Chrome for speech recognition
                  <div className="absolute top-full left-1/2 -translate-x-1/2 border-4 border-transparent border-t-zinc-900" />
                </div>
              )}
            </div>
            <button
              onClick={() => setLineDetectionMode('ai')}
              className={cn(
                "flex-1 py-2 px-4 rounded-xl text-sm font-bold transition-all",
                lineDetectionMode === 'ai' ? "bg-zinc-900 text-white shadow-sm" : "text-zinc-500 hover:text-zinc-700"
              )}
            >
              AI
            </button>
          </div>
          <p className="text-[10px] text-zinc-400 leading-tight">Local uses browser speech recognition (free, fast). AI uses Gemini Live (more robust).</p>
        </div>
      </div>
    </div>
  );

  const renderInput = () => (
    <div className="max-w-4xl mx-auto space-y-12 py-10">
      <div className="text-center space-y-4">
        <h1 className="text-6xl font-black tracking-tighter text-zinc-900">
          OFF BOOK
        </h1>
        <p className="text-xl text-zinc-500 font-medium">
          The professional script reader for actors.
        </p>
      </div>

      {savedSession && (
        <div className="bg-amber-50 border border-amber-200 rounded-3xl p-6 flex flex-col sm:flex-row items-start sm:items-center justify-between gap-4">
          <div>
            <p className="font-bold text-amber-900">Resume previous session?</p>
            <p className="text-sm text-amber-700 mt-1">
              {savedSession.script.title} — {savedSession.script.lines.length} lines — playing {savedSession.userRole}
            </p>
          </div>
          <div className="flex gap-3 shrink-0">
            <button
              onClick={() => {
                localStorage.removeItem(SESSION_KEY);
                setSavedSession(null);
              }}
              className="px-4 py-2 border border-amber-300 text-amber-700 rounded-xl font-medium hover:bg-amber-100 transition-colors"
            >
              Start Fresh
            </button>
            <button
              onClick={() => {
                const { script: s, originalScript: os, userRole: r, isPro: pro, ttsProvider: tts, isAdvancedParsing: adv } = savedSession;
                const restoredScript: Script = {
                  ...s,
                  lines: s.lines.map(l => ({
                    ...l,
                    audioStatus: l.audioStatus === 'removed' ? 'removed' : 'pending',
                  })),
                };
                setScript(restoredScript);
                setOriginalScript(os);
                setUserRole(r);
                setIsPro(pro);
                setTtsProvider(tts);
                setIsAdvancedParsing(adv);
                setStage('generating');
                setGenStatus('running');
                setSavedSession(null);
              }}
              className="px-4 py-2 bg-amber-600 text-white rounded-xl font-medium hover:bg-amber-700 transition-colors"
            >
              Resume
            </button>
          </div>
        </div>
      )}

      {renderSettings()}

      <div className="grid grid-cols-1 md:grid-cols-2 gap-8">
        <div 
          {...getRootProps()} 
          className={cn(
            "border-2 border-dashed rounded-3xl p-12 flex flex-col items-center justify-center transition-all cursor-pointer",
            isDragActive ? "border-zinc-900 bg-zinc-50" : "border-zinc-200 hover:border-zinc-400"
          )}
        >
          <input {...getInputProps()} />
          <div className="w-16 h-16 bg-zinc-100 rounded-2xl flex items-center justify-center mb-4">
            <Upload className="w-8 h-8 text-zinc-600" />
          </div>
          <p className="font-medium text-zinc-900">Drop PDF or Text</p>
          <p className="text-sm text-zinc-500 mt-1">or click to browse</p>
        </div>

        <div className="bg-white border border-zinc-200 rounded-3xl p-6 flex flex-col">
          <div className="flex items-center justify-between mb-4">
            <div className="flex items-center gap-3">
              <FileText className="w-5 h-5 text-zinc-400" />
              <span className="font-semibold text-zinc-900">Paste Script</span>
            </div>
            <div className="flex gap-2">
              <button 
                onClick={() => setIsAdvancedParsing(!isAdvancedParsing)}
                className={cn(
                  "flex items-center gap-2 px-3 py-1 rounded-full text-[10px] font-bold transition-all border",
                  isAdvancedParsing ? "bg-indigo-100 text-indigo-700 border-indigo-200" : "bg-zinc-100 text-zinc-500 border-zinc-200"
                )}
                title="Advanced parsing extracts stage directions and suggests tones/pauses"
              >
                ADVANCED
              </button>
              <button 
                onClick={() => setIsPro(!isPro)}
                className={cn(
                  "flex items-center gap-2 px-3 py-1 rounded-full text-[10px] font-bold transition-all border",
                  isPro ? "bg-amber-100 text-amber-700 border-amber-200" : "bg-zinc-100 text-zinc-500 border-zinc-200"
                )}
              >
                {isPro ? "PRO" : "FREE"}
              </button>
            </div>
          </div>
          <textarea 
            className="flex-1 w-full bg-zinc-50 rounded-xl p-4 text-sm focus:outline-none focus:ring-2 focus:ring-zinc-900 resize-none"
            placeholder="CHARACTER: Line of dialogue..."
            onChange={(e) => setRawText(e.target.value)}
            value={rawText}
          />
          <button 
            onClick={() => handleTextSubmit(rawText)}
            disabled={!rawText.trim()}
            className="mt-4 w-full bg-zinc-900 text-white py-3 rounded-xl font-medium hover:bg-zinc-800 disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
          >
            Parse Script
          </button>
        </div>
      </div>
    </div>
  );

  const renderParsing = () => (
    <div className="flex flex-col items-center justify-center py-20 space-y-6">
      <Loader2 className="w-12 h-12 text-zinc-900 animate-spin" />
      <div className="text-center">
        <h2 className="text-2xl font-bold text-zinc-900">Analyzing Script</h2>
        <p className="text-zinc-500">Identifying characters and dialogue structure...</p>
      </div>
    </div>
  );

  const handleResetScript = () => {
    if (originalScript) {
      setScript(JSON.parse(JSON.stringify(originalScript)));
    }
  };

  const updateLineText = (id: string, newText: string) => {
    if (!script) return;
    setScript({
      ...script,
      lines: script.lines.map(l => l.id === id ? { ...l, text: newText } : l)
    });
  };

  const updateAnnotationValue = (lineId: string, annId: string, newValue: string) => {
    if (!script) return;
    setScript({
      ...script,
      lines: script.lines.map(l => l.id === lineId ? {
        ...l,
        annotations: l.annotations.map(a => a.id === annId ? { ...a, value: newValue } : a)
      } : l)
    });
  };

  const renderAnnotation = (lineId: string, ann: ScriptAnnotation) => (
    <div 
      key={ann.id}
      className="flex items-center gap-2 bg-zinc-50 border border-zinc-100 px-3 py-1.5 rounded-full text-xs font-medium text-zinc-600"
    >
      <span className="opacity-50 uppercase tracking-tighter">{ann.type}:</span>
      <input
        type="text"
        value={ann.value}
        onChange={(e) => updateAnnotationValue(lineId, ann.id, e.target.value)}
        className="bg-transparent focus:outline-none w-16 border-b border-transparent focus:border-zinc-300"
      />
    </div>
  );

  const downloadScriptJson = () => {
    if (!script) return;
    const blob = new Blob([JSON.stringify(script, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${script.title || 'script'}.json`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const renderConfirm = () => (
    <div className="max-w-4xl mx-auto space-y-8 py-10">
      <div className="flex items-center justify-between">
        <div>
          <h2 className="text-3xl font-bold text-zinc-900">{script?.title}</h2>
          <p className="text-zinc-500">Edit any parsing errors or adjust annotations before confirming.</p>
        </div>
        <div className="flex gap-3">
          <button 
            onClick={downloadScriptJson}
            className="bg-white border border-zinc-200 text-zinc-600 px-6 py-3 rounded-2xl font-medium hover:bg-zinc-50 flex items-center gap-2"
            title="Download parsed JSON to skip analysis next time"
          >
            <Download className="w-4 h-4" /> Export JSON
          </button>
          <button 
            onClick={handleResetScript}
            className="bg-white border border-zinc-200 text-zinc-600 px-6 py-3 rounded-2xl font-medium hover:bg-zinc-50 flex items-center gap-2"
          >
            <RotateCcw className="w-4 h-4" /> Reset Edits
          </button>
          <button 
            onClick={handleConfirm}
            className="bg-zinc-900 text-white px-8 py-3 rounded-2xl font-bold hover:bg-zinc-800 flex items-center gap-2"
          >
            Confirm Script <ChevronRight className="w-4 h-4" />
          </button>
        </div>
      </div>

      {renderSettings()}

      <div className="bg-white border border-zinc-200 rounded-3xl overflow-hidden shadow-sm">
        <div className="max-h-[65vh] overflow-y-auto p-8 space-y-8">
          {script?.lines.map((line, i) => (
            <div key={line.id} className="group space-y-2">
              <div className="flex gap-6">
                <div className="w-28 shrink-0 pt-2">
                  <span className="text-xs font-black uppercase tracking-widest text-zinc-400">{line.character}</span>
                </div>
                <div className="flex-1 space-y-3">
                  <div className="space-y-2">
                    {/* Before Annotations */}
                    <div className="flex flex-wrap gap-2">
                      {line.annotations.filter(a => a.position === 'before').map(ann => renderAnnotation(line.id, ann))}
                    </div>

                    <textarea
                      value={line.text}
                      onChange={(e) => updateLineText(line.id, e.target.value)}
                      className="w-full bg-transparent text-lg text-zinc-800 leading-relaxed focus:outline-none focus:ring-1 focus:ring-zinc-200 rounded-lg p-2 -m-2 resize-none"
                      rows={Math.max(1, Math.ceil(line.text.length / 60))}
                    />

                    {/* Inline/After Annotations */}
                    <div className="flex flex-wrap gap-2">
                      {line.annotations.filter(a => a.position !== 'before').map(ann => renderAnnotation(line.id, ann))}
                    </div>
                  </div>
                  
                  {line.guidance && (
                    <div className="text-sm italic text-zinc-400">
                      Guidance: {line.guidance}
                    </div>
                  )}
                </div>
              </div>
              {i < (script?.lines.length || 0) - 1 && (
                <div className="border-b border-zinc-50 pt-4" />
              )}
            </div>
          ))}
        </div>
      </div>
    </div>
  );

  const renderRoleSelect = () => (
    <div className="max-w-xl mx-auto space-y-8 text-center">
      <div className="space-y-2">
        <h2 className="text-4xl font-bold text-zinc-900">Which role is yours?</h2>
        <p className="text-zinc-500">The AI will read all other roles in the scene.</p>
      </div>

      <div className="grid grid-cols-1 gap-4">
        {script?.characters.map(char => (
          <button
            key={char}
            onClick={() => handleRoleSelect(char)}
            className="group bg-white border border-zinc-200 p-6 rounded-3xl flex items-center justify-between hover:border-zinc-900 hover:bg-zinc-50 transition-all"
          >
            <div className="flex items-center gap-4">
              <div className="w-12 h-12 bg-zinc-100 rounded-2xl flex items-center justify-center group-hover:bg-zinc-900 transition-colors">
                <User className="w-6 h-6 text-zinc-600 group-hover:text-white" />
              </div>
              <span className="text-xl font-bold text-zinc-900">{char}</span>
            </div>
            <ChevronRight className="w-5 h-5 text-zinc-300 group-hover:text-zinc-900" />
          </button>
        ))}
      </div>
    </div>
  );

  const toggleLineStatus = (id: string, action: 'restore' | 'regenerate') => {
    if (!script) return;
    setScript(prev => prev ? {
      ...prev,
      lines: prev.lines.map(l => {
        if (l.id === id) {
          // regenerate: send back to queue but keep audioUrl cached so Restore works
          if (action === 'regenerate') return { ...l, audioStatus: 'pending' };
          // restore: bring back cached audio
          if (action === 'restore') return { ...l, audioStatus: l.audioUrl ? 'completed' : 'pending' };
        }
        return l;
      })
    } : null);
  };

  const playPreview = (id: string) => {
    const audio = audioRefs.current[id];
    if (audio) {
      audio.currentTime = 0;
      audio.play();
    }
  };

  const renderGenerating = () => {
    const readerLines = script?.lines.filter(l => !l.isUser) || [];
    const isWaiting = genStatus === 'waiting';
    const isPaused = genStatus === 'paused';
    const isRunning = genStatus === 'running';
    const isDone = genProgress === 100 && genStatus === 'idle';

    return (
      <div className="max-w-4xl mx-auto py-10 space-y-8">
        <div className="flex items-center justify-between bg-white border border-zinc-200 p-8 rounded-3xl shadow-sm">
          <div className="flex items-center gap-8">
            <div className="relative w-24 h-24">
              <svg className="w-full h-full transform -rotate-90">
                <circle cx="48" cy="48" r="44" stroke="currentColor" strokeWidth="6" fill="transparent" className="text-zinc-100" />
                <circle
                  cx="48" cy="48" r="44" stroke="currentColor" strokeWidth="6" fill="transparent"
                  strokeDasharray={276} strokeDashoffset={276 - (276 * genProgress) / 100}
                  className="text-zinc-900 transition-all duration-500"
                />
              </svg>
              <div className="absolute inset-0 flex items-center justify-center">
                <span className="text-xl font-bold text-zinc-900">{genProgress}%</span>
              </div>
            </div>
            <div className="space-y-1">
              <h2 className="text-2xl font-bold text-zinc-900">
                {isDone ? "Generation Complete" : isWaiting ? "Cooling Down..." : isPaused ? "Generation Paused" : "Preparing Reader Lines"}
              </h2>
              <p className="text-zinc-500">
                {isWaiting 
                  ? `Rate limit hit. Resuming in ${waitTimeRemaining}s...` 
                  : isDone 
                    ? "All lines are ready for practice." 
                    : `Generating audio for ${readerLines.length} lines.`}
              </p>
            </div>
          </div>

          <div className="flex gap-3">
            <button
              onClick={reset}
              className="flex items-center gap-2 px-4 py-3 bg-white border border-zinc-200 rounded-2xl hover:bg-zinc-50 text-zinc-600 text-sm font-medium"
            >
              <RotateCcw className="w-4 h-4" />
              New Script
            </button>
            {isDone ? (
              <button
                onClick={() => setStage('practice')}
                className="bg-zinc-900 text-white px-8 py-3 rounded-2xl font-bold hover:bg-zinc-800 flex items-center gap-2"
              >
                Start Practice <ChevronRight className="w-4 h-4" />
              </button>
            ) : (
              <>
                {isRunning || isWaiting ? (
                  <button
                    onClick={() => setGenStatus('paused')}
                    className="bg-white border border-zinc-200 text-zinc-600 px-6 py-3 rounded-2xl font-medium hover:bg-zinc-50 flex items-center gap-2"
                  >
                    Pause
                  </button>
                ) : (
                  <button
                    onClick={() => setGenStatus('running')}
                    className="bg-zinc-900 text-white px-8 py-3 rounded-2xl font-medium hover:bg-zinc-800 flex items-center gap-2"
                  >
                    Resume
                  </button>
                )}
              </>
            )}
          </div>
        </div>

        <div className="bg-white border border-zinc-200 rounded-3xl overflow-hidden shadow-sm">
          <div className="max-h-[50vh] overflow-y-auto p-6 space-y-4">
            {readerLines.map((line) => (
              <div 
                key={line.id} 
                className={cn(
                  "flex items-center justify-between p-4 rounded-2xl border transition-all",
                  line.audioStatus === 'completed' ? "bg-zinc-50 border-zinc-100" : 
                  line.audioStatus === 'generating' ? "bg-amber-50 border-amber-100 ring-1 ring-amber-200" :
                  line.audioStatus === 'removed' ? "bg-zinc-50 border-zinc-100 opacity-50" :
                  "bg-white border-zinc-100"
                )}
              >
                <div className="flex items-center gap-4 flex-1 min-w-0">
                  <div className="w-8 h-8 rounded-full flex items-center justify-center shrink-0">
                    {line.audioStatus === 'completed' ? (
                      <CheckCircle2 className="w-5 h-5 text-emerald-500" />
                    ) : line.audioStatus === 'generating' ? (
                      <Loader2 className="w-5 h-5 text-amber-500 animate-spin" />
                    ) : line.audioStatus === 'error' ? (
                      <div className="w-2 h-2 bg-red-500 rounded-full" />
                    ) : (
                      <div className="w-2 h-2 bg-zinc-200 rounded-full" />
                    )}
                  </div>
                  <div className="min-w-0 flex-1">
                    <p className="text-xs font-black uppercase tracking-widest text-zinc-400 truncate">{line.character}</p>
                    <p className="text-sm text-zinc-600 truncate">{line.text}</p>
                  </div>
                </div>

                <div className="flex items-center gap-2 ml-4">
                  {line.audioStatus === 'completed' && (
                    <>
                      <button
                        onClick={() => playPreview(line.id)}
                        className="p-2 hover:bg-zinc-200 rounded-lg text-zinc-600 transition-colors"
                        title="Play Preview"
                      >
                        <Volume2 className="w-4 h-4" />
                      </button>
                      <button
                        onClick={() => toggleLineStatus(line.id, 'regenerate')}
                        className="p-2 text-zinc-400 hover:text-amber-600 hover:bg-amber-50 rounded-lg transition-all"
                        title="Regenerate"
                      >
                        <RotateCcw className="w-4 h-4" />
                      </button>
                    </>
                  )}

                  {(line.audioStatus === 'pending' || line.audioStatus === 'generating') && line.audioUrl && (
                    <button
                      onClick={() => toggleLineStatus(line.id, 'restore')}
                      className="px-2 py-1 bg-zinc-200 text-zinc-600 rounded-lg text-[10px] font-bold hover:bg-zinc-300"
                      title="Restore cached audio"
                    >
                      RESTORE
                    </button>
                  )}
                </div>
              </div>
            ))}
          </div>
        </div>
      </div>
    );
  };

  return (
    <div className="min-h-screen bg-zinc-50 font-sans text-zinc-900 p-8">
      <AnimatePresence mode="wait">
        <motion.div
          key={stage}
          initial={{ opacity: 0, y: 20 }}
          animate={{ opacity: 1, y: 0 }}
          exit={{ opacity: 0, y: -20 }}
          transition={{ duration: 0.4, ease: [0.22, 1, 0.36, 1] }}
        >
          {stage === 'input' && renderInput()}
          {stage === 'parsing' && renderParsing()}
          {stage === 'confirm' && renderConfirm()}
          {stage === 'role-select' && renderRoleSelect()}
          {stage === 'generating' && renderGenerating()}
          {stage === 'practice' && script && userRole && (
            <PracticeStage
              script={script}
              userRole={userRole}
              lineDetectionMode={lineDetectionMode}
              audioRefs={audioRefs}
              onNewScript={reset}
            />
          )}
        </motion.div>
      </AnimatePresence>
    </div>
  );
}
