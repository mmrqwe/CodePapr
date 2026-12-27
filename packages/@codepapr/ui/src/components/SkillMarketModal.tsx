import { useEffect, useLayoutEffect, useState, useRef, useMemo } from 'react';
import { errorMessage } from '@codepapr/common';
import { invoke } from '@tauri-apps/api/core';
import { getWorkspaceSelectionRevision, useAgentStore } from '../store/agentStore';
import { fetchSkillListings, listSkillTags, searchSkills } from '../tools/marketSkillApi';
import { planSkillInstall } from '../tools/marketSkillInstall';
import { changeMarketSkill } from '../tools/marketSkillOperations';
import { projectFileError, queueSkillOperation } from '../utils/projectConfigFiles';
import type { SkillMarketListing } from '../utils/marketSkillTypes';
import { useSettingsDialog } from './settings/useSettingsDialog';
import { skillMarketText } from './skillMarket/text';
import { ListingCard, SkeletonCard, SkillDetail } from './skillMarket/SkillCards';
import { collectDefinitionIds, emptySkillsLock, isSkillListingInstalled, loadSkillsLock } from '../utils/skillsLock';

interface SkillMarketModalProps {
  onClose: () => void;
}

/** N20：重装会覆盖本地 SKILL.md（用户可能改过 frontmatter/正文）——
 *  必须弹确认，绝不静默覆盖。返回用户是否同意。 */
export function confirmSkillOverwrite(lang: string | undefined, title: string): boolean {
  const confirmText =
    lang === 'en'
      ? `"${title}" is already installed. Reinstalling will overwrite your local changes (including edits to its SKILL.md). Continue?`
      : lang === 'zh-TW'
        ? `「${title}」已安裝。重新安裝將覆蓋本地修改（包括對 SKILL.md 的編輯）。繼續？`
        : `「${title}」已安装。重新安装将覆盖本地修改（包括对 SKILL.md 的编辑）。继续？`;
  return typeof window !== 'undefined' && window.confirm(confirmText);
}

export function confirmSkillUninstall(lang: string | undefined, title: string): boolean {
  const confirmText =
    lang === 'en'
      ? `Uninstall "${title}"? Only registered files (or the source file of a legacy skill) will be deleted. Other files and folders will be kept.`
      : lang === 'zh-TW'
        ? `卸載「${title}」？只刪除已登記的檔案，舊版 Skill 僅刪除來源檔案。保留其他檔案和目錄。`
        : `卸载「${title}」？只删除已登记的文件，旧版 Skill 仅删除源文件。保留其他文件和目录。`;
  return typeof window !== 'undefined' && window.confirm(confirmText);
}

export function SkillMarketModal({ onClose }: SkillMarketModalProps) {
  const workspacePath = useAgentStore(s => s.workspacePath);
  return <SkillMarketContent key={workspacePath} onClose={onClose} workspacePath={workspacePath} />;
}

function SkillMarketContent({ onClose, workspacePath }: SkillMarketModalProps & { workspacePath: string | null }) {
  const lang = useAgentStore(s => s.settings.lang);
  const skillDefinitions = useAgentStore(s => s._skillDefinitions);
  const c = skillMarketText(lang);
  const [listings, setListings] = useState<SkillMarketListing[]>([]);
  const [searchQuery, setSearchQuery] = useState('');
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState('');
  const [unavailable, setUnavailable] = useState(0);
  const [attempt, setAttempt] = useState(0);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [lock, setLock] = useState(emptySkillsLock);
  const [toastMessage, setToastMessage] = useState('');
  const [selectedTag, setSelectedTag] = useState<string | null>(null);
  const toastTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const mounted = useRef(false);
  const pending = useRef(new Set<string>());
  const [actions, setActions] = useState(new Map<string, { pending?: 'install' | 'uninstall'; error?: string }>());
  const definitionIds = useMemo(() => collectDefinitionIds(skillDefinitions, lock), [skillDefinitions, lock]);

  const showToast = (message: string) => {
    if (toastTimer.current) clearTimeout(toastTimer.current);
    setToastMessage(message);
    toastTimer.current = setTimeout(() => setToastMessage(''), 3_000);
  };

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      if (toastTimer.current) clearTimeout(toastTimer.current);
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    setIsLoading(true);
    setError('');
    setUnavailable(0);
    void Promise.resolve()
      .then(async () => {
        if (cancelled) return;
        const readLock = workspacePath
          ? queueSkillOperation(workspacePath, () => loadSkillsLock(invoke, workspacePath))
          : emptySkillsLock();
        const catalog = fetchSkillListings({
          forceRefresh: attempt > 0,
          onPartial: count => { if (!cancelled) setUnavailable(count); },
        });
        const [nextLock, result] = await Promise.all([readLock, catalog]);
        if (cancelled) return;
        setLock(nextLock);
        setListings(result);
      })
      .catch(err => { if (!cancelled) setError(errorMessage(err) || c.error); })
      .finally(() => { if (!cancelled) setIsLoading(false); });
    return () => { cancelled = true; };
  }, [workspacePath, attempt, c.error]);

  const change = async (listing: SkillMarketListing, action: 'install' | 'uninstall') => {
    if (!workspacePath) return showToast(c.noWorkspace);
    const id = listing.id;
    if (pending.current.has(id)) return;
    if (action === 'uninstall' && !confirmSkillUninstall(lang, listing.title)) return;
    pending.current.add(id);
    setActions(prev => new Map(prev).set(id, { pending: action }));
    setToastMessage('');
    const revision = getWorkspaceSelectionRevision();
    const current = () => revision === getWorkspaceSelectionRevision() &&
      workspacePath === useAgentStore.getState().workspacePath;
    const active = () => mounted.current && current();
    let failure: string | undefined;
    try {
      // 下载不占用项目队列。开始落盘之前可以取消，之后在原工作区收尾。
      const planned = action === 'install' ? await planSkillInstall(listing.name, listing.sourceRepo) : null;
      if (!active()) return;
      if (planned && !planned.ok) throw new Error(planned.error || c.installError);
      const plan = planned?.plan ?? null;
      const result = await queueSkillOperation(workspacePath, async () => {
        const store = useAgentStore.getState();
        const changed = await changeMarketSkill({
          invoke, workspacePath, active, definitions: store._skillDefinitions,
        }, listing, plan, () => confirmSkillOverwrite(lang, listing.title));
        if (!changed || !current()) return null;
        if (mounted.current) setLock(changed.lock);
        for (const removed of changed.removed) store.setSkillEnabledState(removed, null);
        store.noteWorkspaceMutation(changed.paths);
        return changed;
      });
      if (!result || !current()) return;
      // 配置重载本身也可能要排队创建默认 Skill。
      await useAgentStore.getState()._loadProjectConfig(workspacePath);
      if (!active()) return;
      if (!plan) showToast(c.uninstallSuccess(listing.title));
      else if (plan.skillFiles.length > 1) showToast(c.installMany(listing.title, plan.skillFiles.length, plan.extraFiles.length));
      else if (plan.extraFiles.length > 0) showToast(c.installWithResources(listing.title, plan.extraFiles.length));
      else showToast(`${listing.title} ${c.installSuccess}`);
    } catch (err) {
      failure = projectFileError(err, lang) || c.installError;
    } finally {
      pending.current.delete(id);
      if (mounted.current) setActions(prev => new Map(prev).set(id, { error: current() ? failure : undefined }));
    }
  };

  const listingProps = (listing: SkillMarketListing) => ({
    listing,
    isInstalled: isSkillListingInstalled(listing, lock, definitionIds),
    isInstalling: actions.get(listing.id)?.pending === 'install',
    isUninstalling: actions.get(listing.id)?.pending === 'uninstall',
    installError: actions.get(listing.id)?.error,
    onInstall: () => void change(listing, 'install'),
    onUninstall: () => void change(listing, 'uninstall'),
    c,
  });

  const availableTags = useMemo(() => listSkillTags(listings), [listings]);

  const filteredListings = useMemo(() => {
    return searchSkills(listings, searchQuery, selectedTag);
  }, [listings, searchQuery, selectedTag]);
  const selectedListing = filteredListings.find(listing => listing.id === selectedId);
  const trigger = useRef<HTMLButtonElement | null>(null);
  const closeDetail = () => setSelectedId(null);
  const { dialogProps, titleId } = useSettingsDialog(selectedListing ? closeDetail : onClose);
  useLayoutEffect(() => {
    if (selectedListing) return;
    if (selectedId) {
      // Filtering away a listing should not reopen it when clearing the filter.
      setSelectedId(null);
    } else if (trigger.current?.isConnected) {
      trigger.current.focus();
    }
    trigger.current = null;
  }, [selectedId, selectedListing]);

  return (
    <div className="fixed inset-0 z-[60] flex items-center justify-center bg-overlay backdrop-blur-sm">
      <div {...dialogProps} className="flex h-[90vh] w-[min(96vw,1100px)] flex-col overflow-hidden rounded-3xl border border-line bg-raised shadow-2xl outline-none">
        {/* Header */}
        <div className="flex items-center justify-between border-b border-line px-6 py-4">
          <div className="flex items-center gap-3">
            <h2 id={titleId} className="text-lg font-semibold text-fg">{c.title}</h2>
            <span className="rounded-lg border border-purple-500/30 bg-purple-500/10 px-2 py-1 text-[10px] font-semibold text-purple-200">{c.agentuse}</span>
            {!workspacePath && (
              <span className="rounded-lg border border-warn-bg bg-warn-bg px-2 py-1 text-[10px] text-warn">{c.noWorkspaceOpen}</span>
            )}
          </div>
          <button type="button" onClick={onClose} aria-label={c.close} title={c.close} className="text-2xl leading-none text-fg-muted hover:text-fg-soft">×</button>
        </div>

        {/* Search */}
        <div className="border-b border-line px-6 py-3">
          <div className="relative">
            <svg className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-fg-muted" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
              <circle cx="11" cy="11" r="8" />
              <path d="M21 21l-4.35-4.35" />
            </svg>
            <input
              type="text"
              aria-label={c.search}
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder={c.search}
              className="w-full rounded-xl border border-line bg-base py-2 pl-9 pr-3 text-sm text-fg placeholder:text-fg-muted focus:border-purple-500/60 focus:outline-none"
            />
          </div>
          {availableTags.length > 0 && (
            <div role="group" aria-label={c.tags} className="mt-2 flex max-h-[min(5rem,14dvh)] flex-wrap gap-1.5 overflow-y-auto overscroll-contain scrollbar-thin">
              <button
                type="button"
                aria-pressed={selectedTag === null}
                onClick={() => setSelectedTag(null)}
                className={`rounded-md border px-2 py-0.5 text-[10px] ${
                  selectedTag === null
                    ? 'border-purple-500/50 bg-purple-500/15 text-purple-100'
                    : 'border-line text-fg-muted hover:border-purple-500/40'
                }`}
              >
                {c.allTags}
              </button>
              {availableTags.map((tag) => (
                <button
                  key={tag}
                  type="button"
                  aria-pressed={selectedTag === tag}
                  onClick={() => setSelectedTag((current) => (current === tag ? null : tag))}
                  className={`max-w-full break-all rounded-md border px-2 py-0.5 text-[10px] ${
                    selectedTag === tag
                      ? 'border-purple-500/50 bg-purple-500/15 text-purple-100'
                      : 'border-line text-fg-muted hover:border-purple-500/40'
                  }`}
                >
                  {tag}
                </button>
              ))}
            </div>
          )}
        </div>

        {/* Content */}
        <div className="flex min-h-0 flex-1 overflow-hidden">
          <div className={`h-full min-w-0 flex-1 overflow-y-auto px-6 py-5 ${selectedListing ? 'hidden md:block' : ''}`}>
            {isLoading && (
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
                {Array.from({ length: 12 }).map((_, i) => (
                  <SkeletonCard key={i} />
                ))}
              </div>
            )}

            {error && (
              <div role="alert" className="flex min-h-full flex-col items-center justify-center gap-4 break-words">
                <p className="text-sm text-danger">{c.error}</p>
                <p className="text-xs text-fg-dim">{error}</p>
                <button
                  type="button"
                  onClick={() => setAttempt(prev => prev + 1)}
                  className="rounded-xl border border-danger-bg px-4 py-2 text-xs font-medium text-danger transition-colors hover:bg-danger-bg"
                >
                  {c.retry}
                </button>
              </div>
            )}

            {!isLoading && !error && unavailable > 0 && (
              <p role="status" className="mb-2 text-xs text-warn">{c.partial(unavailable)}</p>
            )}

            {!isLoading && !error && filteredListings.length === 0 && (
              <div className="flex h-64 items-center justify-center">
                <p className="text-sm text-fg-muted">{c.empty}</p>
              </div>
            )}

            {filteredListings.length > 0 && (
              <div className="grid grid-cols-[repeat(auto-fill,minmax(min(100%,265px),1fr))] gap-3">
                {filteredListings.map((listing) => (
                  <ListingCard
                    key={listing.id}
                    {...listingProps(listing)}
                    onSelect={(item, button) => {
                      trigger.current = button;
                      setSelectedId(item.id);
                    }}
                  />
                ))}
              </div>
            )}
          </div>

          {/* Detail slide-out */}
          {selectedListing && (
            <div className="h-full w-full border-l border-line bg-base md:w-[400px]">
              <SkillDetail
                key={selectedListing.id}
                {...listingProps(selectedListing)}
                onClose={closeDetail}
                onCloseModal={onClose}
              />
            </div>
          )}
        </div>

        {/* Toast */}
        {toastMessage && (
          <div role="status" className="pointer-events-none absolute bottom-4 left-1/2 -translate-x-1/2 rounded-2xl border border-purple-500/30 bg-purple-500/15 px-5 py-3 text-sm text-purple-100 shadow-lg backdrop-blur">
            {toastMessage}
          </div>
        )}
      </div>
    </div>
  );
}
