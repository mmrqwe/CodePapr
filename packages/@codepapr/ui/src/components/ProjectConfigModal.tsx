import { errorMessage } from '@codepapr/common';
import { IS_LITE } from '../buildFlavor';
import { useCallback, useEffect, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import {
  PROJECT_AGENTS_FILE,
  DEFAULT_SEARCH_SKILL_NAME,
  getDefaultSearchSkillTemplate,
  DEFAULT_CHECK_COMMAND_NAME,
  getDefaultCheckCommandTemplate,
  parseSkillMarkdown,
} from '@codepapr/core';
import { getWorkspaceSelectionRevision, useAgentStore } from '../store/agentStore';
import { MonacoTextEditor } from './MonacoTextEditor';
import 'monaco-editor/esm/vs/editor/contrib/find/browser/findController';
import { getTranslation, type Lang } from '../utils/i18n';
import { isSkillId, isSkillPathSegment, skillMarkdownPath } from '../utils/skillsLock';
import { isMissingProjectFile, PROJECT_CONFIG_MAX_BYTES, projectFileError, queueSkillOperation, readProjectFile } from '../utils/projectConfigFiles';
import { deleteProjectSkill } from '../tools/marketSkillOperations';
import { useSettingsDialog } from './settings/useSettingsDialog';
import { useProjectConfigFile } from './useProjectConfigFile';
import { useUnsavedDraft } from '../hooks/useUnsavedDraft';
import { collectMarkdownFileNames, collectSkillEntryRefs } from '../utils/projectConfigLoader';

interface ProjectConfigModalProps {
  workspacePath: string;
  lang?: Lang;
  onClose: () => void;
  onOpenSkillMarket?: () => void;
  skillMarketOpen?: boolean;
}

interface ReadFileResult {
  path: string;
  content: string;
  bytes: number;
}

interface ListFilesEntry {
  path: string;
  name?: string;
  kind?: string;
  isDir?: boolean;
}

interface ListFilesResult {
  root: string;
  entries: ListFilesEntry[];
  truncated: boolean;
}

interface SkillEntryRefBase {
  id: string;
  displayName: string;
  rootPath: string;
  relativePath: string;
}

interface SkillEntryRef extends SkillEntryRefBase {
  skillName: string;
  description: string;
  enabled: boolean;
  bodyEmpty: boolean;
}

interface SkillMetadata {
  name: string;
  description: string;
  promptEmpty: boolean;
}

type ConfigTab = 'rules' | 'agents' | 'skills' | 'commands';

const AGENTS_DIR = '.CodePapr/agents';
const SKILLS_DIR = '.CodePapr/skills';
const SKILL_METADATA_MAX_BYTES = 8_192;
const COMMANDS_DIR = '.CodePapr/commands';

function createAgentTemplate(name: string): string {
  const safeName = name.trim() || 'helper';
  return [
    '---',
    `description: ${safeName} 负责审查当前改动、定位风险并给出最小修复建议`,
    'mode: subagent',
    'model: ',
    'temperature: 0.2',
    'tools:',
    '  read: true',
    '  grep: true',
    '  glob: true',
    '  list: true',
    ...(IS_LITE ? [] : ['  lsp: true', '  diagnostics: true']),
    '  git: true',
    '---',
    '',
    `你是 ${safeName}，一个只读代码审查子代理。`,
    '',
    '职责：',
    '- 阅读主代理委派的目标、相关文件和当前 diff。',
    '- 优先找真实 bug、行为回归、边界条件遗漏和缺失验证。',
    '- 给出最小修复建议，指出应修改的文件和验证命令。',
    '',
    '边界：',
    '- 默认不直接改文件；如果确实需要写入权限，把 write/edit/patch 加入 tools 白名单。',
    '- 不重复总结无关代码风格，只报告会影响正确性、可靠性或可维护性的发现。',
    '',
    '输出格式：',
    '1. Findings：按严重程度列出问题；没有问题就明确说未发现阻塞项。',
    '2. Suggested Fix：给出最小修改方向。',
    '3. Verification：列出建议运行的验证命令。',
  ].join('\n');
}

function createCommandTemplate(name: string, lang?: string): string {
  const safeName = name.trim() || DEFAULT_CHECK_COMMAND_NAME;
  if (safeName === DEFAULT_CHECK_COMMAND_NAME) {
    return getDefaultCheckCommandTemplate(lang);
  }
  return [
    '---',
    `description: ${safeName} 项目命令`,
    '---',
    '',
    `请处理：$ARGUMENTS`,
  ].join('\n');
}

function createSkillTemplate(name: string, lang?: string): string {
  if (name === DEFAULT_SEARCH_SKILL_NAME) {
    return getDefaultSearchSkillTemplate(lang);
  }
  return [
    '---',
    `name: ${name}`,
    `description: ${name} 可复用工作方法`,
    '---',
    `# ${name} Skill`,
    '',
    '写清这个 Skill 的适用场景、优先资料源、操作步骤和验证标准。',
  ].join('\n');
}

function defaultSkillDescription(name: string): string {
  return `项目 Skill ${name}`;
}

function skillLeafName(skillId: string): string {
  return skillId.split('/').filter(Boolean).pop() ?? skillId;
}

function readSkillMetadata(skillId: string, content: string): SkillMetadata {
  const fallbackName = skillLeafName(skillId);
  const parsed = parseSkillMarkdown(fallbackName, content);
  const resolvedName = parsed.name.trim() || fallbackName;
  return {
    name: resolvedName,
    description: parsed.description.trim() || defaultSkillDescription(resolvedName),
    promptEmpty: !parsed.prompt.trim(),
  };
}

function normalizeSkillEnabledById(value: Record<string, boolean> | undefined): Record<string, boolean> {
  if (!value) {
    return {};
  }

  return Object.fromEntries(
    Object.entries(value).filter(
      (entry): entry is [string, boolean] => typeof entry[0] === 'string' && typeof entry[1] === 'boolean'
    )
  );
}

function resolveSkillEnabled(skillId: string, skillEnabledById: Record<string, boolean>): boolean {
  return skillEnabledById[skillId] !== false;
}

function normalizeName(input: string): string {
  const value = input.trim().replace(/\.md$/i, '').replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '').slice(0, 64);
  return isSkillPathSegment(value) ? value : '';
}

export function unusedSkillDraftName(existingIds: readonly string[]): string {
  const taken = new Set(existingIds);
  for (const candidate of [DEFAULT_SEARCH_SKILL_NAME, 'docs', 'workflow', 'notes']) {
    if (!taken.has(candidate)) {
      return candidate;
    }
  }
  let index = 2;
  while (taken.has(`skill-${index}`)) {
    index += 1;
  }
  return `skill-${index}`;
}

function confirmUnsaved(lang?: Lang): boolean {
  const text =
    lang === 'en'
      ? 'You have unsaved changes. Discard them and continue?'
      : lang === 'zh-TW'
        ? '有未儲存的修改。放棄後繼續？'
        : '有未保存的修改。丢弃后继续？';
  return typeof window !== 'undefined' && window.confirm(text);
}

function confirmDeleteItem(lang: Lang | undefined, name: string, skill = false): boolean {
  const text =
    lang === 'en'
      ? `Delete "${name}"? This cannot be undone.`
      : lang === 'zh-TW'
        ? `確定刪除「${name}」？此操作無法撤銷。`
        : `确定删除「${name}」？此操作无法撤销。`;
  const scope = lang === 'en' ? 'Only the selected source and registered resources will be deleted. Other files and folders will be kept.'
    : lang === 'zh-TW' ? '只刪除選取的來源檔案和已登記的資源，保留其他檔案和目錄。'
    : '只删除所选源文件和已登记的资源，保留其他文件和目录。';
  return typeof window !== 'undefined' && window.confirm(skill ? `${text}\n${scope}` : text);
}

function confirmOverwriteItem(lang: Lang | undefined, name: string): boolean {
  const text =
    lang === 'en'
      ? `"${name}" already exists. Overwriting will replace the current file. Continue?`
      : lang === 'zh-TW'
        ? `「${name}」已存在。覆蓋將取代現有內容。繼續？`
        : `「${name}」已存在。覆盖将替换现有内容。继续？`;
  return typeof window !== 'undefined' && window.confirm(text);
}

function truncatedSkillsListHint(lang?: Lang): string {
  if (lang === 'en') {
    return 'The Skill list was truncated. Some skills may be missing.';
  }
  if (lang === 'zh-TW') {
    return 'Skill 列表被截斷，部分 Skill 可能未顯示。';
  }
  return 'Skill 列表被截断，部分 Skill 可能未显示。';
}

function emptySkillBodyHint(lang?: Lang): string {
  if (lang === 'en') {
    return 'Body is empty; this skill is not injected into the model catalog.';
  }
  if (lang === 'zh-TW') {
    return '正文為空，不會注入模型 Skill 目錄。';
  }
  return '正文为空，不会注入模型 Skill 目录。';
}

export function ProjectConfigModal(props: ProjectConfigModalProps) {
  return <ProjectConfigContent key={props.workspacePath} {...props} />;
}

function ProjectConfigContent({
  workspacePath,
  lang,
  onClose,
  onOpenSkillMarket,
  skillMarketOpen = false,
}: ProjectConfigModalProps) {
  const settingsLang = useAgentStore(state => state.settings.lang);
  const language = lang ?? settingsLang;
  const t = getTranslation(language);
  const [activeTab, setActiveTab] = useState<ConfigTab>('rules');
  const [agentFiles, setAgentFiles] = useState<string[]>([]);
  const [selectedAgentFile, setSelectedAgentFile] = useState<string | null>(null);
  const [newAgentName, setNewAgentName] = useState('reviewer');
  const [skillEntries, setSkillEntries] = useState<SkillEntryRef[]>([]);
  const [selectedSkillName, setSelectedSkillName] = useState<string | null>(null);
  const [newSkillName, setNewSkillName] = useState(DEFAULT_SEARCH_SKILL_NAME);
  const [commandFiles, setCommandFiles] = useState<string[]>([]);
  const [selectedCommandFile, setSelectedCommandFile] = useState<string | null>(null);
  const [newCommandName, setNewCommandName] = useState(DEFAULT_CHECK_COMMAND_NAME);
  // Unopened tabs have no entry. null is loading, an empty string means loaded.
  const [listStatus, setListStatus] = useState<Partial<Record<ConfigTab, string | null>>>({ rules: '' });
  const [isSaving, setIsSaving] = useState(false);
  const [status, setStatus] = useState('');
  const [error, setError] = useState('');
  const [skillsListTruncated, setSkillsListTruncated] = useState(false);
  const wasSkillMarketOpen = useRef(false);
  const marketButton = useRef<HTMLButtonElement>(null);
  const mounted = useRef(false);
  const saving = useRef(false);

  const selectedAgentPath = selectedAgentFile ? `${AGENTS_DIR}/${selectedAgentFile}` : null;
  const selectedCommandPath = selectedCommandFile ? `${COMMANDS_DIR}/${selectedCommandFile}` : null;
  const selectedSkillEntry = skillEntries.find(entry => entry.id === selectedSkillName);
  const selectedSkillPath = selectedSkillEntry?.relativePath ?? null;
  const path = {
    rules: PROJECT_AGENTS_FILE,
    agents: selectedAgentPath,
    commands: selectedCommandPath,
    skills: skillMarketOpen ? null : selectedSkillPath,
  }[activeTab];
  const editor = useProjectConfigFile(workspacePath, path, language);
  useUnsavedDraft(editor.dirty);
  const message = editor.error || error || listStatus[activeTab];
  const isLoading = listStatus[activeTab] === null;
  const readOnly = !editor.ready || isSaving;
  const commands = activeTab === 'commands';
  const files = commands ? commandFiles : agentFiles;

  const finishList = useCallback((tab: ConfigTab, failure?: unknown) => {
    const reason = failure && !isMissingProjectFile(failure) ? errorMessage(failure) : '';
    setListStatus(prev => ({ ...prev, [tab]: reason }));
  }, []);

  const loadNames = async (dir: typeof AGENTS_DIR | typeof COMMANDS_DIR) => {
    if (!workspacePath) return;
    const tab = dir === AGENTS_DIR ? 'agents' : 'commands';
    const setNames = dir === AGENTS_DIR ? setAgentFiles : setCommandFiles;
    const setSelected = dir === AGENTS_DIR ? setSelectedAgentFile : setSelectedCommandFile;
    try {
      const result = await invoke<ListFilesResult>('list_workspace_files', {
        workspacePath, relativePath: dir, maxDepth: 1,
      });
      const names = collectMarkdownFileNames(result.entries);
      setNames(names);
      setSelected(current => current && names.includes(current) ? current : names[0] ?? null);
      finishList(tab);
    } catch (err) {
      finishList(tab, err);
      setNames([]);
      setSelected(null);
    }
  };

  const loadSkillNames = useCallback(async () => {
    if (!workspacePath || !mounted.current) return;
    let result: ListFilesResult;
    try {
      result = await invoke<ListFilesResult>('list_workspace_files', {
        workspacePath,
        relativePath: SKILLS_DIR,
        maxDepth: 10,
      });
      if (!mounted.current) return;
      setSkillsListTruncated(Boolean(result.truncated));
      const enabledById = normalizeSkillEnabledById(useAgentStore.getState().skillEnabledById);
      const refs = collectSkillEntryRefs(result.entries).filter(entry => isSkillId(entry.id));
      const entries = await Promise.all(
        refs.map(async (entry) => {
          try {
            const file = await invoke<ReadFileResult>('read_text_file', {
              workspacePath,
              relativePath: entry.relativePath,
              maxBytes: SKILL_METADATA_MAX_BYTES,
            });
            const metadata = readSkillMetadata(entry.id, file.content);
            return {
              ...entry,
              skillName: metadata.name,
              description: metadata.description,
              enabled: resolveSkillEnabled(entry.id, enabledById),
              bodyEmpty: metadata.promptEmpty,
            };
          } catch {
            return {
              ...entry,
              skillName: entry.displayName,
              description: defaultSkillDescription(entry.displayName),
              enabled: resolveSkillEnabled(entry.id, enabledById),
              bodyEmpty: false,
            };
          }
        })
      );
      const names = entries.map((entry) => entry.id);

      setSkillEntries(entries);
      setSelectedSkillName((current) => (current && names.includes(current) ? current : names[0] ?? null));
      setNewSkillName((current) => {
        if (current !== DEFAULT_SEARCH_SKILL_NAME) {
          return current;
        }
        return unusedSkillDraftName(names);
      });
      finishList('skills');
    } catch (err) {
      finishList('skills', err);
      setSkillEntries([]);
      setSelectedSkillName(null);
      setSkillsListTruncated(false);
    }
  }, [workspacePath, finishList]);

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  useEffect(() => {
    if (wasSkillMarketOpen.current && !skillMarketOpen) {
      // The lazy market can temporarily hide this dialog while loading.
      marketButton.current?.focus({ preventScroll: true });
      setListStatus(prev => ({ ...prev, skills: null }));
      void queueSkillOperation(workspacePath, loadSkillNames);
    }
    wasSkillMarketOpen.current = skillMarketOpen;
  }, [skillMarketOpen, loadSkillNames, workspacePath]);

  const requestLeaveCurrentEditor = (): boolean => {
    if (saving.current || (editor.dirty && !confirmUnsaved(language))) return false;
    setError('');
    setStatus('');
    return true;
  };

  const loadConfigTab = (tab: ConfigTab) => {
    if (!workspacePath || tab === 'rules' || listStatus[tab] === null || listStatus[tab] === '') return;
    setListStatus(prev => ({ ...prev, [tab]: null }));
    if (tab === 'skills') void queueSkillOperation(workspacePath, loadSkillNames);
    else void loadNames(tab === 'agents' ? AGENTS_DIR : COMMANDS_DIR);
  };

  const selectConfigTab = (tab: ConfigTab) => {
    if (tab === activeTab || !requestLeaveCurrentEditor()) return;
    setActiveTab(tab);
    loadConfigTab(tab);
  };

  const requestClose = () => {
    if (requestLeaveCurrentEditor()) onClose();
  };

  const { dialogProps, titleId } = useSettingsDialog(requestClose);
  const tabs: [ConfigTab, string][] = [
    ['rules', t.projectConfigRulesTab],
    ['agents', t.projectConfigAgentsTab],
    ['skills', t.projectConfigSkillsTab],
    ['commands', t.projectConfigCommandsTab],
  ];

  const runChange = async (run: (active: () => boolean) => Promise<{ path: string; status: string } | void>) => {
    if (saving.current || !workspacePath) return;
    const revision = getWorkspaceSelectionRevision();
    const active = () => mounted.current && revision === getWorkspaceSelectionRevision();
    saving.current = true;
    setIsSaving(true);
    setError('');
    setStatus('');
    try {
      const change = activeTab === 'skills'
        ? await queueSkillOperation(workspacePath, async () => { if (active()) return run(active); })
        : await run(active);
      // _loadProjectConfig 可能需要再次排队创建默认 Skill，必须在本次写入出队后执行。
      if (change && active()) {
        const store = useAgentStore.getState();
        store.noteWorkspaceMutation([change.path]);
        await store._loadProjectConfig(workspacePath);
        if (active()) setStatus(change.status);
      }
    } catch (err) {
      if (active()) setError(projectFileError(err, language));
    } finally {
      saving.current = false;
      setIsSaving(false);
    }
  };

  const readCurrent = (relativePath: string) => readProjectFile(invoke, workspacePath, relativePath, PROJECT_CONFIG_MAX_BYTES, language);

  const save = () => runChange(async active => {
    if (!path || !editor.ready) return;
    // The editor must be able to reopen the entire file it has just written.
    if (editor.content.length > PROJECT_CONFIG_MAX_BYTES ||
        new TextEncoder().encode(editor.content).byteLength > PROJECT_CONFIG_MAX_BYTES) {
      throw new Error(t.projectConfigTooLarge.replace('{limit}', PROJECT_CONFIG_MAX_BYTES.toLocaleString(language)));
    }
    const current = await readCurrent(path);
    if (!active() || (current !== editor.original && current !== editor.content && !confirmOverwriteItem(language, path))) return;
    await invoke('write_text_file', {
      workspacePath, relativePath: path, content: editor.content, expectedOriginal: { content: current },
    });
    if (!active()) return;
    editor.markSaved();
    if (activeTab === 'skills') await loadSkillNames();
    return { path, status: t.projectConfigSaved };
  });

  const create = () => runChange(async active => {
    if (activeTab === 'rules') return;
    const skill = activeTab === 'skills';
    const agent = activeTab === 'agents';
    const name = normalizeName(skill ? newSkillName : agent ? newAgentName : newCommandName);
    if (!name) {
      setError(skill ? t.projectConfigInvalidSkillName : agent ? t.projectConfigInvalidAgentName : t.projectConfigInvalidCommandName);
      return;
    }
    if (editor.dirty && !confirmUnsaved(language)) return;

    // 目录列表可能被截断或已过时，创建时必须核对磁盘上的真实目标。
    const canonical = `${name}.md`;
    const file = files.includes(canonical) ? canonical : files.find(item => item.slice(0, -3) === name) ?? canonical;
    let relativePath = skill
      ? skillEntries.find(entry => entry.id === name)?.relativePath ?? skillMarkdownPath(name)
      : `${agent ? AGENTS_DIR : COMMANDS_DIR}/${file}`;
    let existing = await readCurrent(relativePath);
    if (skill && existing === null && relativePath === skillMarkdownPath(name)) {
      const flat = `${SKILLS_DIR}/${name}.md`;
      existing = await readCurrent(flat);
      if (existing !== null) relativePath = flat;
    }
    if (!active() || (existing !== null && !confirmOverwriteItem(language, name))) return;
    const content = skill ? createSkillTemplate(name, language)
      : agent ? createAgentTemplate(name) : createCommandTemplate(name, language);
    await invoke('write_text_file', { workspacePath, relativePath, content, expectedOriginal: { content: existing } });
    if (!active()) return;
    if (skill) useAgentStore.getState().setSkillEnabledState(name, true);
    if (skill) {
      await loadSkillNames();
      setSelectedSkillName(name);
      setNewSkillName(unusedSkillDraftName([...skillEntries.map(entry => entry.id), name]));
    } else {
      await loadNames(agent ? AGENTS_DIR : COMMANDS_DIR);
      if (agent) {
        setSelectedAgentFile(file);
        setNewAgentName('helper');
      } else {
        setSelectedCommandFile(file);
        setNewCommandName(DEFAULT_CHECK_COMMAND_NAME);
      }
    }
    if (relativePath === path) editor.reload();
    return { path: relativePath, status: skill ? t.projectConfigSkillCreated : agent ? t.projectConfigAgentCreated : t.projectConfigCommandCreated };
  });

  const remove = () => runChange(async active => {
    if (!path || !editor.ready || activeTab === 'rules') return;
    const skill = activeTab === 'skills';
    const agent = activeTab === 'agents';
    const name = skill ? selectedSkillName : agent ? selectedAgentFile : `/${selectedCommandFile?.slice(0, -3)}`;
    if (!name || !confirmDeleteItem(language, name, skill)) return;
    let deletedPath = path;
    if (skill && selectedSkillEntry) {
      const target = await deleteProjectSkill({
        invoke, workspacePath, active, definitions: skillEntries,
      }, selectedSkillEntry, editor.original);
      if (!target || !active()) return;
      deletedPath = target;
      useAgentStore.getState().setSkillEnabledState(name, null);
    } else {
      const current = await readCurrent(path);
      if (!active()) return;
      const deleted = current !== null && current === editor.original && await invoke<boolean>('delete_workspace_file', {
        workspacePath, relativePath: path, expectedOriginal: { content: current },
      });
      if (!deleted) {
        const reason = language === 'en' ? 'File changed or removed. Reopen it before deleting.'
          : language === 'zh-TW' ? '檔案已變更或移除，請重新開啟後再刪除。' : '文件已变更或移除，请重新打开后再删除。';
        throw new Error(`${reason} · ${path}`);
      }
    }
    if (!active()) return;
    if (skill) await loadSkillNames();
    else await loadNames(agent ? AGENTS_DIR : COMMANDS_DIR);
    return { path: deletedPath, status: skill ? t.projectConfigSkillDeleted : agent ? t.projectConfigAgentDeleted : t.projectConfigCommandDeleted };
  });

  const toggleSkillEnabled = (skillId: string, enabled: boolean) => runChange(async active => {
    if (!active()) return;
    useAgentStore.getState().setSkillEnabledState(skillId, enabled);
    setSkillEntries(current => current.map(entry => entry.id === skillId ? { ...entry, enabled } : entry));
    setStatus(enabled ? t.projectConfigSkillEnabled : t.projectConfigSkillDisabled);
  });

  const item = {
    agents: {
      value: newAgentName, setValue: setNewAgentName, placeholder: 'reviewer',
      title: t.projectConfigAgentsTab, description: t.projectConfigAgentDesc, dir: AGENTS_DIR,
      create: t.projectConfigCreateAgent, save: t.projectConfigSaveAgent, remove: t.projectConfigDeleteAgent,
    },
    commands: {
      value: newCommandName, setValue: setNewCommandName, placeholder: DEFAULT_CHECK_COMMAND_NAME,
      title: t.projectConfigCommandsTab, description: t.projectConfigCommandDesc, dir: COMMANDS_DIR,
      create: t.projectConfigCreateCommand, save: t.projectConfigSaveCommand, remove: t.projectConfigDeleteCommand,
    },
    skills: {
      value: newSkillName, setValue: setNewSkillName, placeholder: DEFAULT_SEARCH_SKILL_NAME,
      title: t.projectConfigSkillsTab, description: t.projectConfigSkillDesc, dir: SKILLS_DIR,
      create: t.projectConfigCreateSkill, save: t.projectConfigSaveSkill, remove: t.projectConfigDeleteSkill,
    },
    rules: null,
  }[activeTab];
  const description = item ? path ?? item.description : t.projectConfigRulesDesc;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-overlay p-4 backdrop-blur-sm">
      <div {...dialogProps} className="flex h-full max-h-[86vh] w-full max-w-5xl flex-col overflow-hidden rounded-2xl border border-line bg-base shadow-2xl">
        <div className="flex items-center justify-between gap-3 border-b border-line px-5 py-4">
          <div className="min-w-0">
            <h2 id={titleId} className="text-sm font-semibold text-fg">{t.projectConfigTitle}</h2>
            <p className="mt-1 truncate text-xs text-fg-muted">{workspacePath}</p>
          </div>
          <button
            type="button"
            onClick={requestClose}
            aria-label={t.appModalClose}
            className="text-lg leading-none text-fg-muted transition-colors hover:text-fg"
          >
            ×
          </button>
        </div>

        <div className="flex items-center gap-2 border-b border-line px-5 py-3">
          {tabs.map(([id, label]) => (
            <button
              key={id}
              type="button"
              aria-pressed={activeTab === id}
              onClick={() => selectConfigTab(id)}
              className={`shrink-0 rounded-lg border px-3 py-1.5 text-xs font-medium ${
                activeTab === id
                  ? 'border-accent-soft bg-accent-soft text-accent-text'
                  : 'border-line text-fg-muted hover:border-accent-soft hover:text-fg'
              }`}
            >
              {label}
            </button>
          ))}
          <div className="ml-auto flex min-w-0 items-center gap-2 text-xs">
            {(isLoading || editor.loading) && <span className="text-fg-muted">{t.loadingProject}</span>}
            {editor.dirty && !isSaving
              ? <span role="status" className="text-warn">{t.projectConfigUnsaved}</span>
              : !message && status && <span role="status" className="text-ok">{status}</span>}
          </div>
        </div>
        {message && (
          <div role="alert" aria-label={message} className="flex max-h-20 shrink-0 items-center gap-3 overflow-y-auto border-b border-danger-bg px-5 py-2 text-xs text-danger">
            <span className="break-words [overflow-wrap:anywhere]">{message}</span>
            {(editor.error || listStatus[activeTab]) && (
              <button type="button" disabled={isSaving} className="shrink-0 underline"
                onClick={editor.error ? editor.reload : () => loadConfigTab(activeTab)}>
                {t.onboardingRetry}
              </button>
            )}
          </div>
        )}

        <div className={`min-h-0 flex-1 overflow-hidden p-4 ${item ? 'grid grid-cols-[240px_minmax(0,1fr)] grid-rows-1 gap-4' : ''}`}>
          {item && (
            <div className="flex min-h-0 flex-col rounded-xl border border-line bg-base">
              <div className="border-b border-line p-3">
                <div className="flex items-center justify-between gap-2">
                  <div className="text-xs font-semibold text-fg">{item.title}</div>
                  {activeTab === 'skills' && onOpenSkillMarket && (
                    <button
                      type="button"
                      ref={marketButton}
                      onClick={() => {
                        if (!requestLeaveCurrentEditor()) return;
                        onOpenSkillMarket();
                      }}
                      className="rounded-lg border border-ok-bg px-2 py-1 text-[10px] font-medium text-ok transition-colors hover:bg-ok-bg"
                    >
                      {language === 'en' ? 'Browse Market' : language === 'zh-TW' ? '瀏覽市場' : '浏览市场'}
                    </button>
                  )}
                </div>
                <div className="mt-2 flex gap-2">
                  <input
                    aria-label={item.create}
                    value={item.value}
                    onChange={event => item.setValue(event.target.value)}
                    placeholder={item.placeholder}
                    disabled={isSaving}
                    className="min-w-0 flex-1 rounded-lg border border-line bg-base px-2 py-1.5 text-xs text-fg outline-none focus:border-accent-soft"
                  />
                  <button
                    type="button"
                    onClick={create}
                    disabled={isLoading || isSaving || !workspacePath}
                    className="rounded-lg border border-accent-soft px-2.5 py-1.5 text-xs font-medium text-accent-text transition-colors hover:border-accent disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    {item.create}
                  </button>
                </div>
              </div>
              <div className="min-h-0 flex-1 overflow-y-auto p-2">
                {activeTab === 'skills' ? <>
                  {skillsListTruncated && (
                    <div className="mb-2 rounded-lg border border-warn-bg bg-warn-bg px-2 py-1.5 text-[10px] leading-relaxed text-warn">
                      {truncatedSkillsListHint(language)}
                    </div>
                  )}
                  {skillEntries.length === 0 && (
                    <div className="px-2 py-6 text-center text-xs text-fg-dim">
                      {t.projectConfigNoSkills}
                    </div>
                  )}
                  {skillEntries.map((entry) => (
                    <button
                      key={entry.id}
                      aria-pressed={selectedSkillName === entry.id}
                      type="button"
                      onClick={() => {
                        if (entry.id === selectedSkillName) return;
                        if (!requestLeaveCurrentEditor()) return;
                        setSelectedSkillName(entry.id);
                      }}
                      title={entry.relativePath}
                      className={`mb-1 w-full overflow-hidden rounded-lg px-3 py-2 text-left text-xs transition-colors ${
                        selectedSkillName === entry.id
                          ? 'bg-accent-soft text-accent-text ring-1 ring-accent-soft ring-inset'
                          : 'text-fg-muted hover:bg-base hover:text-fg'
                      }`}
                    >
                      <div className="truncate font-medium">{entry.skillName}</div>
                      <div className="mt-1 flex items-center gap-2 text-[10px]">
                        <span className={entry.enabled ? 'text-ok' : 'text-fg-dim'}>
                          {entry.enabled ? t.projectConfigSkillEnabled : t.projectConfigSkillDisabled}
                        </span>
                        {entry.skillName !== entry.id && (
                          <span className="truncate text-fg-muted">{entry.id}</span>
                        )}
                      </div>
                      <div className="mt-1 truncate text-[10px] text-fg-muted">{entry.description}</div>
                      {entry.bodyEmpty && (
                        <div className="mt-1 text-[10px] leading-snug text-warn">
                          {emptySkillBodyHint(language)}
                        </div>
                      )}
                    </button>
                  ))}
                </> : <>
                  {files.length === 0 && (
                    <div className="px-2 py-6 text-center text-xs text-fg-dim">
                      {commands ? t.projectConfigNoCommands : t.projectConfigNoAgents}
                    </div>
                  )}
                  {files.map(file => {
                    const selected = file === (commands ? selectedCommandFile : selectedAgentFile);
                    return (
                      <button
                        key={file}
                        type="button"
                        onClick={() => {
                          if (selected || !requestLeaveCurrentEditor()) return;
                          if (commands) setSelectedCommandFile(file);
                          else setSelectedAgentFile(file);
                        }}
                        aria-pressed={selected}
                        title={`${item.dir}/${file}`}
                        className={`mb-1 w-full truncate rounded-lg px-3 py-2 text-left text-xs transition-colors ${
                          selected
                            ? 'bg-accent-soft text-accent-text ring-1 ring-accent-soft ring-inset'
                            : 'text-fg-muted hover:bg-base hover:text-fg'
                        }`}
                      >
                        {commands && '/'}{file.slice(0, -3)}
                      </button>
                    );
                  })}
                </>}
              </div>
            </div>
          )}

          <div className="flex h-full min-h-0 flex-col gap-3">
            <div className="flex items-center justify-between gap-3">
              <div className="flex min-w-0 items-center gap-3">
                {activeTab === 'skills' && selectedSkillEntry && (
                  <label className="flex shrink-0 items-center gap-2 text-xs text-fg-soft">
                    <input
                      type="checkbox"
                      aria-label={`${t.projectConfigSkillEnabled}: ${selectedSkillEntry.id}`}
                      checked={selectedSkillEntry.enabled}
                      disabled={readOnly}
                      onChange={(event) => void toggleSkillEnabled(selectedSkillEntry.id, event.target.checked)}
                      className="h-3.5 w-3.5 rounded border border-line-strong bg-base"
                    />
                    <span>{t.projectConfigSkillEnabled}</span>
                  </label>
                )}
                <div className="min-w-0 truncate text-xs text-fg-muted" title={description}>{description}</div>
              </div>
              <div className="flex shrink-0 items-center gap-2">
                <button
                  type="button"
                  onClick={save}
                  aria-keyshortcuts="Control+S Meta+S"
                  disabled={readOnly}
                  className="rounded-lg border border-accent-soft px-3 py-1.5 text-xs font-medium text-accent-text transition-colors hover:border-accent disabled:cursor-not-allowed disabled:opacity-50"
                >
                  {isSaving ? t.projectConfigSaving : item?.save ?? t.projectConfigSaveRules}
                </button>
                {item && (
                  <button
                    type="button"
                    onClick={remove}
                    disabled={readOnly}
                    className="rounded-lg border border-danger-bg px-3 py-1.5 text-xs font-medium text-danger transition-colors hover:border-danger disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    {item.remove}
                  </button>
                )}
              </div>
            </div>
            <div className="min-h-0 flex-1" onKeyDownCapture={event => {
              if (event.defaultPrevented || event.nativeEvent.isComposing || event.keyCode === 229 ||
                  event.altKey || event.shiftKey || !(event.ctrlKey || event.metaKey) || event.key.toLowerCase() !== 's') return;
              event.preventDefault();
              event.stopPropagation();
              if (!readOnly && !event.repeat) void save();
            }}>
              <MonacoTextEditor
                closeAction={{ label: t.appModalClose, run: requestClose }}
                value={editor.content}
                onChange={editor.onChange}
                language="markdown"
                minHeight={0}
                readOnly={readOnly}
                ariaLabel={item?.title ?? t.projectConfigRulesTab}
                modelPath={path ?? `${item?.dir}/new.md`}
              />
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
