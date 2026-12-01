import { describe, expect, it, vi } from 'vitest';
import type { IMessage } from '@codepapr/types';
import { createEmptyCharacter } from '../../utils/characterTypes';
import { useCharactersStore } from '../charactersStore';
import { createAgent } from './agentFactory';
import { DEFAULT_SETTINGS } from './defaults';
import { captureSessionCharacterPrompt } from './promptBuilders';

interface WorkerConfig {
  initialMessages: IMessage[];
  onRefreshBootstrap: () => Promise<string | null>;
}

const { createWorker, loadMemory } = vi.hoisted(() => ({
  createWorker: vi.fn<(config: WorkerConfig) => void>(),
  loadMemory: vi.fn<() => Promise<string | null>>(),
}));

vi.mock('../../agent/WorkerBackedAgent', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../agent/WorkerBackedAgent')>(),
  WorkerBackedAgent: class {
    constructor(config: WorkerConfig) { createWorker(config); }
  },
}));
vi.mock('./providerFactory', async (importOriginal) => ({
  ...await importOriginal<typeof import('./providerFactory')>(),
  shouldUseSidecarAgentRuntime: () => false,
  shouldUseWorkerAgentRuntime: () => true,
}));
vi.mock('../../utils/memoryFile', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../utils/memoryFile')>(),
  loadMemorySectionForPrompt: loadMemory,
}));

describe('createAgent character context', () => {
  it('refreshes a roleplay Worker without reading shared project memory', async () => {
    createWorker.mockClear();
    loadMemory.mockClear();
    const settings = { ...DEFAULT_SETTINGS, experimentalCharacters: true };
    createAgent(settings, 'story-session', '/workspace', [], {}, {
      characterPrompt: { roleplay: true, prompt: 'Fable Voice', postHistory: '' },
      memorySection: 'shared workspace fixture',
    });
    const config = createWorker.mock.calls[0]![0];
    const refreshed = await config.onRefreshBootstrap();
    expect(refreshed).toContain('Fable Voice');
    expect(refreshed).not.toContain('shared workspace fixture');
    expect(loadMemory).not.toHaveBeenCalled();
  });

  it('keeps the owner character while refreshing project memory after switching sessions', async () => {
    createWorker.mockClear();
    loadMemory.mockClear();
    const original = { ...createEmptyCharacter(), name: 'Original Persona' };
    const other = { ...createEmptyCharacter(), name: 'Other Persona' };
    const characterState = useCharactersStore.getState();
    useCharactersStore.setState({ characters: [original, other], activeCharacterId: original.id });
    const settings = { ...DEFAULT_SETTINGS, experimentalCharacters: true };
    const characterPrompt = captureSessionCharacterPrompt(settings, [
      {
        id: 'original-session', name: 'Original', provider: 'deepseek', model: settings.model,
        createdAt: 1, updatedAt: 1, activeCharacterId: original.id,
      },
    ], 'original-session', 'agent');
    let finishRead!: (memory: string) => void;
    loadMemory.mockReturnValueOnce(new Promise((resolve) => { finishRead = resolve; }));
    try {
      createAgent(settings, 'original-session', '/workspace', [], {}, { characterPrompt });
      const config = createWorker.mock.calls[0]?.[0];
      expect(config.initialMessages[0]?.content).toContain('Original Persona');
      const refreshing = config.onRefreshBootstrap();
      expect(loadMemory).toHaveBeenCalledOnce();
      useCharactersStore.setState({
        characters: [{ ...original, name: 'Changed Persona' }, other],
        activeCharacterId: other.id,
      });
      finishRead('fresh project memory');
      const bootstrap = await refreshing;
      expect(bootstrap).toContain('fresh project memory');
      expect(bootstrap).toContain('Original Persona');
      expect(bootstrap).not.toContain('Other Persona');
      expect(bootstrap).not.toContain('Changed Persona');
    } finally {
      finishRead('');
      useCharactersStore.setState(characterState);
    }
  });
});
