import { ScriptLine, Script } from '../types';

let lineCounter = 0;

export function makeScriptLine(overrides?: Partial<ScriptLine>): ScriptLine {
  lineCounter++;
  return {
    id: `line-${lineCounter}`,
    character: 'READER',
    text: `Test line ${lineCounter}`,
    isUser: false,
    audioStatus: 'pending',
    annotations: [],
    ...overrides,
  };
}

export function makeScript(lines: ScriptLine[]): Script {
  return {
    title: 'Test Script',
    lines,
    characters: [...new Set(lines.map(l => l.character))],
  };
}
