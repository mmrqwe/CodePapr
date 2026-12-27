import { defaultUrlTransform, type UrlTransform } from 'react-markdown';
import { withoutFileLocation } from './toolFilePath';

const FILE_PREFIX = 'codepapr-file:';

/** 只把专用链接交给工作区按钮，其他 URL（包括图片）仍用 react-markdown 的过滤器。 */
export const markdownUrlTransform: UrlTransform = (url, key, node) =>
  key === 'href' && node.tagName === 'a' && url.startsWith(FILE_PREFIX) ? url : defaultUrlTransform(url);

export function workspaceFileHref(href: string): string | null {
  if (!href.startsWith(FILE_PREFIX)) return null;
  try {
    const decoded = decodeURIComponent(href.slice(FILE_PREFIX.length));
    const path = withoutFileLocation(decoded).replace(/\\/g, '/');
    if (!path || path.includes(':') || path.startsWith('~/') || /\p{Cc}/u.test(decoded)) return null;
    if (path.split('/').some(segment => !segment || /^\.{1,2}$/.test(segment.trim()))) return null;
    return path;
  } catch {
    return null;
  }
}

interface MarkdownNode {
  type: string;
  children?: MarkdownNode[];
  value?: string;
  url?: string;
}

/** 只处理未链接的行内代码。原始 Markdown 可能包含代码围栏、模板字符串和链接标签。 */
export function remarkWorkspaceFiles() {
  function visit(node: MarkdownNode): void {
    if (!node.children || node.type === 'link' || node.type === 'linkReference') return;
    for (const [index, child] of node.children.entries()) {
      if (child.type !== 'inlineCode' || !child.value) {
        visit(child);
        continue;
      }
      const path = withoutFileLocation(child.value).replace(/\\/g, '/');
      if (!/[/\\]/.test(child.value) || !/^[\p{L}\p{N}_.@+/$()-]+\.\w{1,12}$/u.test(path)) continue;
      node.children[index] = {
        type: 'link', url: FILE_PREFIX + encodeURIComponent(path), children: [child],
      };
    }
  }
  return visit;
}
