// @vitest-environment jsdom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useCharacterActivityStore } from '../store/characterActivityStore';
import { CharacterActivityPanel } from './CharacterActivityPanel';

const { configure, start, pause, runNow, clearHistory } = vi.hoisted(() => ({
  configure: vi.fn(), start: vi.fn(), pause: vi.fn(), runNow: vi.fn(), clearHistory: vi.fn(),
}));

vi.mock('../store/characterActivityStore', async () => {
  const { create } = await import('zustand');
  return {
    CHARACTER_ACTIVITY_DAILY_TOKEN_LIMIT: 10_000_000,
    CHARACTER_ACTIVITY_MAX_OBJECTIVE_LENGTH: 600,
    DEFAULT_CHARACTER_ACTIVITY_INTERVAL_MINUTES: 60,
    MAX_CHARACTER_ACTIVITY_DAILY_TOKEN_LIMIT: Number.MAX_SAFE_INTEGER,
    MAX_CHARACTER_ACTIVITY_INTERVAL_MINUTES: 1_440,
    MIN_CHARACTER_ACTIVITY_DAILY_TOKEN_LIMIT: 1,
    MIN_CHARACTER_ACTIVITY_INTERVAL_MINUTES: 1,
    useCharacterActivityStore: create(() => ({ activities: {}, loaded: true, error: null, configure, start, pause, runNow, clearHistory })),
  };
});

Reflect.set(globalThis, 'IS_REACT_ACT_ENVIRONMENT', true);

type ActivityRecord = ReturnType<typeof useCharacterActivityStore.getState>['activities'][string];

function fixture(overrides: Partial<ActivityRecord> = {}): ActivityRecord {
  return {
    enabled: true, objective: '', intervalMinutes: 60, allowWeb: false, status: 'scheduled',
    nextRunAt: 1_800_000_000_000, lastRunAt: null, summary: null, followUp: null,
    logs: [], budget: { day: '2027-01-15', usedTokens: 0, limitTokens: 10_000_000 },
    ...overrides,
  };
}

describe('CharacterActivityPanel', () => {
  let container: HTMLDivElement;
  let root: Root;
  const button = (label: string) => {
    const found = [...container.querySelectorAll('button')].find((element) => element.textContent === label);
    if (!found) throw new Error(`Missing button ${label}`);
    return found;
  };
  const metric = (label: string) => {
    const term = [...container.querySelectorAll('dt')].find((element) => element.textContent === label);
    return term?.nextElementSibling?.textContent;
  };
  const tokenLimitInput = () => {
    const label = [...container.querySelectorAll('label')].find((element) => element.textContent === 'Daily token limit');
    const input = label?.querySelector('input[type=number]');
    if (!(input instanceof HTMLInputElement)) throw new Error('Missing daily token limit input');
    return input;
  };
  const render = async () => {
    await act(async () => root.render(<CharacterActivityPanel characterId="role-a" lang="en" />));
  };

  beforeEach(() => {
    vi.resetAllMocks();
    for (const mock of [configure, start, pause, runNow, clearHistory]) mock.mockResolvedValue(undefined);
    useCharacterActivityStore.setState({ loaded: true, error: null, activities: {} });
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
  });

  it('stays inactive until an explicit opt-in and persists the web choice before enabling', async () => {
    await render();
    expect(container.textContent).toContain('its card, recent activity, and public web pages you allow it to read.');
    expect(metric('Daily token usage')).toBe('0');
    expect(metric('Daily token limit')).toBe('10,000,000');
    expect(tokenLimitInput().value).toBe('10000000');
    expect(button('Run once').disabled).toBe(true);
    const checkbox = container.querySelector('input[type=checkbox]');
    if (!(checkbox instanceof HTMLInputElement)) throw new Error('Missing web permission checkbox');
    expect(checkbox.checked).toBe(false);
    expect(start).not.toHaveBeenCalled();
    expect(configure).not.toHaveBeenCalled();

    await act(async () => checkbox.click());
    await act(async () => button('Enable background activity').click());
    expect(configure).toHaveBeenCalledExactlyOnceWith('role-a', {
      objective: '', intervalMinutes: 60, dailyTokenLimit: 10_000_000, allowWeb: true,
    });
    expect(start).toHaveBeenCalledExactlyOnceWith('role-a');
    expect(configure.mock.invocationCallOrder[0]).toBeLessThan(start.mock.invocationCallOrder[0]!);
    expect(runNow).not.toHaveBeenCalled();
  });

  it('saves a higher daily token limit for this role and retains its usage', async () => {
    const activity = fixture({ budget: { day: '2027-01-15', usedTokens: 2_100, limitTokens: 10_000_000 } });
    useCharacterActivityStore.setState({ activities: { 'role-a': activity, 'role-b': fixture() } });
    configure.mockImplementationOnce(async (id: string, { dailyTokenLimit }: { dailyTokenLimit: number }) => {
      useCharacterActivityStore.setState((state) => ({ activities: {
        ...state.activities, [id]: { ...activity, budget: { ...activity.budget, limitTokens: dailyTokenLimit } },
      } }));
    });
    await render();

    const input = tokenLimitInput();
    const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
    const editLimit = (value: string) => act(async () => {
      setValue?.call(input, value);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const save = button('Save activity settings');

    for (const value of ['0', '2500.5', '9007199254740991.1', '9007199254740992']) {
      await editLimit(value);
      expect(input.getAttribute('aria-invalid')).toBe('true');
      expect(save.disabled).toBe(true);
    }

    await editLimit('65000000');
    expect(save.disabled).toBe(false);
    expect(metric('Daily token limit')).toBe('10,000,000');
    await act(async () => save.click());

    expect(configure).toHaveBeenCalledExactlyOnceWith('role-a', {
      objective: '', intervalMinutes: 60, dailyTokenLimit: 65_000_000, allowWeb: false,
    });
    expect(metric('Daily token usage')).toBe('2,100');
    expect(metric('Daily token limit')).toBe('65,000,000');
    expect(useCharacterActivityStore.getState().activities['role-b']?.budget.limitTokens).toBe(10_000_000);
  });

  it('allows pausing a manual run and ignores errors from the superseded action', async () => {
    useCharacterActivityStore.setState({ activities: { 'role-a': fixture() } });
    let failRun!: (reason: Error) => void;
    runNow.mockImplementationOnce(() => new Promise((_, reject) => { failRun = reject; }));
    pause.mockImplementationOnce(async () => {
      useCharacterActivityStore.setState({ activities: { 'role-a': fixture({ enabled: false, status: 'paused' }) } });
    });
    await render();

    await act(async () => button('Run once').click());
    expect(runNow).toHaveBeenCalledExactlyOnceWith('role-a');
    expect(button('Pause background activity').disabled).toBe(false);
    await act(async () => button('Pause background activity').click());
    expect(pause).toHaveBeenCalledExactlyOnceWith('role-a');
    await act(async () => failRun(new Error('Superseded run error')));
    expect(container.textContent).not.toContain('Superseded run error');
    expect(button('Run once').disabled).toBe(true);
  });

  it('shows the next activity separately from a resting result and renders only safe source links', async () => {
    useCharacterActivityStore.setState({ activities: { 'role-a': fixture({
      status: 'resting', lastRunAt: 1_799_000_000_000,
      budget: { day: '2027-01-15', usedTokens: 2_100, limitTokens: 10_000_000 },
      logs: [{
        id: 'previous', status: 'resting', trigger: 'scheduled', startedAt: 1_799_000_000_000, finishedAt: 1_799_000_000_100,
        task: 'Check the release notes', summary: 'Reviewed the release notes. There is no new release.', followUp: 'Check the next release.',
        objective: 'Track releases', model: 'test-model', modelCalls: 2, inputTokens: 312, outputTokens: 48,
        stopReason: 'allowance', steps: [{ kind: 'search', target: 'latest release', status: 'succeeded', resultCount: 1 }],
        sources: [{ url: 'https://example.org/releases', title: 'Release notes' }, { url: 'javascript:alert(1)' }],
      }],
    }) } });
    await render();

    expect(container.querySelector('dl')?.textContent).toContain('Waiting to run');
    expect(container.querySelector('details summary')?.textContent).toContain('Check the release notes');
    expect(container.querySelector('details summary')?.textContent).toContain('Chose to rest');
    expect(container.querySelector('details')?.textContent).toContain('Outcome');
    expect(metric('Daily token usage')).toBe('2,100');
    expect(metric('Daily token limit')).toBe('10,000,000');
    expect(container.textContent).toContain('Check the next release.');
    expect(container.textContent).toContain('Track releases');
    expect(container.textContent).toContain('test-model · 2 calls');
    expect(container.textContent).toContain('Searched · latest release');
    expect(container.textContent).toContain('input 312 · output 48');
    expect(container.textContent).toContain('Insufficient daily tokens');
    expect([...container.querySelectorAll('a')].map((link) => link.href)).toEqual(['https://example.org/releases']);
  });

  it('requires confirmation to clear the selected journal and preserves scheduling and budget', async () => {
    await render();
    expect([...container.querySelectorAll('button')].some((element) => element.textContent === 'Clear activity journal')).toBe(false);

    const activity = fixture({
      summary: 'Previous result', followUp: 'Saved follow-up', status: 'resting',
      budget: { day: '2027-01-15', usedTokens: 2_100, limitTokens: 10_000_000 },
      logs: [{
        id: 'old-run', status: 'resting', trigger: 'scheduled', startedAt: 1_799_000_000_000, finishedAt: 1_799_000_000_100,
        summary: 'Previous result', followUp: 'Saved follow-up',
      }],
    });
    await act(async () => useCharacterActivityStore.setState({ activities: { 'role-a': activity, 'role-b': fixture() } }));
    const nextRun = container.querySelector('dl')?.textContent;
    const confirm = vi.spyOn(window, 'confirm').mockReturnValueOnce(false).mockReturnValueOnce(true);
    clearHistory.mockImplementationOnce(async () => {
      useCharacterActivityStore.setState((state) => ({ activities: {
        ...state.activities, 'role-a': { ...activity, logs: [], summary: null, followUp: null },
      } }));
    });

    try {
      const clear = button('Clear activity journal');
      clear.focus();
      expect(document.activeElement).toBe(clear);
      await act(async () => clear.click());
      expect(clearHistory).not.toHaveBeenCalled();
      expect(container.textContent).toContain('Previous result');

      await act(async () => clear.click());
      expect(clearHistory).toHaveBeenCalledExactlyOnceWith('role-a');
      expect(confirm).toHaveBeenCalledWith(expect.stringContaining('daily token usage will be kept'));
      expect(container.textContent).not.toContain('Previous result');
      expect(container.textContent).not.toContain('Clear activity journal');
      expect(container.textContent).toContain('Activity journal cleared.');
      expect(container.querySelector('dl')?.textContent).toBe(nextRun);
      expect(document.activeElement).toBe(container.querySelector('h3'));
      expect(pause).not.toHaveBeenCalled();
      expect(configure).not.toHaveBeenCalled();
    } finally {
      confirm.mockRestore();
    }
  });
});
