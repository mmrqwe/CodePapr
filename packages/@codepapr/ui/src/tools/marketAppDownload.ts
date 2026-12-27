import { sha256 } from '@codepapr/common';
import type { PaprAppListing } from '../utils/marketAppTypes';
import { OFFICIAL_APPS_RAW_BASE } from './marketAppApi';
import { fetchMarketJson, marketFetch } from './marketAppFetch';
import { appFileUrlPath } from '../papr/appIframe';
import { assertOfficialRawUrl, localAssetReferences, packageFilePath, safeNormDirectory } from './marketAppPaths';

const GITHUB_TREE_API =
  'https://api.github.com/repos/mmrqwe/codepapr-apps/git/trees/main?recursive=1';
const DEFAULT_FILES = ['css/theme.css', 'js/main.js', 'js/db.js'];
const PARALLEL_DOWNLOADS = 4;

export interface AppInstallFile {
  relativePath: string;
  content: string | Uint8Array;
}

interface TreeResponse {
  tree: Array<{ path: string; type: string }>;
  truncated?: boolean;
}

export async function fetchAppTreeFileList(directory: string, signal?: AbortSignal): Promise<string[] | null> {
  try {
    const prefix = safeNormDirectory(directory) + '/';
    const data = await fetchMarketJson<TreeResponse>(GITHUB_TREE_API, signal);
    if (data.truncated || !Array.isArray(data.tree)) return null;
    const files = data.tree
      .filter((item) => item.type === 'blob' && item.path.startsWith(prefix))
      .map((item) => packageFilePath(item.path.slice(prefix.length)))
      .filter((path): path is string => !!path);
    return files.length ? files : null;
  } catch {
    signal?.throwIfAborted();
    return null;
  }
}

// Preserve the BOM too. Only use the legacy text transport if a UTF-8 round trip is lossless.
async function readAsset(response: Response): Promise<AppInstallFile['content']> {
  if (typeof response.arrayBuffer !== 'function') return response.text();
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (bytes.includes(0)) return bytes;
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return bytes;
  }
}

export function encodeAsset(content: AppInstallFile['content']): string | { base64: string } {
  if (typeof content === 'string') return content;
  // 3-byte aligned to avoid padding between chunks and the spread argument limit.
  const chunk = 3 * 8192;
  const result: string[] = [];
  for (let i = 0; i < content.length; i += chunk) {
    result.push(btoa(String.fromCharCode(...content.subarray(i, i + chunk))));
  }
  return { base64: result.join('') };
}

export async function downloadAppFiles(
  listing: PaprAppListing, warnings?: string[], signal?: AbortSignal,
): Promise<AppInstallFile[]> {
  const directory = safeNormDirectory(listing.directory);
  const entry = packageFilePath(listing.entry || 'index.html');
  if (!entry) throw new Error('应用入口路径不合法');
  const expected = new Map<string, string>();
  for (const [name, hash] of Object.entries(listing.sha256 ?? {})) {
    const path = packageFilePath(name);
    if (!path || !/^[0-9a-f]{64}$/i.test(hash) || expected.has(path)) {
      throw new Error(`文件校验和声明无效: ${name}`);
    }
    expected.set(path, hash.toLowerCase());
  }
  const files = listing.files?.length ? listing.files : await fetchAppTreeFileList(directory, signal);
  const paths = new Set<string>(['manifest.json', entry, ...expected.keys()]);
  const required = new Set(paths);
  for (const raw of files ?? DEFAULT_FILES) {
    const path = packageFilePath(raw);
    if (!path) continue;
    paths.add(path);
    if (files) required.add(path);
  }

  // Fallback guesses can turn out to be real dependencies in another file from the same batch.
  const missing = new Map<string, Error>();
  const read = async (path: string): Promise<AppInstallFile | undefined> => {
    const url = assertOfficialRawUrl(`${OFFICIAL_APPS_RAW_BASE}/${appFileUrlPath(directory + '/' + path)}`);
    const hash = expected.get(path);
    const content = await marketFetch(url, '*/*', async (response) => {
      if (!response.ok) {
        const error = new Error(`下载必要文件失败 (${path}): HTTP ${response.status}`);
        if (required.has(path)) throw error;
        missing.set(path, error);
        if (!DEFAULT_FILES.includes(path)) warnings?.push(`${path}: HTTP ${response.status}`);
        return;
      }
      return readAsset(response);
    }, signal);
    if (content === undefined) return;
    if (hash && sha256(content) !== hash) throw new Error(`文件校验和不匹配 (${path})`);
    return { relativePath: path, content };
  };

  const downloaded: AppInstallFile[] = [];
  const queue = [...paths];
  // Fetch the mandatory manifest first, then drain in bounded batches in registry order.
  for (let i = 0; i < queue.length;) {
    const batch = queue.slice(i, i + (i === 0 ? 1 : PARALLEL_DOWNLOADS));
    i += batch.length;
    const results = await Promise.allSettled(batch.map(read));
    for (const result of results) {
      if (result.status === 'rejected') throw result.reason;
      const file = result.value;
      if (!file) continue;
      downloaded.push(file);
      if (!files && /\.(html?|css)$/i.test(file.relativePath) && typeof file.content === 'string') {
        for (const [asset, needed] of localAssetReferences(file.content, file.relativePath)) {
          if (needed && required.has(file.relativePath)) {
            const error = missing.get(asset);
            if (error) throw error;
            required.add(asset);
          }
          if (!paths.has(asset)) queue.push(asset);
          paths.add(asset);
        }
      }
    }
  }
  return downloaded;
}
