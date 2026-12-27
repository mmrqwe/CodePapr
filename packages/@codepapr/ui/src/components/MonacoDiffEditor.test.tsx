// @vitest-environment jsdom
import { act, StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { MonacoDiffEditor } from './MonacoDiffEditor';

const mock = vi.hoisted(() => {
  const view = { original: { scrollTop: 220 }, modified: { scrollTop: 228 } };
  return {
    view,
    createModel: vi.fn((initial: string) => {
      let value = initial;
      return { getValue: () => value, setValue: vi.fn((next: string) => { value = next; }), dispose: vi.fn() };
    }),
    createDiffEditor: vi.fn((_node: HTMLElement, _options: unknown) => ({
      dispose: vi.fn(), layout: vi.fn(), setModel: vi.fn(), updateOptions: vi.fn(),
      saveViewState: vi.fn(() => view), restoreViewState: vi.fn(),
    })),
    setModelLanguage: vi.fn(),
  };
});

vi.mock('monaco-editor/esm/vs/editor/editor.api', () => ({ editor: mock }));
vi.mock('monaco-editor/esm/vs/editor/contrib/find/browser/findController', () => ({}));
vi.mock('./MonacoTextEditor', () => ({ configureMonacoLanguageServices: vi.fn(), detectMonacoThemeName: () => 'vs-dark' }));

it('restores both sides only after the returning tab has attached new models', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  const node = document.body.appendChild(document.createElement('div'));
  const root = createRoot(node);
  const tabView = {};
  const display = (value: string) => act(async () => root.render(
    <StrictMode><MonacoDiffEditor originalValue="before" modifiedValue={value} tabView={tabView} /></StrictMode>,
  ));
  try {
    await display('first');
    const before = mock.createDiffEditor.mock.results.at(-1)!.value!;
    expect(before.restoreViewState).not.toHaveBeenCalled();
    await act(async () => root.render(null));
    expect(before.saveViewState).toHaveBeenCalledOnce();
    await display('latest');
    const after = mock.createDiffEditor.mock.results.at(-1)!.value!;
    expect(after.restoreViewState).toHaveBeenCalledExactlyOnceWith(mock.view);
    expect(after.setModel).toHaveBeenCalledBefore(after.restoreViewState);
    expect(mock.createModel.mock.results.at(-1)!.value!.getValue()).toBe('latest');
  } finally {
    act(() => root.unmount());
    node.remove();
    vi.unstubAllGlobals();
  }
});

it('keeps both scroll positions and the active diff across updates and locale changes, disposing every model once', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  const node = document.body.appendChild(document.createElement('div'));
  const root = createRoot(node);
  const ready = vi.fn();
  const render = (after: string, label = 'Diff') => act(async () => root.render(
    <StrictMode>
      <MonacoDiffEditor originalValue="old" modifiedValue={after} language="typescript" ariaLabel={label} onReady={ready} />
    </StrictMode>,
  ));
  try {
    await render('new');
    const editor = mock.createDiffEditor.mock.results.at(-1)!.value!;
    expect(ready).toHaveBeenCalledOnce();
    expect(mock.createDiffEditor.mock.calls.at(-1)?.[1]).toMatchObject({ originalEditable: false, readOnly: true });
    expect(editor.setModel).toHaveBeenCalledOnce();
    await render('edited');
    expect(editor.saveViewState).toHaveBeenCalledOnce();
    expect(editor.restoreViewState).toHaveBeenCalledWith(mock.view);
    expect(mock.createModel.mock.results.at(-1)!.value!.getValue()).toBe('edited');
    expect(mock.createModel.mock.results.at(-2)!.value!.setValue).not.toHaveBeenCalled();
    await render('edited', '差异');
    expect(ready).toHaveBeenCalledOnce();
    expect(editor.updateOptions).toHaveBeenCalledWith(expect.objectContaining({ ariaLabel: '差异' }));
    expect(editor.dispose).not.toHaveBeenCalled();
    expect(editor.restoreViewState).toHaveBeenCalledOnce();
  } finally {
    act(() => root.unmount());
    node.remove();
    vi.unstubAllGlobals();
  }
  for (const result of [...mock.createDiffEditor.mock.results, ...mock.createModel.mock.results]) {
    expect(result.value!.dispose).toHaveBeenCalledOnce();
  }
});
