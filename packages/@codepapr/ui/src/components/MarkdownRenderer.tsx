import { memo, useEffect, useMemo, useState, type MouseEvent } from 'react';
import { invoke, isTauri } from '@tauri-apps/api/core';
import ReactMarkdown, { type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import remarkMath from 'remark-math';
import rehypeKatex from 'rehype-katex';
import 'katex/dist/katex.min.css';
import { normalizeMarkdownCodeLanguage } from '../utils/markdownCodeLanguage';
import { markdownUrlTransform, remarkWorkspaceFiles, workspaceFileHref } from '../utils/markdownFileLinks';
import { copyText } from '../utils/copyText';
import { getTranslation, type Lang } from '../utils/i18n';
import { useThemeStore } from '../store/themeStore';
import { toast } from '../store/toastStore';

function openDesktopWebLink(event: MouseEvent<HTMLAnchorElement>) {
  const link = event.currentTarget;
  if (!/^https?:\/\//i.test(link.getAttribute('href') ?? '') || !isTauri() || event.button > 1) {
    return;
  }

  event.preventDefault();
  void invoke('open_browser_target', { url: link.href }).catch((error) => toast.error(String(error)));
}

function CodeBlock({
  code,
  language,
  copyLabel,
  lang,
  skipColorize,
}: {
  code: string;
  language: string;
  copyLabel: string;
  lang?: Lang;
  skipColorize?: boolean;
}) {
  const normalizedLanguage = normalizeMarkdownCodeLanguage(language);
  const usesMonacoColorize = !skipColorize && normalizedLanguage !== 'plaintext';
  const [highlight, setHighlight] = useState<{ code: string; language: string; html: string }>();
  const highlightedHtml = usesMonacoColorize && highlight?.code === code
    && highlight.language === normalizedLanguage ? highlight.html : '';
  const resolvedThemeId = useThemeStore((state) => state.resolvedThemeId);
  const accent = useThemeStore((state) => state.accent);

  useEffect(() => {
    if (!usesMonacoColorize) {
      setHighlight(undefined);
      return;
    }

    let cancelled = false;
    void import('./MonacoTextEditor')
      .then(({ colorizeMarkdownCode }) => cancelled ? '' : colorizeMarkdownCode(code, normalizedLanguage))
      .then((html) => {
        if (!cancelled) {
          setHighlight({ code, language: normalizedLanguage, html });
        }
      })
      .catch(() => {
        if (!cancelled) {
          setHighlight(undefined);
        }
      });

    return () => {
      cancelled = true;
    };
  }, [code, normalizedLanguage, usesMonacoColorize, resolvedThemeId, accent]);

  return (
    <div className="my-2 overflow-hidden rounded-xl border border-line bg-base">
      <div className="flex items-center justify-between border-b border-line px-3 py-1.5">
        <span className="text-[11px] text-fg-muted">{normalizedLanguage || 'code'}</span>
        <button
          type="button"
          onClick={() => void copyText(code, lang)}
          className="text-[11px] text-fg-muted transition-colors hover:text-fg"
        >
          {copyLabel}
        </button>
      </div>
      <pre className="overflow-x-auto px-3 py-2 text-xs leading-relaxed text-fg">
        {highlightedHtml ? (
          <code
            className="block text-fg"
            dangerouslySetInnerHTML={{ __html: highlightedHtml }}
          />
        ) : (
          <code className="block whitespace-pre text-fg">{code}</code>
        )}
      </pre>
    </div>
  );
}

interface MarkdownRendererProps {
  content: string;
  copyLabel?: string;
  lang?: Lang;
  onOpenWorkspacePath?: (path: string) => void;
  className?: string;
}

// 不依赖任何 props 的组件提升为模块级常量：流式渲染时每帧重建
// markdownComponents 会让 ReactMarkdown 内部缓存失效，静态部分只建一次。
const STATIC_MARKDOWN_COMPONENTS: Partial<Components> = {
  p: ({ children }) => <p className="my-2 whitespace-pre-wrap break-words">{children}</p>,
  ul: ({ children }) => <ul className="my-2 list-disc pl-5 space-y-1">{children}</ul>,
  ol: ({ children }) => <ol className="my-2 list-decimal pl-5 space-y-1">{children}</ol>,
  li: ({ children }) => <li className="break-words">{children}</li>,
  blockquote: ({ children }) => (
    <blockquote className="my-3 border-l-2 border-slate-600/70 pl-3 text-fg-muted">
      {children}
    </blockquote>
  ),
  h1: ({ children }) => <h1 className="mt-4 mb-2 text-lg font-semibold text-fg">{children}</h1>,
  h2: ({ children }) => <h2 className="mt-4 mb-2 text-base font-semibold text-fg">{children}</h2>,
  h3: ({ children }) => <h3 className="mt-3 mb-1.5 text-sm font-semibold text-fg">{children}</h3>,
  h4: ({ children }) => <h4 className="mt-3 mb-1 text-sm font-semibold text-fg">{children}</h4>,
  h5: ({ children }) => <h5 className="mt-2 mb-1 text-sm font-semibold text-fg">{children}</h5>,
  h6: ({ children }) => <h6 className="mt-2 mb-1 text-xs font-semibold text-fg-soft">{children}</h6>,
  hr: () => <hr className="my-3 border-line" />,
  table: ({ children }) => (
    <div className="my-3 overflow-x-auto rounded-xl border border-line">
      <table className="min-w-full border-collapse text-xs">{children}</table>
    </div>
  ),
  thead: ({ children }) => <thead className="bg-base text-fg-soft">{children}</thead>,
  tbody: ({ children }) => <tbody>{children}</tbody>,
  tr: ({ children }) => <tr className="border-t border-line">{children}</tr>,
  th: ({ children }) => <th className="px-3 py-2 text-left font-semibold">{children}</th>,
  td: ({ children }) => <td className="px-3 py-2 align-top text-fg-soft">{children}</td>,
  pre: ({ children }) => <>{children}</>,
  em: ({ children }) => <em className="italic text-fg-muted">{children}</em>,
  strong: ({ children }) => <strong className="font-semibold text-fg">{children}</strong>,
  img: ({ src, alt }) => src ? (
    <img
      src={src}
      alt={alt}
      className="my-2 max-w-full rounded-lg border border-line"
      loading="lazy"
    />
  ) : <>{alt}</>,
  // react-markdown 会传入 node prop，直接展开到 DOM 会触发
  // "unknown DOM property" 告警；这里显式剔除。
  input: ({ checked, type, node, ...rest }) => {
    void node;
    if (type === 'checkbox') {
      return (
        <input
          type="checkbox"
          checked={checked}
          readOnly
          className="mr-1.5 align-middle accent-accent"
          {...rest}
        />
      );
    }
    return <input type={type} {...rest} />;
  },
};

export const MarkdownRenderer = memo(function MarkdownRenderer({
  content,
  lang,
  copyLabel = getTranslation(lang).copy,
  onOpenWorkspacePath,
  className,
}: MarkdownRendererProps) {
  // 依赖 props 的组件用 useMemo 记忆化，只在语言、文案或回调变化时重建。
  const markdownComponents = useMemo<Components>(
    () => ({
      ...STATIC_MARKDOWN_COMPONENTS,
      a: ({ href, children }) => {
        if (!href) return <>{children}</>;
        const workspacePath = workspaceFileHref(href);

        if (workspacePath && onOpenWorkspacePath) {
          return (
            <button
              type="button"
              onClick={() => onOpenWorkspacePath(workspacePath)}
              className="text-left text-info underline decoration-sky-500/40 underline-offset-2 hover:text-info"
            >
              {children}
            </button>
          );
        }

        if (href.startsWith('codepapr-file:')) return <>{children}</>;
        return (
          <a
            href={href}
            target="_blank"
            rel="noreferrer"
            onClick={openDesktopWebLink}
            onAuxClick={openDesktopWebLink}
            className="text-info underline decoration-sky-500/40 underline-offset-2 hover:text-info"
          >
            {children}
          </a>
        );
      },
      code: ({ className: codeClassName, children }) => {
        const text = String(children ?? '');
        const language = /language-([\w.+-]+)/.exec(codeClassName || '')?.[1] ?? '';
        const isInline = !codeClassName && !text.includes('\n');

        if (isInline) {
          return (
            <code className="rounded bg-base px-1.5 py-0.5 text-[12px] text-code-fg">
              {text}
            </code>
          );
        }

        return <CodeBlock code={text.replace(/\n$/, '')} language={language} copyLabel={copyLabel} lang={lang} />;
      },
    }),
    [copyLabel, lang, onOpenWorkspacePath]
  );

  return (
    <div className={`markdown-body text-sm leading-relaxed${className ? ` ${className}` : ''}`}>
      <ReactMarkdown
        remarkPlugins={onOpenWorkspacePath ? [remarkGfm, remarkMath, remarkWorkspaceFiles] : [remarkGfm, remarkMath]}
        rehypePlugins={[rehypeKatex]}
        urlTransform={markdownUrlTransform}
        components={markdownComponents}
      >
        {content}
      </ReactMarkdown>
    </div>
  );
});
