// @vitest-environment jsdom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { IContextSnapshot } from '@codepapr/types';
import { ContextInspectorModal, previewContextRow } from './ContextInspectorModal';
import { useToastStore } from '../store/toastStore';

vi.mock('./MemoryLedgerPanel', () => ({
  MemoryLedgerPanel: () => null,
}));

Reflect.set(globalThis, 'IS_REACT_ACT_ENVIRONMENT', true);

describe('previewContextRow', () => {
  it('shows the first line of a final assistant reply', () => {
    expect(
      previewContextRow({
        content: '**已修复：P0 / P1 / 已修复 三个筛选按钮挤压问题**\n\n体检报告本身已是交互版',
      })
    ).toBe('**已修复：P0 / P1 / 已修复 三个筛选按钮挤压问题** 体检报告本身已是交互版');
  });

  it('keeps tool names and still shows assistant status text', () => {
    expect(
      previewContextRow({
        content: '交互版已就绪，正在做最后的可用性校验。',
        toolCallNames: ['app_render', 'bash'],
      })
    ).toBe('工具: app_render, bash · 交互版已就绪，正在做最后的可用性校验。');
  });

  it('falls back to tool names when content is empty', () => {
    expect(previewContextRow({ content: '  ', toolCallNames: ['read'] })).toBe('工具: read');
  });
});

describe('ContextInspectorModal', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
    useToastStore.getState().clearToasts();
  });

  it('builds complete context only on copy and handles a clipboard rejection without disclosing data', async () => {
    const toJSON = vi.fn(() => ({ field: 'fixture tool parameters' }));
    const writeText = vi.fn().mockRejectedValueOnce(new Error('fixture denied')).mockResolvedValue(undefined);
    vi.stubGlobal('navigator', { clipboard: { writeText } });
    const snapshot: IContextSnapshot = {
      round: 1, model: 'sample', toolNames: ['read'], toolsTokenEstimate: 10, totalTokens: 30,
      toolDefinitions: [{ name: 'read', description: 'read files', parameters: { toJSON } }],
      messages: [{
        stage: 'conversation', role: 'assistant', content: 'fixture status',
        toolCallNames: ['read'], estimatedTokens: 20,
      }],
      tokensByStage: { 'stable-prefix': 10, 'session-state': 0, conversation: 20 }, capturedAt: 1,
    };
    await act(async () => root.render(<ContextInspectorModal snapshot={snapshot} lang="en" />));
    expect(toJSON).not.toHaveBeenCalled();
    expect(container.textContent).toContain('Tools: read · fixture status');
    const bar = container.querySelector<HTMLButtonElement>('button[aria-controls="gantt-detail-msg-0"]')!;
    expect(bar.getAttribute('aria-expanded')).toBe('false');
    act(() => { bar.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, clientX: 150 })); });
    expect(toJSON).not.toHaveBeenCalled();
    const copy = [...container.querySelectorAll('button')].find(node => node.textContent === 'Copy')!;
    await act(async () => copy.click());
    expect(toJSON).toHaveBeenCalledOnce();
    expect(useToastStore.getState().toasts.at(-1)).toMatchObject({ variant: 'error', message: 'Copy Failed' });
    await act(async () => copy.click());
    expect(writeText.mock.calls[1][0]).toContain('fixture tool parameters');
    expect(writeText.mock.calls[1][0]).toContain('fixture status');
    expect(JSON.stringify(useToastStore.getState().toasts)).not.toContain('fixture');

    toJSON.mockClear();
    act(() => container.querySelector<HTMLButtonElement>('button[aria-controls="gantt-detail-tools"]')!.click());
    const tool = [...container.querySelectorAll('button')].find(node => node.textContent?.includes('read files'))!;
    act(() => tool.click());
    expect(tool.getAttribute('aria-expanded')).toBe('true');
    expect(toJSON).toHaveBeenCalledOnce();
    for (const clientX of [165, 180, 195]) {
      act(() => { bar.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, clientX })); });
    }
    expect(document.querySelector('[role="tooltip"]')?.textContent).toContain('assistant');
    expect(toJSON).toHaveBeenCalledOnce();
  });

  it('excludes injected timestamps from the duration axis and restores filtered categories', () => {
    const snapshot: IContextSnapshot = {
      round: 1, model: 'fixture', totalTokens: 30, toolNames: [], toolsTokenEstimate: 0,
      messages: [
        { stage: 'session-state', role: 'assistant', content: 'start', estimatedTokens: 10, timestamp: 1 },
        { stage: 'conversation', role: 'assistant', content: 'answer', estimatedTokens: 20,
          durationMs: 2000, timestamp: 1_800_000_000_000 },
      ],
      tokensByStage: { 'stable-prefix': 0, 'session-state': 10, conversation: 20 }, capturedAt: 1,
    };
    act(() => root.render(<ContextInspectorModal snapshot={snapshot} lang="en" />));
    const controls = [...container.querySelectorAll('button[aria-pressed]')];
    const duration = controls.find(node => node.textContent === 'Duration') as HTMLButtonElement;
    const models = controls.find(node => node.textContent?.startsWith('Model output')) as HTMLButtonElement;
    const bar = (n: number) => container.querySelector<HTMLButtonElement>(`button[aria-controls="gantt-detail-msg-${n}"]`);
    expect(bar(0)).not.toBeNull();
    act(() => duration.click());
    expect(duration.getAttribute('aria-pressed')).toBe('true');
    expect(bar(0)).toBeNull();
    expect(bar(1)?.style.width).toBe('100%');
    act(() => models.click());
    expect(models.getAttribute('aria-pressed')).toBe('false');
    expect(bar(1)).toBeNull();
    act(() => models.click());
    expect(bar(1)).not.toBeNull();
  });

  it('previews assistant replies in collapsed rows instead of leaving them blank', () => {
    const snapshot: IContextSnapshot = {
      round: 1,
      model: 'muse-spark-1.2-contributor',
      messages: [
        {
          role: 'user',
          content: '这个学习体检报告应该可以交互啊',
          stage: 'conversation',
          estimatedTokens: 12,
        },
        {
          role: 'assistant',
          content: '已把体检报告升级为交互版',
          stage: 'conversation',
          estimatedTokens: 20,
          toolCallNames: ['app_render'],
        },
        {
          role: 'assistant',
          content: '**学习 App 体检完成 — 已修复 4 项**',
          stage: 'conversation',
          estimatedTokens: 80,
        },
      ],
      toolNames: ['app_render'],
      toolsTokenEstimate: 10,
      totalTokens: 122,
      tokensByStage: {
        'stable-prefix': 10,
        'session-state': 0,
        conversation: 112,
      },
      capturedAt: Date.now(),
    };

    act(() => {
      root.render(<ContextInspectorModal snapshot={snapshot} lang="zh-CN" onClose={() => undefined} />);
    });

    expect(container.textContent).toContain('工具: app_render · 已把体检报告升级为交互版');
    expect(container.textContent).toContain('**学习 App 体检完成 — 已修复 4 项**');
  });
});
