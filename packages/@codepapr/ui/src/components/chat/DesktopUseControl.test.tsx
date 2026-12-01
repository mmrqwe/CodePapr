// @vitest-environment jsdom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const fixture = vi.hoisted(() => {
  const state = {
    workspacePath: '/first', activeSessionId: 'session-a', _currentMode: 'agent', _stopRequestedSeq: 0,
    loadingSessionId: null as string | null,
    _sessionInputState: {}, settings: { agentToolProfile: 'default', model: 'fixture-model' },
  };
  const listeners = new Set<(current: typeof state, previous: typeof state) => void>();
  return {
    state, revision: 0,
    invoke: vi.fn<(command: string, args?: Record<string, unknown>) => Promise<unknown>>(),
    subscribe: (listener: (current: typeof state, previous: typeof state) => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    update(patch: Partial<typeof state>) {
      const previous = { ...state };
      Object.assign(state, patch);
      for (const listener of listeners) listener(state, previous);
    },
  };
});

vi.mock('@tauri-apps/api/core', () => ({ invoke: fixture.invoke }));
vi.mock('../../store/agentStore', () => ({
  getWorkspaceSelectionRevision: () => fixture.revision,
  useAgentStore: { getState: () => fixture.state, subscribe: fixture.subscribe },
}));

import { getDesktopControlLease, setDesktopControlLease } from '../../tools/desktopTools';
import { DesktopUseControl } from './DesktopUseControl';

Reflect.set(globalThis, 'IS_REACT_ACT_ENVIRONMENT', true);

const grant = { leaseId: 'approved-fixture', title: 'Notes', app: 'Fixture', durationMs: 60_000 };

describe('Desktop use approval ownership', () => {
  let root: Root;
  let container: HTMLDivElement;

  beforeEach(() => {
    fixture.revision = 0;
    fixture.update({ workspacePath: '/first', activeSessionId: 'session-a', _currentMode: 'agent', _stopRequestedSeq: 0,
      loadingSessionId: null, _sessionInputState: {}, settings: { agentToolProfile: 'default', model: 'fixture-model' } });
    fixture.invoke.mockReset().mockImplementation(async (command) => {
      if (command === 'desktop_list') return [{ id: 'notes-window', title: 'Notes', app: 'Fixture' }];
      if (command === 'desktop_begin_grant') return grant.leaseId;
      if (command === 'desktop_grant') return grant;
      return undefined;
    });
    setDesktopControlLease(null);
    Object.defineProperty(HTMLDialogElement.prototype, 'showModal', { value: vi.fn(), configurable: true });
    Object.defineProperty(HTMLDialogElement.prototype, 'close', { value: vi.fn(), configurable: true });
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
  });

  function button(label: string) {
    return [...container.querySelectorAll('button')].find((item) => item.textContent === label)!;
  }

  async function chooseWindow() {
    await act(async () => root.render(<DesktopUseControl workspacePath="/first" sessionId="session-a" lang="en" visionAvailable />));
    await act(async () => button('Computer use').click());
  }

  it('revokes an existing grant even when leaving and returning in one render', async () => {
    await chooseWindow();
    await act(async () => button('Allow').click());
    expect(getDesktopControlLease('/first', 'session-a')).toBe(grant.leaseId);

    await act(async () => {
      fixture.update({ activeSessionId: 'session-b' });
      fixture.update({ activeSessionId: 'session-a' });
    });
    expect(getDesktopControlLease('/first', 'session-a')).toBeNull();
    expect(fixture.invoke.mock.calls).toContainEqual(['desktop_revoke', { leaseId: grant.leaseId }]);
    expect(button('Computer use')).toBeTruthy();
  });

  it('releases a late approval when its workspace is reopened before React renders', async () => {
    const defaultInvoke = fixture.invoke.getMockImplementation()!;
    let finishApproval!: (value: typeof grant) => void;
    fixture.invoke.mockImplementation((command, args) => command === 'desktop_grant'
      ? new Promise((resolve) => { finishApproval = resolve; }) : defaultInvoke(command, args));
    await chooseWindow();
    await act(async () => button('Allow').click());
    expect(finishApproval).toBeTypeOf('function');
    await act(async () => {
      fixture.revision += 1;
      fixture.update({ workspacePath: '/second' });
      fixture.revision += 1;
      fixture.update({ workspacePath: '/first' });
      finishApproval(grant);
    });

    expect(getDesktopControlLease('/first', 'session-a')).toBeNull();
    expect(fixture.invoke.mock.calls).toContainEqual(['desktop_revoke', { leaseId: grant.leaseId }]);
  });

  it('revokes the token and skips the native prompt if the chooser closes during registration', async () => {
    const defaultInvoke = fixture.invoke.getMockImplementation()!;
    let finishBegin!: (value: string) => void;
    fixture.invoke.mockImplementation((command, args) => command === 'desktop_begin_grant'
      ? new Promise((resolve) => { finishBegin = resolve; }) : defaultInvoke(command, args));
    await chooseWindow();
    await act(async () => button('Allow').click());
    expect(button('Cancel').disabled).toBe(false);
    await act(async () => button('Cancel').click());
    await act(async () => finishBegin(grant.leaseId));

    expect(fixture.invoke.mock.calls.filter(([command]) => command !== 'desktop_list')).toEqual([
      ['desktop_begin_grant', { windowId: 'notes-window' }],
      ['desktop_revoke', { leaseId: grant.leaseId }],
    ]);
    expect(getDesktopControlLease('/first', 'session-a')).toBeNull();
    expect(container.querySelector('dialog')).toBeNull();
  });

  it('cancels a pending native approval immediately and ignores its late result', async () => {
    const defaultInvoke = fixture.invoke.getMockImplementation()!;
    let finishApproval!: (value: typeof grant) => void;
    fixture.invoke.mockImplementation((command, args) => command === 'desktop_grant'
      ? new Promise((resolve) => { finishApproval = resolve; }) : defaultInvoke(command, args));
    await chooseWindow();
    await act(async () => button('Allow').click());
    expect(fixture.invoke).toHaveBeenCalledWith('desktop_grant', { requestId: grant.leaseId, lang: 'en' });
    await act(async () => button('Cancel').click());
    expect(fixture.invoke).toHaveBeenCalledWith('desktop_revoke', { leaseId: grant.leaseId });
    await act(async () => finishApproval(grant));
    expect(getDesktopControlLease('/first', 'session-a')).toBeNull();
  });

  it('revokes only when Stop targets the grant owner', async () => {
    await chooseWindow();
    await act(async () => button('Allow').click());
    await act(async () => {
      fixture.update({ loadingSessionId: 'session-b' });
      fixture.update({ _stopRequestedSeq: 1 });
    });
    expect(getDesktopControlLease('/first', 'session-a')).toBe(grant.leaseId);
    expect(fixture.invoke.mock.calls.some(([command]) => command === 'desktop_revoke')).toBe(false);

    await act(async () => {
      fixture.update({ loadingSessionId: 'session-a' });
      fixture.update({ _stopRequestedSeq: 2 });
    });
    expect(getDesktopControlLease('/first', 'session-a')).toBeNull();
    expect(fixture.invoke).toHaveBeenCalledWith('desktop_revoke', { leaseId: grant.leaseId });
  });

  it.each(['mode', 'model'])('revokes on a batched %s change even if the original value returns', async (change) => {
    await chooseWindow();
    await act(async () => button('Allow').click());
    await act(async () => {
      if (change === 'mode') {
        fixture.update({ _sessionInputState: { 'session-a': { mode: 'ask' } } });
        fixture.update({ _sessionInputState: { 'session-a': { mode: 'agent' } } });
      } else {
        fixture.update({ settings: { ...fixture.state.settings, model: 'other-model' } });
        fixture.update({ settings: { ...fixture.state.settings, model: 'fixture-model' } });
      }
    });
    expect(getDesktopControlLease('/first', 'session-a')).toBeNull();
    expect(fixture.invoke).toHaveBeenCalledWith('desktop_revoke', { leaseId: grant.leaseId });
  });
});
