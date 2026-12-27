import { errorMessage } from '@codepapr/common';
import { useEffect, useMemo, useRef, useState, useCallback } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { save } from '@tauri-apps/plugin-dialog';
import { toast } from '../store/toastStore';
import { useAgentStore } from '../store/agentStore';
import { captureCharacterBindingTarget, getCharacterById, isCharacterBindingTargetSelected, useCharactersStore } from '../store/charactersStore';
import { createEmptyCharacter, type CharacterProfile, type VoiceConfig } from '../utils/characterTypes';
import { buildCharacterCardSpec, importCharacterCardFromFile } from '../utils/characterCard';
import { maybeInsertActiveCharacterGreeting } from '../utils/characterGreeting';
import { getTranslation, normalizeLang } from '../utils/i18n';
import { CharacterActivityPanel } from './CharacterActivityPanel';
import { CharacterBasics } from './character/CharacterBasics';
import { CharacterList, CharacterSummary } from './character/CharacterSummary';
import { CharacterVoice } from './character/CharacterVoice';
import { useSettingsDialog } from './settings/useSettingsDialog';
import { useUnsavedDraft } from '../hooks/useUnsavedDraft';

interface CharacterModalProps {
  onClose: () => void;
}

type CharacterTab = 'basic' | 'voice' | 'activity';
type Pending = 'save' | 'bind' | 'delete' | 'import' | 'model' | 'export';

function normalized(character: CharacterProfile): CharacterProfile {
  return {
    ...character,
    name: character.name.trim(),
    tags: [...new Set(character.tags.map((tag) => tag.trim()).filter(Boolean))],
  };
}

function withVoice(card: CharacterProfile, patch: Partial<VoiceConfig>): CharacterProfile {
  return { ...card, voice: { enabled: false, engine: 'gpt-sovits', speed: 1, ...card.voice, ...patch } };
}

export function CharacterModal({ onClose }: CharacterModalProps) {
  const lang = useAgentStore((state) => normalizeLang(state.settings.lang));
  const voiceFeatureEnabled = useAgentStore((state) => state.settings.experimentalVoice);
  const t = getTranslation(lang);
  const {
    characters,
    activeCharacterId,
    revision,
    loaded,
    loadCharacters,
    upsertCharacter,
    deleteCharacter,
    setActiveCharacter,
  } = useCharactersStore();
  const [editing, setEditing] = useState<CharacterProfile | null>(null);
  const editingRef = useRef(editing);
  editingRef.current = editing;
  const [importError, setImportError] = useState<string>('');
  const [activeTab, setActiveTab] = useState<CharacterTab>('basic');
  const [voiceUploading, setVoiceUploading] = useState(false);
  const [avatarLoading, setAvatarLoading] = useState(false);
  const [pending, setPending] = useState<Pending | null>(null);
  const pendingRef = useRef<Pending | null>(null);
  const [savedFlash, setSavedFlash] = useState<CharacterProfile | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const draftVersion = useRef(0);
  const savedSnapshot = useRef<CharacterProfile | null>(null);
  const [activityDirty, setActivityDirty] = useState(false);
  const savedFlashTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const isDirty = useCallback((card: CharacterProfile | null) => {
    const saved = savedSnapshot.current;
    if (!card || card === saved) return false;
    if (card.avatarDataUrl !== saved?.avatarDataUrl) return true;
    // Avoid copying the avatar for every comparison. Ignore save-generated timestamps.
    const text = (value: CharacterProfile) => JSON.stringify({ ...value, avatarDataUrl: null, updatedAt: null });
    return !saved || text(card) !== text(saved);
  }, []);

  useEffect(() => {
    if (!voiceFeatureEnabled) {
      setVoiceUploading(false);
      if (activeTab === 'voice') setActiveTab('basic');
    }
  }, [voiceFeatureEnabled, activeTab]);
  const hasChanges = useCallback(() => isDirty(editingRef.current) || activityDirty, [activityDirty, isDirty]);
  useUnsavedDraft(hasChanges);
  const confirmDiscard = useCallback(() => {
    if (!hasChanges()) return true;
    return typeof window === 'undefined' || window.confirm(t.characterUnsavedConfirm);
  }, [hasChanges, t.characterUnsavedConfirm]);

  useEffect(() => {
    void loadCharacters();
  }, [loadCharacters]);

  useEffect(
    () => () => {
      draftVersion.current += 1;
      if (savedFlashTimerRef.current) clearTimeout(savedFlashTimerRef.current);
    },
    []
  );
  const sortedCharacters = useMemo(() => {
    return characters.slice().sort((a, b) => a.name.localeCompare(b.name));
  }, [characters]);

  useEffect(() => {
    if (!loaded) return;
    if (editing) return;
    const active = characters.find((c) => c.id === activeCharacterId);
    const initial = active ?? sortedCharacters[0];
    if (!initial) return;
    setEditing(initial);
    savedSnapshot.current = initial;
  }, [loaded, characters, editing, activeCharacterId, sortedCharacters]);

  const selectDraft = useCallback((character: CharacterProfile) => {
    draftVersion.current += 1;
    setAvatarLoading(false);
    setVoiceUploading(false);
    setActivityDirty(false);
    setImportError('');
    setEditing(character);
    savedSnapshot.current = character;
  }, []);

  const handleNew = () => {
    if (!confirmDiscard()) return;
    setActiveTab('basic');
    selectDraft(createEmptyCharacter());
  };

  // Acquire the lock before another click can enter within the same render.
  const perform = async (action: Pending, run: () => Promise<void>) => {
    if (pendingRef.current) return;
    pendingRef.current = action;
    setPending(action);
    if (action === 'save' || action === 'bind') setSavedFlash(null);
    try {
      await run();
    } catch (error) {
      toast.error(`${t.characterSaveFailed}: ${errorMessage(error)}`);
    } finally {
      pendingRef.current = null;
      setPending(null);
    }
  };

  const handleImport = (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file || !confirmDiscard()) return;
    const version = draftVersion.current;
    const sameDraft = () => version === draftVersion.current && (!editing || editingRef.current === editing);
    void perform('import', async () => {
      setImportError('');
      try {
        const character = await importCharacterCardFromFile(file, (error) => {
          if (sameDraft()) toast.warning(`${t.characterAvatar}: ${errorMessage(error)}`);
        });
        if (!sameDraft()) return;
        const persisted = await upsertCharacter(character);
        if (!sameDraft()) return;
        if (!persisted) {
          setImportError(t.characterSaveFailed);
          return;
        }
        setActiveTab('basic');
        selectDraft(getCharacterById(character.id) ?? character);
      } catch (err) {
        if (sameDraft()) setImportError(`${t.characterImportFailed}: ${errorMessage(err)}`);
      }
    });
  };

  const showSavedFlash = (saved: CharacterProfile) => {
    setSavedFlash(saved);
    if (savedFlashTimerRef.current) clearTimeout(savedFlashTimerRef.current);
    savedFlashTimerRef.current = setTimeout(() => {
      savedFlashTimerRef.current = null;
      setSavedFlash(null);
    }, 1600);
  };

  const persistDraft = async (draft: CharacterProfile): Promise<boolean> => {
    if (!draft.name.trim()) {
      toast.error(t.characterNameRequired);
      return false;
    }
    const next = { ...normalized(draft), updatedAt: new Date().toISOString() };
    const version = draftVersion.current;
    if (!await upsertCharacter(next)) return false;
    const current = editingRef.current;
    if (current?.id !== next.id) return false;
    const saved = getCharacterById(next.id) ?? next;
    const unchanged = current === draft || (version !== draftVersion.current && !isDirty(current));
    savedSnapshot.current = saved;
    if (!unchanged) return false;
    setEditing((value) => value === current ? saved : value);
    if (version !== draftVersion.current) return false;
    toast.success(t.characterSaved);
    showSavedFlash(saved);
    return true;
  };

  const handleSave = () => {
    if (!editing || avatarLoading || voiceUploading) return;
    void perform('save', async () => { await persistDraft(editing); });
  };

  const handleDelete = (id: string) => {
    if (pendingRef.current || !window.confirm(t.characterDeleteConfirm)) return;
    void perform('delete', async () => {
      if (!await deleteCharacter(id) || editingRef.current?.id !== id) return;
      draftVersion.current += 1;
      setAvatarLoading(false);
      setVoiceUploading(false);
      setEditing(null);
    });
  };

  const handleEnable = (id: string) => {
    if (!editing || avatarLoading || voiceUploading) return;
    const target = captureCharacterBindingTarget();
    const enabling = activeCharacterId !== id;
    void perform('bind', async () => {
      if (enabling && isDirty(editing) && !await persistDraft(editing)) return;
      const bound = await setActiveCharacter(enabling ? id : null, target);
      if (bound && enabling && isCharacterBindingTargetSelected(target)) maybeInsertActiveCharacterGreeting();
    });
  };

  const handleSelectCharacter = useCallback((character: CharacterProfile) => {
    if (editingRef.current?.id === character.id) return;
    if (!confirmDiscard()) return;
    selectDraft(character);
  }, [confirmDiscard, selectDraft]);

  const handleRequestClose = () => {
    if (!confirmDiscard()) return;
    draftVersion.current += 1;
    onClose();
  };
  const { titleId, dialogProps } = useSettingsDialog(handleRequestClose);

  const handleExport = () => {
    if (!editing?.name.trim() || avatarLoading) return;
    void perform('export', async () => {
      try {
        const profile = normalized(editing);
        const safeName = profile.name.replace(/[^\p{L}\p{N}_-]/gu, '_') || 'character';
        const filePath = await save({
          title: t.characterExport,
          defaultPath: `${safeName}.png`,
          filters: [{ name: 'PNG Image', extensions: ['png'] }],
        });
        if (!filePath) return;
        const avatarDataUrl = profile.avatarPath && !profile.avatarDataUrl
          ? await invoke<string>('read_character_avatar', { filePath: profile.avatarPath })
          : profile.avatarDataUrl;
        await invoke('export_character_card', {
          jsonSpec: JSON.stringify(buildCharacterCardSpec(profile)), avatarDataUrl, savePath: filePath,
        });
        toast.success(t.characterExportSuccess);
      } catch (error) {
        toast.error(`${t.characterExportError}: ${errorMessage(error)}`);
      }
    });
  };

  const updateField = (patch: Partial<CharacterProfile>) => {
    setEditing((current) => (current && current.id === editing?.id ? { ...current, ...patch } : current));
  };

  const updateVoiceField = (patch: Partial<VoiceConfig>) => {
    setEditing((current) => current && current.id === editing?.id ? withVoice(current, patch) : current);
  };

  const handleModelReady = (fineTunedModelPath: string) => {
    if (!editing || editingRef.current?.id !== editing.id || pendingRef.current === 'delete') return;
    const patch = { fineTunedModelPath, sampleSteps: 4 };
    if (pendingRef.current || isDirty(editing)) {
      // A background event must never submit the user's unrelated draft.
      updateVoiceField(patch);
      return;
    }
    const stored = getCharacterById(editing.id);
    if (!stored || stored.voice?.fineTunedModelPath === fineTunedModelPath) return;
    const version = draftVersion.current;
    void perform('model', async () => {
      const next = { ...withVoice(stored, patch), updatedAt: new Date().toISOString() };
      const persisted = await upsertCharacter(next);
      if (version !== draftVersion.current || editingRef.current?.id !== stored.id) return;
      const saved = getCharacterById(stored.id) ?? next;
      if (persisted) savedSnapshot.current = saved;
      setEditing((current) => {
        if (!current || current.id !== stored.id) return current;
        return current === editing && persisted ? saved : withVoice(current, patch);
      });
    });
  };

  const isPersisted = Boolean(editing && characters.some((c) => c.id === editing.id));
  const characterTabs: CharacterTab[] = voiceFeatureEnabled ? ['basic', 'voice', 'activity'] : ['basic', 'activity'];
  const tabLabel = { basic: t.voiceTabBasic, voice: t.voiceTabVoice, activity: t.characterActivityTab };
  const activityNeedsSavedCard = activeTab === 'activity'
    && (!isPersisted || (!activityDirty && (avatarLoading || voiceUploading || isDirty(editing))));
  const disableSave = !!pending || avatarLoading || voiceUploading;

  return (
    <div className="fixed inset-0 z-50 flex select-none items-center justify-center bg-overlay backdrop-blur-sm animate-fade-in">
      <div {...dialogProps} className="flex max-h-[94vh] h-[94vh] w-[min(96vw,1480px)] flex-col overflow-hidden rounded-3xl border border-line bg-raised shadow-2xl">
        <div className="flex items-start justify-between border-b border-line px-7 py-5">
          <div>
            <h2 id={titleId} className="text-lg font-semibold text-fg">{t.charactersTitle}</h2>
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={handleNew}
              className="rounded-xl border border-accent-soft px-3 py-2 text-xs font-medium text-accent-text transition-colors hover:border-accent hover:bg-accent-soft"
            >
              {t.characterNew}
            </button>
            <button
              type="button"
              disabled={disableSave}
              onClick={() => fileInputRef.current?.click()}
              className="rounded-xl border border-line px-3 py-2 text-xs font-medium text-fg transition-colors hover:border-accent hover:text-fg"
            >
              {t.characterImport}
            </button>
            <input
              ref={fileInputRef}
              type="file"
              accept="image/png,application/json,.png,.json"
              onChange={handleImport}
              className="hidden"
            />
            <button
              onClick={handleRequestClose}
              title={t.cancel}
              aria-label={t.cancel}
              className="ml-2 text-2xl leading-none text-fg-muted hover:text-fg-soft"
            >
              ×
            </button>
          </div>
        </div>

        {importError && (
          <div role="alert" className="border-b border-danger-bg bg-danger-bg px-7 py-3 text-xs text-danger">
            {importError}
          </div>
        )}

        <div className="flex flex-1 min-h-0">
          <CharacterList characters={sortedCharacters} activeCharacterId={activeCharacterId}
            editingId={editing?.id} onSelect={handleSelectCharacter} t={t} />

          <div className="flex-1 overflow-y-auto px-7 py-6 scrollbar-thin">
            {!editing ? (
              <div className="flex h-full items-center justify-center text-sm text-fg-muted">
                {t.characterEmpty}
              </div>
            ) : (
              <fieldset key={editing.id} disabled={pending === 'delete'} className="min-w-0 space-y-4"
                onChangeCapture={() => { if (pendingRef.current === 'import') draftVersion.current += 1; }}>
                <CharacterSummary editing={editing} updateField={updateField} setAvatarLoading={setAvatarLoading} t={t}>
                  {isPersisted && (
                    <>
                      <button
                        type="button"
                        title={t.characterEnableSessionHint}
                        disabled={disableSave}
                        onClick={() => handleEnable(editing.id)}
                        className={`rounded-lg border px-3 py-1.5 text-xs font-medium transition-colors disabled:opacity-50 ${
                          activeCharacterId === editing.id
                            ? 'border-ok-bg bg-ok-bg text-ok hover:bg-ok-bg'
                            : 'border-line text-fg-soft hover:border-accent hover:text-fg'
                        }`}
                      >
                        {activeCharacterId === editing.id ? t.characterDisable : t.characterEnable}
                      </button>
                      <button
                        type="button"
                        disabled={disableSave || !editing.name.trim()}
                        onClick={handleExport}
                        className="rounded-lg border border-line px-3 py-1.5 text-xs font-medium text-fg-soft transition-colors hover:border-accent hover:text-fg disabled:opacity-50"
                      >
                        {t.characterExport}
                      </button>
                      <button
                        type="button"
                        disabled={disableSave}
                        onClick={() => handleDelete(editing.id)}
                        className="rounded-lg border border-danger-bg px-3 py-1.5 text-xs font-medium text-danger transition-colors hover:border-danger hover:bg-danger-bg"
                      >
                        {t.characterDelete}
                      </button>
                    </>
                  )}
                </CharacterSummary>

                <div className="flex items-center gap-1 rounded-xl border border-line bg-base p-1">
                  {characterTabs.map((tab) => (
                    <button
                      key={tab}
                      type="button"
                      aria-pressed={activeTab === tab}
                      onClick={() => {
                        if (tab !== activeTab && (!activityDirty || confirmDiscard())) setActiveTab(tab);
                      }}
                      className={`flex-1 rounded-lg px-3 py-1.5 text-xs font-medium transition-colors ${
                        activeTab === tab
                          ? 'bg-accent-soft text-accent-text'
                          : 'text-fg-muted hover:text-fg-soft'
                      }`}
                    >
                      {tabLabel[tab]}
                    </button>
                  ))}
                </div>
                {activeTab === 'activity' ? (
                  activityNeedsSavedCard
                    ? <p className="px-1 py-2 text-sm text-fg-muted">{t.characterActivitySaveCard}</p>
                    : <CharacterActivityPanel characterId={editing.id} lang={lang}
                        onDirtyChange={setActivityDirty} />
                ) : activeTab === 'basic' ? (
                  <CharacterBasics editing={editing} t={t} updateField={updateField} />
                ) : null}
                {voiceFeatureEnabled && (
                  <CharacterVoice active={activeTab === 'voice'} revision={revision}
                    editing={editing} t={t} lang={lang} isPersisted={isPersisted}
                    updateVoiceField={updateVoiceField} onModelReady={handleModelReady}
                    voiceUploading={voiceUploading} setVoiceUploading={setVoiceUploading} />
                )}
              </fieldset>
            )}
          </div>
        </div>

        <div className="flex items-center justify-end gap-3 border-t border-line px-7 py-4">
          <button
            type="button"
            onClick={handleRequestClose}
            className="rounded-xl border border-line px-4 py-2 text-sm font-medium text-fg-soft transition-colors hover:border-line-strong hover:text-fg"
          >
            {t.characterCancel}
          </button>
          {(activeTab !== 'activity' || activityNeedsSavedCard) && (
            <button
              type="button"
              onClick={handleSave}
              disabled={!editing || !editing.name.trim() || disableSave}
              className="rounded-xl border border-accent-soft bg-accent-soft px-4 py-2 text-sm font-medium text-accent-text transition-colors hover:bg-accent-soft disabled:cursor-not-allowed disabled:opacity-50"
            >
              {pending === 'save' ? t.characterSaving : savedFlash && savedFlash === editing ? t.characterSavedState : t.characterSave}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
