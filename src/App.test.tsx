import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react';
import App from './App';

// --- Mocks ---

vi.mock('./services/gemini', () => ({
  parseScript: vi.fn(),
  generateAudio: vi.fn(),
}));

vi.mock('./utils/pdf', () => ({
  extractTextFromPdf: vi.fn(),
}));

vi.mock('@google/genai', () => ({
  GoogleGenAI: vi.fn().mockImplementation(() => ({ live: { connect: vi.fn() } })),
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
  onended: (() => void) | null = null;
  onerror: (() => void) | null = null;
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

describe('App integration', () => {
  beforeEach(() => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    mockParseScript.mockResolvedValue(FAKE_SCRIPT);
    mockGenerateAudio.mockReset();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('test 6: completed line shows Play Preview and Regenerate buttons', async () => {
    const fakeUrl = 'data:audio/wav;base64,fake';
    mockGenerateAudio.mockResolvedValueOnce(fakeUrl);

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
    mockGenerateAudio.mockResolvedValueOnce(fakeUrl);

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
