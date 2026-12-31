import { useState } from 'react';
import { version } from '../../package.json';
import { IS_LITE } from '../buildFlavor';
import license from '../../../../../LICENSE?raw';
import notices from '../../../../../THIRD_PARTY_NOTICES.md?raw';
import { MarkdownRenderer } from './MarkdownRenderer';
import { normalizeLang } from '../utils/i18n';
import { useSettingsDialog } from './settings/useSettingsDialog';

interface AboutModalProps {
  lang: string | undefined;
  onClose: () => void;
}

const labels = {
  en: {
    liteNotice: 'The notices cover both editions. Only the full edition bundles Tree-sitter, language servers and Node.js.',
    title: 'About CodePapr', close: 'Close', license: 'Project license', notices: 'Third-party notices',
    intro: 'CodePapr brings chat, code editing, project analysis and multi-agent collaboration into a local workspace.',
  },
  'zh-TW': {
    liteNotice: '聲明涵蓋兩個版本。只有完整版隨附 Tree-sitter、語言伺服器和 Node.js。',
    title: '關於 CodePapr', close: '關閉', license: '專案授權', notices: '第三方軟體聲明',
    intro: '在本機工作區與 AI 對話、編輯程式碼、分析專案，並讓多個 Agent 分工協作。',
  },
  'zh-CN': {
    liteNotice: '声明涵盖两个版本。只有完整版随附 Tree-sitter、语言服务器和 Node.js。',
    title: '关于 CodePapr', close: '关闭', license: '项目许可证', notices: '第三方软件声明',
    intro: '在本地工作区与 AI 对话、编辑代码、分析项目，并让多个 Agent 分工协作。',
  },
};

export function AboutModal({ lang, onClose }: AboutModalProps) {
  const locale = normalizeLang(lang);
  const c = labels[locale];
  const [section, setSection] = useState<'license' | 'notices'>('license');
  const { dialogProps, titleId } = useSettingsDialog(onClose);
  return (
    <div className="fixed inset-0 z-[60] flex items-center justify-center bg-overlay p-4" onClick={onClose}>
      <div {...dialogProps} onClick={(e) => e.stopPropagation()}
        className="flex max-h-[84vh] w-full max-w-xl flex-col rounded-2xl border border-line bg-base shadow-2xl">
        <div className="flex shrink-0 items-center gap-3 border-b border-line px-5 py-4">
          <img alt="" width={44} height={44} src="/icon.svg" />
          <div className="flex-1">
            <h2 id={titleId} className="text-base font-semibold text-fg">{c.title}{IS_LITE && ' Lite'}</h2>
            <p className="select-text font-mono text-xs text-fg-muted">v{version}</p>
          </div>
          <button type="button" onClick={onClose} aria-label={c.close}
            className="h-8 w-8 rounded-lg text-fg-muted hover:bg-hover hover:text-fg">✕</button>
        </div>
        <div className="shrink-0 px-5 pt-4">
          <p className="text-sm leading-relaxed text-fg-soft">{c.intro}</p>
          <p className="mt-2 text-xs text-fg-muted">Tauri 2 · React · TypeScript · Rust · Monaco Editor</p>
          <div className="mt-5 flex flex-wrap gap-1 border-b border-line pb-2">
            {(['license', 'notices'] as const).map((item) => (
              <button key={item} type="button" aria-pressed={section === item} onClick={() => setSection(item)}
                className={`rounded-lg px-3 py-2 text-xs font-medium ${
                  section === item ? 'bg-accent-bg text-accent-text' : 'text-fg-muted hover:bg-hover hover:text-fg'
                }`}>{c[item]}</button>
            ))}
          </div>
        </div>
        <div key={section} role="region" tabIndex={0} aria-label={c[section]}
          className="thin-scrollbar min-h-0 select-text overflow-auto px-5 py-4 text-xs leading-relaxed text-fg-muted">
          {section === 'license'
            ? <pre className="whitespace-pre-wrap break-words font-sans">{license.trim()}</pre>
            : <>
              {IS_LITE && <p className="mb-3 text-fg">{c.liteNotice}</p>}
              <MarkdownRenderer content={notices} lang={locale} />
            </>}
        </div>
      </div>
    </div>
  );
}
