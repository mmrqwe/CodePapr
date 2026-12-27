import type { AppInstallScope, PaprAppListing } from '../utils/marketAppTypes';
import { APP_ID_KEBAB_RE } from './marketAppPaths';
import { downloadAppFiles } from './marketAppDownload';
import { appWorkspaceSignal } from '../papr/appWorkspaceLifecycle';
import { beginAppDownload, commitMarketInstall } from './marketAppOperations';
import type { PaprManifest } from '@codepapr/types';
import { loadAppPermissions, usePermissionStore } from '../papr/permissionStore';
import { manifestAccess, LOCAL_ORDER } from '../papr/levelGrants';

export { buildAppLockEntry, uninstallMarketApp } from './marketAppOperations';
export { downloadAppFiles, fetchAppTreeFileList, type AppInstallFile } from './marketAppDownload';
export { assertOfficialRawUrl, extractLocalAssetsFromHtml, sanitizeRelativePath } from './marketAppPaths';

/** 安装前反欺骗校验：下载回来的 manifest.json 自声明权限不得超出市场条目
 *  向用户展示的 permissions。否则市场卡片显示"离线/无本地访问"，装完却是
 *  local:write + network:true——声明与契约脱钩。 */
export function assertListingPermissions(
  listing: PaprAppListing,
  manifest: Record<string, unknown>,
): void {
  const declared = listing.permissions;
  if (!declared) return;
  const { local, network } = manifestAccess(
    manifest as unknown as PaprManifest, usePermissionStore.getState().appSettings,
  );
  if (declared.local && LOCAL_ORDER.indexOf(local) > LOCAL_ORDER.indexOf(declared.local)) {
    throw new Error(
      `manifest 声明 local:"${local}" 超出市场条目标注的 "${declared.local}"，已中止安装`,
    );
  }
  if (declared.network === false && network) {
    throw new Error('manifest 声明需要网络，但市场条目标注为离线，已中止安装');
  }
}

export async function installMarketApp(options: {
  listing: PaprAppListing;
  scope: AppInstallScope;
  workspacePath?: string | null;
}): Promise<{ ok: boolean; error?: string; targetDir?: string; warnings?: string[] }> {
  const { listing, scope, workspacePath } = options;
  const lifetime = appWorkspaceSignal();

  if (scope === 'workspace' && !workspacePath) {
    return { ok: false, error: '安装到当前项目需要先打开工作区' };
  }

  if (!APP_ID_KEBAB_RE.test(listing.id)) {
    return {
      ok: false,
      error: `应用 id "${listing.id}" 不合法：id 必须是 kebab-case（小写字母/数字/连字符，以字母或数字开头，最长 63 字符），已中止安装`,
    };
  }

  const download = beginAppDownload(listing.id, scope, workspacePath, lifetime);
  try {
    const warnings: string[] = [];
    const files = await downloadAppFiles(listing, warnings, download.signal);

    // 落盘前反欺骗：manifest 自声明权限 ⊆ 市场条目展示权限。
    const manifest = files.find((f) => f.relativePath === 'manifest.json')?.content;
    if (typeof manifest !== 'string') throw new Error('manifest.json 必须使用 UTF-8 编码');
    const parsed = JSON.parse(manifest) as Record<string, unknown>;
    if (listing.permissions && !parsed.local && parsed.level == null && !usePermissionStore.getState().appSettings) {
      await loadAppPermissions(download.signal);
    }
    assertListingPermissions(listing, parsed);
    if (!download.finish()) return { ok: false, error: '已收到新的安装或卸载请求，本次下载已取消。' };

    const targetDir = await commitMarketInstall(listing, files, scope, workspacePath || '', lifetime, warnings);
    return { ok: true, targetDir, warnings: warnings.length > 0 ? warnings : undefined };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  } finally {
    download.finish();
  }
}
