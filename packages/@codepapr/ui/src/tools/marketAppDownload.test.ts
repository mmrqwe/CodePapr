import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { sha256 } from '@codepapr/common';
import type { PaprAppListing } from '../utils/marketAppTypes';
import { encodeAsset } from './marketAppDownload';
import { usePermissionStore } from '../papr/permissionStore';
import { beginAppWorkspace } from '../papr/appWorkspaceLifecycle';
import { buildAppLockEntry, downloadAppFiles, installMarketApp } from './marketAppInstall';

const { invoke } = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock('@tauri-apps/api/core', () => ({ invoke }));

const listing: PaprAppListing = {
  id: 'preview', directory: 'apps/preview', name: 'Preview', title: 'Preview', version: '2.0.0',
  tags: [], description: '', kind: 'app', files: ['images/logo.png'],
};
const bytes = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10, 0, 255, 253, 128);
const manifest = '{"spec":"papr/0.1","name":"Preview","version":"2.0.0"}';

beforeEach(() => {
  beginAppWorkspace();
  usePermissionStore.getState().clearAll();
  invoke.mockReset().mockImplementation(async (cmd: string) =>
    cmd === 'papr_install_app_files' ? '/apps/preview' : []);
});

afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

function stubAssets() {
  vi.stubGlobal('fetch', vi.fn(async (url: string) =>
    new Response(url.endsWith('logo.png') ? bytes : url.endsWith('manifest.json') ? manifest : '<html></html>')));
}

it('preserves binary files, checks the exact bytes and records their actual digest', async () => {
  stubAssets();
  const hash = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)))
    .map((n) => n.toString(16).padStart(2, '0')).join('');
  const files = await downloadAppFiles({ ...listing, sha256: { 'images/logo.png': hash } });
  const asset = files.find((f) => f.relativePath === 'images/logo.png');
  expect(asset?.content).toEqual(bytes);
  const lock = buildAppLockEntry(listing, 'global', files);
  expect(lock.files['images/logo.png']).toBe(hash);
  expect(lock.files['manifest.json']).toBe(sha256(manifest));
});

it('sends binary data as base64, leaving legacy text entries unchanged', async () => {
  stubAssets();
  const result = await installMarketApp({ listing, scope: 'global' });
  expect(result.ok).toBe(true);
  const files = invoke.mock.calls.find(([cmd]) => cmd === 'papr_install_app_files')?.[1].files;
  expect(files).toContainEqual({ relative_path: 'manifest.json', content: manifest });
  expect(files).toContainEqual({ relative_path: 'images/logo.png', content: { base64: btoa(String.fromCharCode(...bytes)) } });
});

it('keeps a UTF-8 BOM and encodes larger assets across aligned chunks', async () => {
  const large = Uint8Array.from({ length: 262145 }, (_, i) => i % 256);
  const encoded = encodeAsset(large);
  if (typeof encoded === 'string') throw new Error('expected bytes');
  expect(atob(encoded.base64)).toBe(Array.from(large, (n) => String.fromCharCode(n)).join(''));
  vi.stubGlobal('fetch', vi.fn(async () => new Response('\uFEFF中文')));
  const files = await downloadAppFiles(listing);
  expect(files[1].content).toBe('\uFEFF中文');
});

it('never treats a missing file with a declared checksum as optional', async () => {
  vi.stubGlobal('fetch', vi.fn(async (url: string) => new Response('', { status: url.endsWith('extra.css') ? 404 : 200 })));
  await expect(downloadAppFiles({ ...listing, sha256: { 'extra.css': 'ff'.repeat(32) } }))
    .rejects.toThrow(/extra.css/);
});

it.each(['listing', 'tree', 'script', 'stylesheet', 'import'])('stops before replacing an app on missing dependencies from %s', async (source) => {
  const path = source === 'import' || source === 'stylesheet' ? 'css/base.css' : 'js/main.js';
  const files = source === 'listing' ? [path] : undefined;
  const html = source === 'import' ? '<link rel="stylesheet" href="/css/theme.css">'
    : source === 'script' ? '<script src="js/main.js?v=2"></script>'
    : source === 'stylesheet' ? '<link href="/css/base.css" rel="stylesheet">' : '<div>App</div>';
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url.includes('api.github.com')) return source === 'tree'
      ? Response.json({ tree: [{ type: 'blob', path: `apps/preview/${path}` }] }) : new Response('', { status: 403 });
    if (url.endsWith('manifest.json')) return new Response(manifest);
    if (url.endsWith('index.html')) return new Response(html);
    if (url.endsWith('css/theme.css') && source === 'import') return new Response('@import url("./base.css")');
    return new Response('', { status: source === 'listing' ? 503 : 404 });
  }));
  const result = await installMarketApp({ listing: { ...listing, files }, scope: 'workspace', workspacePath: '/ws' });
  expect(result.ok).toBe(false);
  expect(result.error).toContain(path);
  expect(invoke).not.toHaveBeenCalledWith('papr_install_app_files', expect.anything());
  expect(invoke).not.toHaveBeenCalledWith('write_text_file', expect.anything());
});

it('discovers local CSS resources without following external URLs, comments, or cyclic imports', async () => {
  const fetched: string[] = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url.includes('api.github.com')) return new Response('', { status: 403 });
    if (!url.startsWith('https://raw.githubusercontent.com/mmrqwe/codepapr-apps/main/apps/preview/')) {
      throw new Error(`unexpected address ${url}`);
    }
    const path = url.split('/apps/preview/')[1];
    fetched.push(path);
    if (path === 'manifest.json') return new Response(manifest);
    if (path === 'index.html') return new Response(`
      <!-- <script src="comment.js"></script> -->
      <script src="https://cdn.example/vendor.js"></script>
      <link rel="stylesheet" href="/theme/main.css">
      <script src="./__papr_sdk.js"></script>`);
    if (path === 'theme/main.css') return new Response(`
      /* @import "unused.css"; */
      @import "nested/shared.css";
      @import url('//cdn.example/theme.css');
      body { background: url("../icons/back.svg#id") }
      .icon { mask-image: url(#inline) }
      .dot { background: url('data:image/png;base64,AA==') }
    `);
    if (path === 'theme/nested/shared.css') return new Response('@import "../main.css"; body { background: url(/root.png) }');
    if (path === 'icons/back.svg' || path === 'root.png') return new Response('asset');
    return new Response('', { status: 404 });
  }));
  const files = await downloadAppFiles({ ...listing, files: undefined });
  expect(files.map((file) => file.relativePath).sort()).toEqual([
    'icons/back.svg', 'index.html', 'manifest.json', 'root.png', 'theme/main.css', 'theme/nested/shared.css',
  ]);
  expect(fetched.filter((path) => path === 'theme/main.css')).toHaveLength(1);
  expect(fetched).not.toContain('comment.js');
  expect(fetched).not.toContain('theme/unused.css');
});

it('resolves fallback resources relative to a nested entry and keeps root links at the root', async () => {
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url.includes('api.github.com')) return new Response('', { status: 503 });
    return new Response(url.endsWith('page.htm') ? (
      '<script src="scripts/x.js"></script><img src="../icons/img.png"><link href="/root.css">'
    ) : 'content');
  }));
  const files = await downloadAppFiles({ ...listing, files: undefined, entry: 'pages/page.htm' });
  expect(files.map((f) => f.relativePath)).toEqual(expect.arrayContaining(['pages/scripts/x.js', 'icons/img.png', 'root.css']));
});

it('uses the complete directory and entry names when they contain URL delimiters', async () => {
  const directory = 'apps/图 表+1%20#2';
  const entry = 'pages/页 面+#2.html';
  const fetched: string[] = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    fetched.push(decodeURIComponent(new URL(url).pathname));
    return new Response(url.endsWith('manifest.json') ? manifest : 'entry');
  }));
  await downloadAppFiles({ ...listing, directory, entry, files: [entry] });
  expect(fetched).toEqual(expect.arrayContaining([
    expect.stringMatching(/\/apps\/图 表\+1%20#2\/manifest\.json$/),
    expect.stringMatching(/\/apps\/图 表\+1%20#2\/pages\/页 面\+#2\.html$/),
  ]));
});

it('keeps URL-encoded references and explicit file names in the same disk namespace', async () => {
  const script = 'assets/图 表+1.js';
  const icon = 'assets/%20#1.png';
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url.includes('api.github.com')) return new Response('', { status: 503 });
    const name = decodeURIComponent(new URL(url).pathname.split('/apps/preview/')[1]);
    if (name === 'manifest.json') return new Response(manifest);
    if (name === 'index.html') return new Response(
      '<script src="assets/%E5%9B%BE%20%E8%A1%A8+1.js?v=2"></script><img src="assets/%2520%231.png">',
    );
    if (name === script || name === icon) return new Response(name);
    return new Response('', { status: 404 });
  }));
  for (const files of [undefined, [script, icon]]) {
    const assets = await downloadAppFiles({ ...listing, files });
    expect(assets.map((item) => item.relativePath)).toEqual(expect.arrayContaining([script, icon]));
    expect(assets.find((item) => item.relativePath === icon)?.content).toBe(icon);
  }
});

it('compares the permissions used by the runtime, including legacy levels and user defaults', async () => {
  const install = () => installMarketApp({
    listing: { ...listing, permissions: { local: 'read', network: false } }, scope: 'global',
  });
  const stub = (props: object) => vi.stubGlobal('fetch', vi.fn(async (url: string) =>
    new Response(url.endsWith('manifest.json') ? JSON.stringify({ ...JSON.parse(manifest), ...props }) : 'entry')));
  stub({ level: 2, network: false });
  expect((await install()).error).toMatch(/网络/);
  stub({});
  usePermissionStore.getState().setAppSettings({ defaultLocal: 'write', defaultNetwork: false, appOverrides: {} });
  expect((await install()).error).toMatch(/local/);
  expect(invoke).not.toHaveBeenCalledWith('papr_install_app_files', expect.anything());
  stub({ level: 3, local: 'read' });
  expect((await install()).ok).toBe(true);
});

it('keeps the timeout armed after headers arrive and while reading the body', async () => {
  vi.useFakeTimers();
  const aborted = vi.fn();
  let release!: () => void;
  vi.stubGlobal('fetch', vi.fn(async (url: string, options: RequestInit) => {
    if (!url.endsWith('manifest.json')) return new Response('ok');
    const pending = new Promise<string>((resolve, reject) => {
      release = () => resolve(manifest);
      options.signal?.addEventListener('abort', () => {
        aborted();
        reject(new DOMException('timeout', 'AbortError'));
      });
    });
    return { ok: true, text: () => pending };
  }));
  const result = downloadAppFiles(listing).then(() => 'delivered', () => 'rejected');
  await vi.advanceTimersByTimeAsync(30_001);
  release();
  expect(aborted).toHaveBeenCalledOnce();
  expect(await result).toBe('rejected');
  expect(vi.getTimerCount()).toBe(0);
});

it('a workspace switch aborts remaining downloads before another file can be requested', async () => {
  const fetcher = vi.fn(async () => {
    beginAppWorkspace();
    return new Response(manifest);
  });
  vi.stubGlobal('fetch', fetcher);
  expect((await installMarketApp({ listing, scope: 'workspace', workspacePath: '/one' })).ok).toBe(false);
  expect(fetcher).toHaveBeenCalledOnce();
  expect(invoke).not.toHaveBeenCalledWith('papr_install_app_files', expect.anything());
});

it('fetches the entry point even when the directory index omitted it', async () => {
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url.includes('api.github.com')) return Response.json({ tree: [
      { type: 'blob', path: 'apps/preview/manifest.json' },
    ] });
    return new Response(url.endsWith('manifest.json') ? manifest : 'entry');
  }));
  const files = await downloadAppFiles({ ...listing, files: undefined });
  expect(files.map((f) => f.relativePath)).toContain('index.html');
});

it('does not silently ignore a declared mismatch on a fallback asset', async () => {
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url.includes('api.github.com')) return new Response('unavailable', { status: 503 });
    return new Response(url.endsWith('manifest.json') ? manifest : 'content');
  }));
  await expect(downloadAppFiles({ ...listing, files: undefined, sha256: { 'js/main.js': '00'.repeat(32) } }))
    .rejects.toThrow(/js\/main.js/);
});
