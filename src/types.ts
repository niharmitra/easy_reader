export interface ScriptAnnotation {
  id: string;
  type: 'pause' | 'tone';
  value: string; // e.g., "0.5s", "whispered"
  position: 'before' | 'after' | 'inline';
}

export interface ScriptLine {
  id: string;
  character: string;
  text: string;
  isUser: boolean;
  audioUrl?: string;
  audioStatus?: 'pending' | 'generating' | 'completed' | 'error' | 'removed';
  guidance?: string; // Original stage directions
  annotations: ScriptAnnotation[];
}

export interface Script {
  title: string;
  lines: ScriptLine[];
  characters: string[];
}

export type AppStage = 'input' | 'parsing' | 'confirm' | 'role-select' | 'generating' | 'practice';

export interface LiveSession {
  session: any;
  audioContext: AudioContext;
  stream: MediaStream;
  processor: ScriptProcessorNode;
}
