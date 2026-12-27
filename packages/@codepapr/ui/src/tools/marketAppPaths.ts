// D-1：与 Rust papr_install_app_files / agent 侧 app_render 同一 kebab-case 口径。
// appId 是 URL host：大写会被引擎小写化（装完即 404），空格/点生成畸形 origin。
export const APP_ID_KEBAB_RE = /^[a-z0-9][a-z0-9-]{0,62}$/;

/** 规范化相对路径，防止路径遍历并清理首尾斜杠与查询参数 */
export function sanitizeRelativePath(raw: string): string | null {
  return typeof raw === 'string' ? packageFilePath(raw.split(/[?#]/)[0]) : null;
}

/** 清单和文件树给出的路径是文件名，保留其中的字面 # 和 %。 */
export function packageFilePath(raw: string): string | null {
  if (!raw || typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith('//') || /[\\:\0]/.test(trimmed)) return null;
  const parts = trimmed.split('/').filter((part) => part && part !== '.');
  if (!parts.length || parts.includes('..') || parts.at(-1) === '__papr_sdk.js') return null;
  return parts.join('/');
}

/**
 * directory 消毒 + URL 同源断言：listing.directory 只去首尾斜杠时，
 * `../../evil/repo/branch` 会被 WHATWG URL 规范化成另一个仓库的 raw 地址，
 * 让任意 GitHub 内容以"官方市场"名义落盘。这里要求最终 URL 仍钉在
 * 官方仓库 main 分支路径内，越界即拒装。
 */
const OFFICIAL_RAW_ORIGIN = 'https://raw.githubusercontent.com';
const OFFICIAL_RAW_PATH_PREFIX = '/mmrqwe/codepapr-apps/main/';

export function assertOfficialRawUrl(url: string): string {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error(`非法的应用下载地址: ${url}`);
  }
  if (parsed.origin !== OFFICIAL_RAW_ORIGIN || !parsed.pathname.startsWith(OFFICIAL_RAW_PATH_PREFIX)) {
    throw new Error(`拒绝下载官方仓库之外的内容: ${url}`);
  }
  return url;
}

export function safeNormDirectory(raw: string | undefined): string {
  const clean = raw ? packageFilePath(raw) : null;
  if (!clean) {
    throw new Error(`应用目录不合法（疑似路径遍历）: ${JSON.stringify(raw)}`);
  }
  return clean.replace(/\/+$/, '');
}

/** 只有拿不到文件清单时才解析本地依赖。脚本和样式缺失会使更新不可用，
 *  图片、媒体和字体则可能有备用来源，缺失时保留警告。 */
export function localAssetReferences(text: string, entry: string): Map<string, boolean> {
  const assets = new Map<string, boolean>();
  const dir = entry.slice(0, entry.lastIndexOf('/') + 1);
  const add = (raw: string | undefined, required: boolean) => {
    const ref = raw?.trim();
    if (!ref || /^[?#]/.test(ref) || ref.startsWith('//') || /[\\:]/.test(ref)) return;
    const parts = ref.startsWith('/') ? [] : dir.split('/').filter(Boolean);
    for (const segment of ref.split(/[?#]/)[0].split('/')) {
      let part: string;
      try { part = decodeURIComponent(segment); } catch { return; }
      if (part.includes('/')) return;
      if (part === '..') {
        if (!parts.pop()) return;
      } else if (part && part !== '.') parts.push(part);
    }
    const rel = packageFilePath(parts.join('/'));
    if (rel) assets.set(rel, required || assets.get(rel) === true);
  };
  const scanCss = (css: string) => {
    const source = css.replace(/\/\*[\s\S]*?\*\//g, '');
    for (const match of source.matchAll(/(@import\s+)?url\(\s*(?:"([^"]+)"|'([^']+)'|([^'"\s()]+))\s*\)|@import\s+["']([^"']+)["']/gi)) {
      add(match[2] ?? match[3] ?? match[4] ?? match[5], !!(match[1] || match[5]));
    }
  };
  if (/\.css$/i.test(entry)) {
    scanCss(text);
    return assets;
  }
  const html = text.replace(/<!--[\s\S]*?-->/g, '').replace(/(<script\b[^>]*>)[\s\S]*?<\/script\s*>/gi, '$1');
  for (const style of html.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style\s*>/gi)) scanCss(style[1]);
  for (const tag of html.matchAll(/<(script|link|img|source|video|audio)\b[^>]*>/gi)) {
    const kind = tag[1].toLowerCase();
    const attr = kind === 'link'
      ? /\shref\s*=\s*["']([^"']+)["']/i
      : /\ssrc\s*=\s*["']([^"']+)["']/i;
    const stylesheet = kind === 'link' && /\srel\s*=\s*["']?stylesheet\b/i.test(tag[0]);
    add(attr.exec(tag[0])?.[1], kind === 'script' || stylesheet);
  }
  return assets;
}

export function extractLocalAssetsFromHtml(html: string, entry = 'index.html'): string[] {
  if (!html || typeof html !== 'string') return [];
  return [...localAssetReferences(html, entry).keys()];
}
