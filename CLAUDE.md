# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Commands

```bash
npm run dev          # Dev server on port 3000
npm run build        # Production build
npm run lint         # TypeScript type check (tsc --noEmit)
npm run test         # Vitest watch mode
npm run test:run     # Single test run
npm run test:coverage # Coverage report

# Run a single test file
npx vitest run src/hooks/useGenLoop.test.ts
```

## Environment

Requires `.env.local` with `GEMINI_API_KEY` and optionally `CHIRP_API_KEY`.

## Architecture

**App stage flow:** `input` → `parsing` → `confirm` → `role-select` → `generating` → `practice`

All stages live in `src/App.tsx` (~1200 lines). This is a single monolithic component managing all UI and state — no Redux/Zustand.

**Key files:**
- `src/App.tsx` — All UI stages, event handlers, and top-level state
- `src/hooks/useGenLoop.ts` — Audio generation loop (extracted hook)
- `src/services/gemini.ts` — Gemini API: `parseScript`, `generateAudio`, `fetchAudioWithRetry`, `fetchChirpAudio`
- `src/services/audioCache.ts` — OPFS-backed audio cache, 7-day TTL, SHA-256 keys
- `src/types.ts` — `AppStage`, `Script`, `ScriptLine`, `ScriptAnnotation`, `LiveSession`
- `src/utils/audio.ts` — WAV blob construction from base64 PCM
- `src/utils/pdf.ts` — PDF text extraction via PDF.js

## useGenLoop

The generation loop hook drives audio creation for all non-user lines:
- **Free mode:** Sequential with 5s delays between lines
- **Pro mode:** Parallel batches of 3 lines
- **Rate limiting:** 429 errors trigger a 60s waiting state
- Uses `genLoopTick` (not `isProcessing`) in the effect deps to avoid a race condition where re-renders trigger cleanup before the loop tick completes
- Uses a `cancelled` flag (not `isMounted`) in the async closure for safe state updates after unmount

## Live Audio Session (practice stage)

The `startListening()` handler opens a Gemini Live session (`ai.live.connect()`) with a WebAudio pipeline:
- Microphone → `MediaStreamAudioSourceNode` → `ScriptProcessorNode` → base64 PCM16 → `session.sendRealtimeInput()`
- Gemini is instructed to call `line_completed()` function when the user finishes their line
- `ScriptProcessorNode` is deprecated; there is a TODO to migrate to `AudioWorkletNode`

## Audio Caching

Cache keys are SHA-256 hashes of: text + annotation values (not IDs) + ttsProvider + isAdvancedParsing. Annotation IDs are excluded so the same audio is reused across re-parses. OPFS is silently skipped in jsdom and non-localhost environments.

## Session Persistence

App state (script + audio URLs) is persisted to `localStorage['easy_reader_session']` during `generating` and `practice` stages. Restored on mount; cleared on "New Script".

## Testing Patterns

- Fake timers: `vi.useFakeTimers({ shouldAdvanceTime: true })` in `beforeEach`, `vi.useRealTimers()` in `afterEach`
- Flush microtasks: `await act(async () => {})`
- Advance timers: `await act(async () => { vi.advanceTimersByTime(5001); })`
- For hooks with internal reactive state, wrap in a thin `useTestWrapper` hook inside `renderHook`
- Mock `globalThis.Audio` with a `MockAudio` class exposing `play`, `pause`, `onended`, `onerror`
- `motion/react` is mocked with a Proxy-based `forwardRef` wrapper
- Test fixtures: `makeScriptLine(overrides?)` and `makeScript(lines)` in `src/test/fixtures.ts`
