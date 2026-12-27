import { create } from 'zustand';
import { invoke } from '@tauri-apps/api/core';
import type { BrowserPageCloseResult } from '../tools/workspaceToolHelpers';

export type BrowserEngine = 'embedded' | 'headless';

export interface BrowserPageSession {
  url: string;
  title: string;
  workspacePath: string;
  startedAt: number;
}

interface BrowserViewState {
  /** Agent 正在浏览的页面会话（embedded/headless 引擎通用）。 */
  pageSession: BrowserPageSession | null;
  /** 内置浏览器面板是否打开（仅 embedded 引擎可显示真实 WebView）。 */
  panelOpen: boolean;
  /** 当前浏览器引擎。 */
  engine: BrowserEngine;
  setPageSession: (session: BrowserPageSession | null) => void;
  openPanel: () => void;
  closePanel: () => void;
  setEngine: (engine: BrowserEngine) => void;
}

// 清空已经为空的会话也必须使旧请求失效，例如切换工作区后又切回原项目。
let pageRevision = 0;
export function beginBrowserPageRequest(workspacePath: string) {
  const page = useBrowserViewStore.getState().pageSession;
  if (page && page.workspacePath !== workspacePath) return () => false;
  const revision = ++pageRevision;
  return () => revision === pageRevision;
}

let closingPage: { workspacePath: string; current: () => boolean } | null = null;

export function acceptBrowserPageEvent(session: BrowserPageSession) {
  // 已提交关闭后，旧导航最后一次发出的标题变化不代表用户打开了新页面。
  if (closingPage?.workspacePath === session.workspacePath && closingPage.current()) return;
  useBrowserViewStore.getState().setPageSession(session);
}

export async function closeBrowserPage(workspacePath: string) {
  const request = { workspacePath, current: beginBrowserPageRequest(workspacePath) };
  if (request.current()) closingPage = request;
  try {
    const result = await invoke<BrowserPageCloseResult>('close_browser_page', { workspacePath });
    const current = request.current();
    if (current) useBrowserViewStore.getState().setPageSession(null);
    return { result, current };
  } finally {
    if (closingPage === request) closingPage = null;
  }
}

export const useBrowserViewStore = create<BrowserViewState>()((set) => ({
  pageSession: null,
  panelOpen: false,
  engine: 'embedded',
  setPageSession: (session) => {
    pageRevision++;
    set({ pageSession: session });
  },
  openPanel: () => set({ panelOpen: true }),
  closePanel: () => set({ panelOpen: false }),
  setEngine: (engine) =>
    set((state) =>
      // 切到 headless 时面板无法显示 WebView，需一并关闭。
      engine === 'headless' && state.panelOpen
        ? { engine, panelOpen: false }
        : { engine }
    ),
}));

/** 把浏览器引擎同步到 Rust 后端与本地 store（启动与设置变更时调用）。 */
export async function applyBrowserEngine(engine: BrowserEngine, softwareRendering = false): Promise<void> {
  useBrowserViewStore.getState().setEngine(engine);
  try {
    await invoke('set_browser_engine', { engine, softwareRendering });
  } catch {
    // 后端尚未就绪时忽略；下次设置变更会重试。
  }
}
