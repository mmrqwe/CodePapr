import { useEffect, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { errorMessage } from '@codepapr/common';
import { getDefaultAgentsTemplate, PROJECT_AGENTS_FILE } from '@codepapr/core';
import { PROJECT_CONFIG_MAX_BYTES, readProjectFile, waitForSkillOperations } from '../utils/projectConfigFiles';

interface Document {
  path: string;
  content: string;
  saved: string;
  original: string | null;
  error?: string;
}

/** 仅加载当前可见文档。选择变化时立即禁用保存，迟到的文件不得替换新草稿。 */
export function useProjectConfigFile(workspacePath: string, path: string | null, lang?: string) {
  const [document, setDocument] = useState<Document | null>(null);
  const [generation, setGeneration] = useState(0);
  const [initialLang] = useState(lang);
  const selected = document?.path === path ? document : null;

  useEffect(() => {
    setDocument(null);
    if (!workspacePath || !path) return;
    let cancelled = false;
    const read = async () => {
      if (path.startsWith('.CodePapr/skills/')) await waitForSkillOperations(workspacePath);
      if (cancelled) return;
      const original = await readProjectFile(invoke, workspacePath, path, PROJECT_CONFIG_MAX_BYTES, initialLang);
      if (original === null && path !== PROJECT_AGENTS_FILE) {
        throw new Error(`${path} · ${initialLang === 'en' ? 'File not found' : initialLang === 'zh-TW' ? '找不到檔案' : '找不到文件'}`);
      }
      const content = original ?? getDefaultAgentsTemplate(initialLang);
      if (!cancelled) setDocument({ path, original, content, saved: content });
    };
    void Promise.resolve().then(read).catch(error => {
      if (!cancelled) setDocument({ path, original: null, content: '', saved: '', error: errorMessage(error) || path });
    });
    return () => { cancelled = true; };
  }, [workspacePath, path, generation, initialLang]);

  const update = (patch: Partial<Document>) => {
    setDocument(current => current && current.path === path && !current.error ? { ...current, ...patch } : current);
  };

  return {
    ready: !!selected && !selected.error,
    loading: !!path && !selected,
    error: selected?.error,
    content: selected?.content ?? '',
    original: selected?.original ?? null,
    dirty: selected?.content !== selected?.saved,
    onChange: (content: string) => update({ content }),
    markSaved: () => {
      if (selected) update({ saved: selected.content, original: selected.content });
    },
    reload: () => {
      setDocument(null);
      setGeneration(prev => prev + 1);
    },
  };
}
