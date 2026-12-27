import { useAppRuntimeStore } from '../store/appRuntimeStore';
import { closeBrowserPage } from '../store/browserViewStore';
import { usePreviewStore } from '../store/previewStore';
import type { Lang } from './i18n';
import { findPreviewOwner } from './loopbackPreview';
import { stopManagedProcess } from './stopManagedProcess';

/** 只关闭调用方工作区内的页面和这次操作捕获的预览。应用服务由应用面板管理。 */
export async function closeBrowserPreview(
  workspacePath: string,
  stopLinked: boolean,
  source: string,
  lang?: Lang,
) {
  const preview = usePreviewStore.getState().activePreviewSession;
  const { result, current } = await closeBrowserPage(workspacePath);
  const samePreview = () => usePreviewStore.getState().activePreviewSession === preview;
  let stoppedLinkedProcess = false;
  if (current && preview?.workspacePath === workspacePath && samePreview()) {
    const owner = findPreviewOwner(useAppRuntimeStore.getState().apps, {
      pid: preview.pid, appDir: preview.appDir, previewUrl: preview.url,
    });
    if (stopLinked && preview.pid !== null && !preview.appDir && !owner) {
      stoppedLinkedProcess = await stopManagedProcess(preview.pid, source, lang, {
        workspacePath, startedAt: preview.startedAt,
      });
    }
    if (samePreview()) usePreviewStore.getState().closePreviewSession();
  }
  return { ...result, stoppedLinkedProcess };
}
