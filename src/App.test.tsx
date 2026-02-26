import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react';
import App from './App';

// --- Hoisted state for cross-test access ---

const hoisted = vi.hoisted(() => ({
  mockConnect: vi.fn(),
  audioInstances: [] as { src: string; play: ReturnType<typeof vi.fn>; pause: ReturnType<typeof vi.fn>; currentTime: number; onended: ((e: Event) => void) | null; onerror: ((e: any) => void) | null }[],
}));

// --- Mocks ---

vi.mock('./services/gemini', () => ({
  parseScript: vi.fn(),
  generateAudio: vi.fn(),
}));

vi.mock('./utils/pdf', () => ({
  extractTextFromPdf: vi.fn(),
}));

vi.mock('@google/genai', () => ({
  // Use a regular function (not arrow) so `new GoogleGenAI()` works as a constructor
  GoogleGenAI: vi.fn().mockImplementation(function() { return { live: { connect: hoisted.mockConnect } }; }),
  Modality: { AUDIO: 'AUDIO' },
  Type: { OBJECT: 'object', NUMBER: 'number', STRING: 'string', ARRAY: 'array' },
}));

vi.mock('motion/react', () => {
  const forwardedDiv = React.forwardRef<HTMLDivElement, React.HTMLAttributes<HTMLDivElement>>(
    ({ children, ...props }, ref) => <div ref={ref} {...props}>{children}</div>
  );
  const motion = new Proxy({} as Record<string, typeof forwardedDiv>, {
    get: (_target, key: string) => {
      return React.forwardRef<any, any>(({ children, ...props }: any, ref: any) =>
        React.createElement(key, { ...props, ref }, children)
      );
    },
  });
  return {
    motion,
    AnimatePresence: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  };
});

class MockAudio {
  play = vi.fn().mockResolvedValue(undefined);
  pause = vi.fn();
  currentTime = 0;
  src = '';
  onended: ((e: Event) => void) | null = null;
  onerror: ((e: any) => void) | null = null;

  constructor(src?: string) {
    this.src = src || '';
    hoisted.audioInstances.push(this as any);
  }
}
globalThis.Audio = MockAudio as any;

import { parseScript, generateAudio } from './services/gemini';
const mockParseScript = parseScript as ReturnType<typeof vi.fn>;
const mockGenerateAudio = generateAudio as ReturnType<typeof vi.fn>;

const FAKE_SCRIPT = {
  title: 'Test Scene',
  characters: ['NARRATOR', 'USER'],
  lines: [
    {
      id: 'line-1',
      character: 'NARRATOR',
      text: 'Hello world.',
      isUser: false,
      annotations: [],
    },
    {
      id: 'line-2',
      character: 'USER',
      text: 'Hi there.',
      isUser: false,
      annotations: [],
    },
  ],
};

// Script for practice stage tests: one reader line then one user line
const PRACTICE_SCRIPT = {
  title: 'Practice Scene',
  characters: ['READER', 'USER'],
  lines: [
    { id: 'p1', character: 'READER', text: 'Hello there.', isUser: false, annotations: [] },
    { id: 'p2', character: 'USER', text: 'hi how are you today', isUser: false, annotations: [] },
  ],
};

async function driveToGeneratingStage(userRole: string = 'USER') {
  // Fill textarea
  const textarea = screen.getByPlaceholderText('CHARACTER: Line of dialogue...');
  fireEvent.change(textarea, { target: { value: 'NARRATOR: Hello world.\nUSER: Hi there.' } });

  // Click Parse Script
  const parseBtn = screen.getByText('Parse Script');
  await act(async () => {
    fireEvent.click(parseBtn);
  });

  // Wait for confirm stage
  await waitFor(() => screen.getByText('Confirm Script'));

  // Click Confirm Script
  await act(async () => {
    fireEvent.click(screen.getByText('Confirm Script'));
  });

  // Wait for role select
  await waitFor(() => screen.getByText(userRole));

  // Click role
  await act(async () => {
    fireEvent.click(screen.getByText(userRole));
  });

  // Wait for generating stage
  await waitFor(() => screen.getByText('Preparing Reader Lines'));
}

async function driveToPracticeStage() {
  await driveToGeneratingStage('USER');
  // Let audio generation complete
  await act(async () => {
    await vi.runAllTimersAsync();
  });
  await waitFor(() => screen.getByText('Start Practice'));
  await act(async () => {
    fireEvent.click(screen.getByText('Start Practice'));
  });
  await waitFor(() => screen.getByText('Start Run'));
}

describe('App integration', () => {
  beforeEach(() => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    mockParseScript.mockResolvedValue(FAKE_SCRIPT);
    mockGenerateAudio.mockReset();
    hoisted.audioInstances.length = 0;
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('test 6: completed line shows Play Preview and Regenerate buttons', async () => {
    const fakeUrl = 'data:audio/wav;base64,fake';
    mockGenerateAudio.mockResolvedValueOnce({ url: fakeUrl, fromCache: false });

    render(<App />);
    await driveToGeneratingStage('USER');

    // Wait for generateAudio to resolve and state to update
    await act(async () => {
      await vi.runAllTimersAsync();
    });

    await waitFor(() => {
      expect(screen.getByTitle('Play Preview')).toBeInTheDocument();
      expect(screen.getByTitle('Regenerate')).toBeInTheDocument();
    });
  });

  it('test 7: pending line with cached audioUrl shows RESTORE button', async () => {
    const fakeUrl = 'data:audio/wav;base64,fake';
    mockGenerateAudio.mockResolvedValueOnce({ url: fakeUrl, fromCache: false });

    render(<App />);
    await driveToGeneratingStage('USER');

    // Wait for completion
    await act(async () => {
      await vi.runAllTimersAsync();
    });

    await waitFor(() => screen.getByTitle('Regenerate'));

    // Click Regenerate to send the line back to pending (with cached audioUrl)
    await act(async () => {
      fireEvent.click(screen.getByTitle('Regenerate'));
    });

    await waitFor(() => {
      expect(screen.getByTitle('Restore cached audio')).toBeInTheDocument();
    });
  });
});

describe('Practice stage', () => {
  let mockSpeechRecognition: any = null;
  let capturedCallbacks: any = null;

  beforeEach(() => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    mockParseScript.mockResolvedValue(PRACTICE_SCRIPT);
    mockGenerateAudio.mockReset();
    mockGenerateAudio.mockResolvedValue({ url: 'data:audio/wav;base64,fake', fromCache: false });
    hoisted.audioInstances.length = 0;

    // Provide API key so startAIListening doesn't return early
    process.env.GEMINI_API_KEY = 'test-key';

    // Configure mockConnect to capture callbacks
    hoisted.mockConnect.mockReset();
    capturedCallbacks = null;
    hoisted.mockConnect.mockImplementation(async ({ callbacks }: any) => {
      capturedCallbacks = callbacks;
      return {};
    });

    // SpeechRecognition mock
    mockSpeechRecognition = null;
    const SR = class {
      continuous = false;
      interimResults = false;
      lang = '';
      onresult: any = null;
      onerror: any = null;
      onend: any = null;
      start = vi.fn();
      stop = vi.fn();
      constructor() { mockSpeechRecognition = this; }
    };
    (window as any).SpeechRecognition = SR;
    delete (window as any).webkitSpeechRecognition;

    // MediaDevices + AudioContext stubs (for AI mode)
    Object.defineProperty(navigator, 'mediaDevices', {
      value: {
        getUserMedia: vi.fn().mockResolvedValue({
          getTracks: () => [{ stop: vi.fn() }],
        }),
      },
      writable: true,
      configurable: true,
    });
    (globalThis as any).AudioContext = class {
      createMediaStreamSource = vi.fn().mockReturnValue({ connect: vi.fn() });
      createScriptProcessor = vi.fn().mockReturnValue({
        connect: vi.fn(),
        disconnect: vi.fn(),
        onaudioprocess: null,
      });
      close = vi.fn();
    };
  });

  afterEach(() => {
    vi.useRealTimers();
    delete (window as any).SpeechRecognition;
  });

  it('Line Detection toggle is visible in settings', async () => {
    render(<App />);
    // Settings are shown on the input stage
    expect(screen.getByText('Line Detection')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Local' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'AI' })).toBeInTheDocument();
  });

  it('Settings toggle switches between Local and AI modes', async () => {
    render(<App />);

    // Default: Local is active (has bg-white), AI is inactive
    expect(screen.getByRole('button', { name: 'Local' }).className).toContain('bg-white');
    expect(screen.getByRole('button', { name: 'AI' }).className).not.toContain('bg-zinc-900');

    // Click AI and flush state
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'AI' }));
    });

    // AI is now active — re-query to get updated DOM
    expect(screen.getByRole('button', { name: 'AI' }).className).toContain('bg-zinc-900');
    expect(screen.getByRole('button', { name: 'Local' }).className).not.toContain('bg-white');
  });

  it('Local mode: SpeechRecognition.start() is called on user line (not AI connect)', async () => {
    render(<App />);
    await driveToPracticeStage();

    // Start practice run
    await act(async () => {
      fireEvent.click(screen.getByText('Start Run'));
    });

    // First line is READER - audio plays; simulate audio ending to advance to USER line
    const readerAudio = hoisted.audioInstances.find(a => a.src === 'data:audio/wav;base64,fake');
    expect(readerAudio).toBeDefined();

    await act(async () => {
      readerAudio!.onended?.(new Event('ended'));
    });

    // Should be on USER line now - local SpeechRecognition should be started
    await waitFor(() => {
      expect(mockSpeechRecognition).not.toBeNull();
      expect(mockSpeechRecognition.start).toHaveBeenCalled();
    });

    // AI connect should NOT have been called
    expect(hoisted.mockConnect).not.toHaveBeenCalled();
  });

  it('AI mode: toolCall.functionCalls message triggers line completion', async () => {
    render(<App />);

    // Switch to AI mode in settings before parsing
    fireEvent.click(screen.getByRole('button', { name: 'AI' }));

    await driveToPracticeStage();

    // Start practice run
    await act(async () => {
      fireEvent.click(screen.getByText('Start Run'));
    });

    // Simulate READER audio ending → moves to USER line → startAIListening called
    const readerAudio = hoisted.audioInstances.find(a => a.src === 'data:audio/wav;base64,fake');
    await act(async () => {
      readerAudio!.onended?.(new Event('ended'));
    });

    // AI connect should have been called
    await waitFor(() => {
      expect(hoisted.mockConnect).toHaveBeenCalled();
      expect(capturedCallbacks).not.toBeNull();
    });

    // Trigger line_completed via toolCall.functionCalls (the fixed path)
    await act(async () => {
      await capturedCallbacks.onmessage({
        toolCall: {
          functionCalls: [{ name: 'line_completed', args: { confidence: 0.95 } }],
        },
      });
    });

    // Practice should have ended (USER was last line)
    await waitFor(() => {
      expect(screen.getByText('Start Run')).toBeInTheDocument();
    });
  });

  it('Local mode: word highlighting updates on transcript results', async () => {
    render(<App />);
    await driveToPracticeStage();

    await act(async () => {
      fireEvent.click(screen.getByText('Start Run'));
    });

    // Advance past READER line
    const readerAudio = hoisted.audioInstances.find(a => a.src === 'data:audio/wav;base64,fake');
    await act(async () => {
      readerAudio!.onended?.(new Event('ended'));
    });

    // SpeechRecognition is now active
    await waitFor(() => expect(mockSpeechRecognition).not.toBeNull());

    // Trigger a partial transcript matching first 2 words: "hi how"
    await act(async () => {
      mockSpeechRecognition.onresult({
        resultIndex: 0,
        results: [
          Object.assign([{ transcript: 'hi how' }], { isFinal: false }),
        ],
      });
    });

    // Words "hi" and "how" (indices 0, 1) should be highlighted (text-zinc-900)
    // and "are", "you", "today" (indices 2,3,4) should be dim (text-zinc-300)
    const words = screen.getAllByText(/hi|how|are|you|today/i);
    const hiSpan = words.find(w => w.textContent?.trim() === 'hi');
    expect(hiSpan?.className).toContain('text-zinc-900');
  });

  it('Click on a line jumps to it', async () => {
    render(<App />);
    await driveToPracticeStage();

    // Start practice (first line is READER at index 0)
    await act(async () => {
      fireEvent.click(screen.getByText('Start Run'));
    });

    // Lines should be rendered; click on the USER line (index 1)
    const lineElements = screen.getAllByText(/hi how are you today/i);
    expect(lineElements.length).toBeGreaterThan(0);

    await act(async () => {
      fireEvent.click(lineElements[0].closest('[class*="cursor-pointer"]') || lineElements[0]);
    });

    // After clicking, we should be listening for the USER line
    await waitFor(() => {
      expect(screen.getByText('Listening...')).toBeInTheDocument();
    });
  });

  it('Restart button appears when practicing and resets to line 0', async () => {
    render(<App />);
    await driveToPracticeStage();

    // Restart button not shown yet (not practicing)
    expect(screen.queryByTitle('Restart')).not.toBeInTheDocument();

    // Start practice
    await act(async () => {
      fireEvent.click(screen.getByText('Start Run'));
    });

    // Restart button should now be visible
    await waitFor(() => {
      expect(screen.getByTitle('Restart')).toBeInTheDocument();
    });

    // Advance to the USER line
    const readerAudio = hoisted.audioInstances.find(a => a.src === 'data:audio/wav;base64,fake');
    await act(async () => {
      readerAudio!.onended?.(new Event('ended'));
    });

    // Now click Restart
    await act(async () => {
      fireEvent.click(screen.getByTitle('Restart'));
    });

    // Should be back to listening state (line 0 is READER so audio plays again, not listening)
    // But isPracticing remains true, so Restart is still visible
    await waitFor(() => {
      expect(screen.getByTitle('Restart')).toBeInTheDocument();
    });

    // The READER audio should be playing again (new audio instance or play called again)
    const allAudioInstances = hoisted.audioInstances.filter(a => a.src === 'data:audio/wav;base64,fake');
    const anyPlayed = allAudioInstances.some(a => a.play.mock.calls.length > 0);
    expect(anyPlayed).toBe(true);
  });
});
