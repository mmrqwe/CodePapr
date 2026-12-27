import { invoke } from '@tauri-apps/api/core';
import {
  asString,
  asOptionalString,
  asOptionalNumber,
  asOptionalBoolean,
  asOptionalPositiveInteger,
} from '@codepapr/core';
import { toolByName } from './workspaceToolDefinitions';
import {
  syncPreviewWithPage,
  syncBrowserViewPage,
  asHttpOrHttpsUrl,
  type BrowserOpenPreviewArgs,
  type BrowserNavigatePreviewArgs,
  type BrowserClosePreviewArgs,
  type BrowserOpenPageArgs,
  type BrowserNavigatePageArgs,
  type BrowserClickArgs,
  type BrowserInputArgs,
  type BrowserReadDomArgs,
  type BrowserScreenshotArgs,
  type BrowserClosePageArgs,
  type BrowserPreviewStateResult,
  type BrowserClosePreviewResult,
  type BrowserPageSessionResult,
  type BrowserPageActionResult,
  type BrowserPageDomResult,
  type BrowserPageScreenshotResult,
} from './workspaceToolHelpers';
import { usePreviewStore, type PreviewSession } from '../store/previewStore';
import { beginBrowserPageRequest } from '../store/browserViewStore';
import { closeBrowserPreview } from '../utils/closeBrowserPreview';
import { type WorkspaceToolContext } from './workspaceToolContext';
import { assertAgentCodePaprAccess, effectiveCodePaprMode } from './codepaprAgentAccess';

export function registerWorkspaceBrowserTools(ctx: WorkspaceToolContext): void {
  const {
    registry,
    workspace,
    options,
  } = ctx;

  async function runPageAction<T extends Pick<BrowserPageSessionResult, 'url' | 'title'>>(
    command: string,
    params: Record<string, unknown>,
    title?: string,
  ): Promise<T> {
    const workspacePath = workspace();
    const isCurrent = beginBrowserPageRequest(workspacePath);
    const result = await invoke<T>(command, { ...params, workspacePath });
    if (isCurrent()) syncBrowserViewPage(workspacePath, result, title);
    return result;
  }

  registry.register(toolByName('browser_open_preview'), async (args: Record<string, unknown>) => {
    const parsed: BrowserOpenPreviewArgs = {
      url: asHttpOrHttpsUrl(args.url, 'url'),
      title: asOptionalString(args.title),
      linkedPid: asOptionalPositiveInteger(args.linkedPid, 'linkedPid'),
    };

    const session: PreviewSession = {
      pid: parsed.linkedPid ?? null,
      url: parsed.url,
      title: parsed.title ?? parsed.url,
      workspacePath: workspace(),
      openedAt: Date.now(),
    };
    return { session } satisfies BrowserPreviewStateResult;
  });

  registry.register(toolByName('browser_get_preview_session'), async () => {
    const session = usePreviewStore.getState().activePreviewSession;
    let pageSession: BrowserPageSessionResult | null = null;
    try {
      pageSession = await invoke<BrowserPageSessionResult | null>('get_browser_page_state', {
        workspacePath: workspace(),
      });
    } catch {
      pageSession = null;
    }
    return {
      session: session && session.workspacePath === workspace() ? session : null,
      pageSession,
    } satisfies BrowserPreviewStateResult;
  });

  registry.register(toolByName('browser_navigate_preview'), async (args: Record<string, unknown>) => {
    const parsed: BrowserNavigatePreviewArgs = {
      url: asHttpOrHttpsUrl(args.url, 'url'),
      title: asOptionalString(args.title),
    };
    const active = usePreviewStore.getState().activePreviewSession;
    const current = active?.workspacePath === workspace() ? active : null;
    const session: PreviewSession = {
      pid: current?.pid ?? null,
      url: parsed.url,
      title: parsed.title ?? current?.title ?? parsed.url,
      workspacePath: workspace(),
      openedAt: Date.now(),
    };
    return { session } satisfies BrowserPreviewStateResult;
  });

  registry.register(toolByName('browser_reload_preview'), async () => {
    const current = usePreviewStore.getState().activePreviewSession;
    if (current && current.workspacePath === workspace()) {
      usePreviewStore.getState().reloadPreviewSession();
      return {
        session: usePreviewStore.getState().activePreviewSession,
      } satisfies BrowserPreviewStateResult;
    }

    return { session: null } satisfies BrowserPreviewStateResult;
  });

  registry.register(toolByName('browser_close_preview'), async (args: Record<string, unknown>) => {
    const parsed: BrowserClosePreviewArgs = {
      stopLinkedProcess: asOptionalBoolean(args.stopLinkedProcess, 'stopLinkedProcess'),
    };
    const session = usePreviewStore.getState().activePreviewSession;
    if (!session || session.workspacePath !== workspace()) {
      return {
        closed: false,
        stoppedLinkedProcess: false,
      } satisfies BrowserClosePreviewResult;
    }

    const { stoppedLinkedProcess } = await closeBrowserPreview(
      workspace(), parsed.stopLinkedProcess ?? true, 'browser_close_preview-tool',
    );
    return { closed: true, stoppedLinkedProcess } satisfies BrowserClosePreviewResult;
  });


  registry.register(toolByName('browser_open_page'), async (args: Record<string, unknown>) => {
    const parsed: BrowserOpenPageArgs = {
      url: asHttpOrHttpsUrl(args.url, 'url'),
      title: asOptionalString(args.title),
      timeoutSeconds: asOptionalNumber(args.timeoutSeconds),
    };

    const result = await runPageAction<BrowserPageSessionResult>('open_browser_page', {
      url: parsed.url,
      timeoutSeconds: parsed.timeoutSeconds,
    }, parsed.title);
    const session = syncPreviewWithPage(workspace(), result, parsed.title ?? result.title);
    return { ...result, previewSession: session };
  });

  registry.register(toolByName('browser_navigate_page'), async (args: Record<string, unknown>) => {
    const parsed: BrowserNavigatePageArgs = {
      url: asHttpOrHttpsUrl(args.url, 'url'),
      title: asOptionalString(args.title),
      timeoutSeconds: asOptionalNumber(args.timeoutSeconds),
    };

    const result = await runPageAction<BrowserPageSessionResult>('navigate_browser_page', {
      url: parsed.url,
      timeoutSeconds: parsed.timeoutSeconds,
    }, parsed.title);
    const session = syncPreviewWithPage(workspace(), result, parsed.title ?? result.title);
    return { ...result, previewSession: session };
  });

  registry.register(toolByName('browser_reload_page'), async (args: Record<string, unknown>) => {
    const result = await runPageAction<BrowserPageSessionResult>('reload_browser_page', {
      timeoutSeconds: asOptionalNumber(args.timeoutSeconds),
    });
    const session = syncPreviewWithPage(workspace(), result);
    return { ...result, previewSession: session };
  });

  registry.register(toolByName('browser_click'), async (args: Record<string, unknown>) => {
    const parsed: BrowserClickArgs = {
      selector: asString(args.selector, 'selector'),
      selectorType: asOptionalString(args.selectorType),
      waitForNavigation: asOptionalBoolean(args.waitForNavigation, 'waitForNavigation'),
      timeoutSeconds: asOptionalNumber(args.timeoutSeconds),
    };

    const result = await runPageAction<BrowserPageActionResult>('click_browser_page_element', {
      selector: parsed.selector,
      selectorType: parsed.selectorType,
      waitForNavigation: parsed.waitForNavigation,
      timeoutSeconds: parsed.timeoutSeconds,
    });
    const session = syncPreviewWithPage(workspace(), result);
    return { ...result, previewSession: session };
  });

  registry.register(toolByName('browser_input_text'), async (args: Record<string, unknown>) => {
    const parsed: BrowserInputArgs = {
      selector: asString(args.selector, 'selector'),
      text: asString(args.text, 'text'),
      selectorType: asOptionalString(args.selectorType),
      clear: asOptionalBoolean(args.clear, 'clear'),
      submit: asOptionalBoolean(args.submit, 'submit'),
      waitForNavigation: asOptionalBoolean(args.waitForNavigation, 'waitForNavigation'),
      timeoutSeconds: asOptionalNumber(args.timeoutSeconds),
    };

    const result = await runPageAction<BrowserPageActionResult>('input_browser_page_text', {
      selector: parsed.selector,
      text: parsed.text,
      selectorType: parsed.selectorType,
      clear: parsed.clear,
      submit: parsed.submit,
      waitForNavigation: parsed.waitForNavigation,
      timeoutSeconds: parsed.timeoutSeconds,
    });
    const session = syncPreviewWithPage(workspace(), result);
    return { ...result, previewSession: session };
  });

  registry.register(toolByName('browser_read_dom'), async (args: Record<string, unknown>) => {
    const parsed: BrowserReadDomArgs = {
      selector: asOptionalString(args.selector),
      selectorType: asOptionalString(args.selectorType),
      contentType: asOptionalString(args.contentType),
      timeoutSeconds: asOptionalNumber(args.timeoutSeconds),
    };

    const result = await runPageAction<BrowserPageDomResult>('read_browser_page_dom', {
      selector: parsed.selector,
      selectorType: parsed.selectorType,
      contentType: parsed.contentType,
      timeoutSeconds: parsed.timeoutSeconds,
    });
    return result;
  });

  registry.register(toolByName('browser_take_screenshot'), async (args: Record<string, unknown>, context) => {
    const parsed: BrowserScreenshotArgs = {
      relativePath: asOptionalString(args.relativePath),
      selector: asOptionalString(args.selector),
      selectorType: asOptionalString(args.selectorType),
      format: asOptionalString(args.format),
      timeoutSeconds: asOptionalNumber(args.timeoutSeconds),
    };
    // 截图写盘与 write 同闸门；未传 relativePath 时 Rust 落 .CodePapr/screenshots（草稿区）。
    assertAgentCodePaprAccess(
      parsed.relativePath,
      'write',
      effectiveCodePaprMode(options.mode, context?.appAccess)
    );

    const result = await runPageAction<BrowserPageScreenshotResult>('screenshot_browser_page', {
      relativePath: parsed.relativePath,
      selector: parsed.selector,
      selectorType: parsed.selectorType,
      format: parsed.format,
      timeoutSeconds: parsed.timeoutSeconds,
    });

    return result;
  });

  registry.register(toolByName('browser_close_page'), async (args: Record<string, unknown>) => {
    const parsed: BrowserClosePageArgs = {
      stopLinkedProcess: asOptionalBoolean(args.stopLinkedProcess, 'stopLinkedProcess'),
    };
    return closeBrowserPreview(workspace(), parsed.stopLinkedProcess ?? false, 'browser-tool-linked-process');
  });

}
