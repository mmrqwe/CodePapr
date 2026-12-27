// @vitest-environment jsdom
import { act, StrictMode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { toast, useToastStore } from '../store/toastStore';
import { ToastContainer } from './ToastContainer';

vi.mock('../store/agentStore', () => ({ useAgentStore: () => 'en' }));

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.useFakeTimers();
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  act(() => root.render(<StrictMode><ToastContainer /></StrictMode>));
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  useToastStore.getState().clearToasts();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it('pauses expiry while the user reads or focuses the message and resumes only the remaining time', () => {
  act(() => { toast.info('Read me', { durationMs: 1000 }); });
  const card = host.querySelector<HTMLElement>('[role="status"]')!;
  const button = card.querySelector('button')!;
  act(() => {
    vi.advanceTimersByTime(600);
    card.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
  });
  act(() => { vi.advanceTimersByTime(5000); });
  expect(card.isConnected).toBe(true);
  act(() => {
    button.focus();
    card.dispatchEvent(new MouseEvent('mouseout', { bubbles: true }));
  });
  act(() => { vi.advanceTimersByTime(5000); });
  expect(document.activeElement).toBe(button);
  act(() => button.blur());
  act(() => { vi.advanceTimersByTime(399); });
  expect(card.isConnected).toBe(true);
  act(() => { vi.advanceTimersByTime(1); });
  expect(host.firstChild).toBeNull();
});

it('keeps sticky errors while another message expires and cleans up dismissed timers', () => {
  act(() => {
    toast.error('Persistent', { durationMs: 0 });
    toast.info('Short', { durationMs: 10 });
    toast.info('Dismiss now', { durationMs: 3000 });
  });
  act(() => { vi.advanceTimersByTime(11); });
  expect(host.textContent).not.toContain('Short');
  act(() => host.querySelector<HTMLButtonElement>('[role="status"] button')!.click());
  expect(vi.getTimerCount()).toBe(0);
  expect(host.querySelector('[role="alert"]')?.textContent).toContain('Persistent');
  act(() => host.querySelector('button')!.click());
  expect(host.firstChild).toBeNull();
});
