import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, vi } from 'vitest';
import { useCharactersStore } from '../../store/charactersStore';
import { useAgentStore } from '../../store/agentStore';
import { createEmptyCharacter, type CharacterProfile } from '../../utils/characterTypes';
import { getTranslation } from '../../utils/i18n';
import { CharacterModal } from '../CharacterModal';

const mocks = vi.hoisted(() => ({
  runModel: vi.fn(),
  invoke: vi.fn(), listen: vi.fn(), save: vi.fn(), close: vi.fn(), configure: vi.fn(),
  upsert: vi.fn(), remove: vi.fn(), bind: vi.fn(), greet: vi.fn(), success: vi.fn(), warning: vi.fn(), error: vi.fn(),
}));

vi.mock('@tauri-apps/api/core', () => ({ invoke: mocks.invoke }));
vi.mock('@tauri-apps/api/event', () => ({ listen: mocks.listen }));
vi.mock('@tauri-apps/plugin-dialog', () => ({ save: mocks.save }));
vi.mock('../../store/toastStore', () => ({ toast: { error: mocks.error, success: mocks.success, warning: mocks.warning } }));
vi.mock('../../utils/characterGreeting', () => ({ maybeInsertActiveCharacterGreeting: mocks.greet }));
vi.mock('../../utils/projectStorage', () => ({}));
vi.mock('../../utils/characterStorage', () => ({ CHARACTER_LIBRARY_CONFLICT: 'character-library-conflict' }));
vi.mock('../../utils/cachedModelRequest', () => ({ runCachedModelRequest: mocks.runModel }));
vi.mock('../../store/internals/providerFactory', () => ({ buildProviderInstance: () => ({}) }));
vi.mock('../../store/internals/settingsNormalizer', () => ({ resolveProviderName: () => 'fixture' }));
vi.mock('../../store/agentStore', async () => {
  const { create } = await import('zustand');
  return {
    getWorkspaceSelectionRevision: () => 0,
    useAgentStore: create(() => ({ workspacePath: '/fixture', activeSessionId: null, sessions: [] })),
  };
});
vi.mock('../../store/characterActivityStore', async () => {
  const { create } = await import('zustand');
  return {
    ...await import('../../store/characterActivityState'),
    useCharacterActivityStore: create(() => ({ activities: {}, loaded: true, configure: mocks.configure })),
  };
});

Reflect.set(globalThis, 'IS_REACT_ACT_ENVIRONMENT', true);

const t = getTranslation('en');
const role = (name: string, patch?: Partial<CharacterProfile>) => ({
  ...createEmptyCharacter(), name, id: 'role-' + name, ...patch,
});
const ada = role('Ada');
const bo = role('Bo');
const voice = { enabled: true, engine: 'gpt-sovits' as const, speed: 1, referenceText: 'Hello', referenceSamplePath: '/ref.wav' };
const events = new Map<string, (event: { payload: unknown }) => void>();

function pending<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

function persist(profile: CharacterProfile) {
  useCharactersStore.setState((s) => ({
    characters: [...s.characters.filter((c) => c.id !== profile.id), profile],
    revision: (s.revision ?? 0) + 1,
  }));
  return true;
}

export function setupCharacterModal() {
  const container = document.createElement('div');
  let root: Root;
  const button = (text: string) => {
    const result = [...container.querySelectorAll('button')].find((el) => el.textContent === text);
    if (!result) throw new Error('No button: ' + text);
    return result;
  };
  const click = async (text: string) => act(async () => button(text).click());
  const select = async (name: string) => act(async () => {
    const entry = [...container.querySelectorAll('aside button')].find((el) => el.textContent?.includes(name));
    if (!(entry instanceof HTMLButtonElement)) throw new Error('Missing: ' + name);
    entry.click();
  });
  const field = (label: string) => {
    const item = [...container.querySelectorAll('label')].find((el) => el.textContent === label);
    const control = item?.parentElement?.querySelector('input,textarea');
    if (!(control instanceof HTMLInputElement || control instanceof HTMLTextAreaElement)) throw new Error('Missing: ' + label);
    return control;
  };
  const edit = async (input: HTMLInputElement | HTMLTextAreaElement, value: string) => act(async () => {
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), 'value')?.set?.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  const upload = async (accept: string, file: Partial<File>) => act(async () => {
    const input = container.querySelector<HTMLInputElement>('input[type=file][accept*="' + accept + '"]')!;
    Object.defineProperty(input, 'files', { configurable: true, value: [file] });
    input.dispatchEvent(new Event('change', { bubbles: true }));
  });
  const json = (value: string) => ({ arrayBuffer: async () => new TextEncoder().encode(value).buffer });
  const render = async (characters = [ada, bo], experimentalVoice = false) => {
    useAgentStore.setState({ settings: { lang: 'en', experimentalVoice } as ReturnType<typeof useAgentStore.getState>['settings'] });
    useCharactersStore.setState({
      loaded: true, characters, revision: 1, activeCharacterId: null,
      loadCharacters: async () => {}, upsertCharacter: mocks.upsert, deleteCharacter: mocks.remove, setActiveCharacter: mocks.bind,
    });
    await act(async () => root.render(<CharacterModal onClose={mocks.close} />));
  };

  beforeEach(() => {
    vi.resetAllMocks();
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    mocks.invoke.mockResolvedValue(null);
    mocks.listen.mockImplementation(async (name, listener) => {
      events.set(name, listener);
      return () => events.delete(name);
    });
    mocks.upsert.mockImplementation(async (profile: CharacterProfile) => persist(profile));
    mocks.bind.mockResolvedValue(true);
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    events.clear();
  });

  return {
    container, button, click, select, field, edit, upload, json, render,
    mocks, t, role, ada, bo, voice, events, pending, persist, useCharactersStore,
  };
}
