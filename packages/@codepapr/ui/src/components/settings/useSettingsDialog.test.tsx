// @vitest-environment jsdom
import { act, StrictMode, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { DangerConfirmDialog } from '../DangerConfirmDialog';
import { useSettingsDialog } from './useSettingsDialog';

let host: HTMLDivElement;
let root: Root;
const close = vi.fn();
const button = (selector: string) => host.querySelector<HTMLButtonElement>(selector)!;
const key = (key: string, shiftKey = false) => act(() => {
  document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key, shiftKey, bubbles: true, cancelable: true }));
});

function Panel({ section = 1 }: { section?: number }) {
  const [confirm, setConfirm] = useState(false);
  const [removed, setRemoved] = useState(false);
  const { dialogProps } = useSettingsDialog(close);
  return (
    <div {...dialogProps}>
      <button aria-pressed="true">Settings</button>
      <fieldset key={section}>
        <button id="remove" disabled={removed} autoFocus={section === 2} onClick={() => setConfirm(true)}>Remove</button>
        {confirm && section === 1 && (
          <DangerConfirmDialog title="Remove" warning="Fixture" confirmLabel="Yes" cancelLabel="No"
            onCancel={() => setConfirm(false)} onConfirm={() => { setConfirm(false); setRemoved(true); }} />
        )}
      </fieldset>
      <button id="next">Next</button>
    </div>
  );
}

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  close.mockClear();
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
  act(() => root.render(<StrictMode><Panel /></StrictMode>));
  button('#remove').focus();
  act(() => button('#remove').click());
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

it('keeps Escape and Tab in the correct layer after cancelling and after disabling the opener', () => {
  key('Escape');
  expect(document.activeElement).toBe(button('#remove'));
  expect(close).not.toHaveBeenCalled();
  act(() => button('#remove').click());
  act(() => button('[data-action="confirm-delete"]').click());
  expect(button('#remove').disabled).toBe(true);
  expect(document.activeElement).toBe(button('[aria-pressed]'));
  key('Tab', true);
  expect(document.activeElement).toBe(button('#next'));
  key('Tab');
  expect(document.activeElement).toBe(button('[aria-pressed]'));
  key('Escape');
  expect(close).toHaveBeenCalledOnce();
});

it('leaves a new focus target alone when the old dialog closes', () => {
  button('#next').focus();
  act(() => button('[data-action="confirm-delete"]').click());
  expect(document.activeElement).toBe(button('#next'));
});

it('does not redirect focus to the old parent after a page switch', () => {
  act(() => root.render(<StrictMode><Panel section={2} /></StrictMode>));
  expect(document.activeElement).toBe(button('#remove'));
});
