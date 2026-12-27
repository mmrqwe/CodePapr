import { memo, useLayoutEffect, useRef, type ReactNode } from 'react';
import { errorMessage } from '@codepapr/common';
import { toast } from '../../store/toastStore';
import { rasterImageFileToPngDataUrl } from '../../utils/characterCard';
import type { CharacterProfile } from '../../utils/characterTypes';
import type { getTranslation } from '../../utils/i18n';

type Labels = ReturnType<typeof getTranslation>;

function Portrait({ card, small }: { card: CharacterProfile; small?: boolean }) {
  return (
    <div className={`shrink-0 overflow-hidden border border-line bg-base ${small ? 'h-9 w-9 rounded-full' : 'h-16 w-16 rounded-2xl'}`}>
      {card.avatarDataUrl ? (
        <img src={card.avatarDataUrl} alt={small ? '' : card.name} loading={small ? 'lazy' : 'eager'} className="h-full w-full object-cover" />
      ) : (
        <div aria-hidden="true" className={`flex h-full w-full items-center justify-center text-fg-dim ${small ? 'text-xs' : 'text-2xl'}`}>
          {card.name.match(/^./u)?.[0] ?? '?'}
        </div>
      )}
    </div>
  );
}

// Typing in the draft should not rebuild the entire character library.
export const CharacterList = memo(function CharacterList({ characters, activeCharacterId, editingId, onSelect, t }: {
  characters: CharacterProfile[];
  activeCharacterId: string | null;
  editingId?: string;
  onSelect: (card: CharacterProfile) => void;
  t: Labels;
}) {
  return (
    <aside className="w-72 shrink-0 overflow-y-auto border-r border-line bg-base scrollbar-thin">
      {characters.length === 0 ? (
        <div className="px-5 py-6 text-xs leading-relaxed text-fg-muted">
          {t.characterEmpty}
        </div>
      ) : (
        <ul className="space-y-1 p-3">
          {characters.map((c) => {
            const isActive = activeCharacterId === c.id;
            const isEditing = editingId === c.id;
            return (
              <li key={c.id}>
                <button
                  type="button"
                  aria-current={isEditing ? 'true' : undefined}
                  onClick={() => onSelect(c)}
                  className={`flex w-full items-center gap-3 rounded-xl border px-3 py-2 text-left transition-colors ${
                    isEditing
                      ? 'border-accent-soft bg-accent-soft'
                      : 'border-transparent hover:border-line hover:bg-raised'
                  }`}
                >
                  <Portrait card={c} small />
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2">
                      <span className="truncate text-sm font-medium text-fg">
                        {c.name || '—'}
                      </span>
                      {isActive && (
                        <span
                          title={t.characterEnableSessionHint}
                          className="shrink-0 rounded-full border border-ok-bg bg-ok-bg px-1.5 py-0.5 text-[10px] font-semibold text-ok"
                        >
                          {t.characterEnabled}
                        </span>
                      )}
                    </div>
                    {c.tags.length > 0 && (
                      <div className="truncate text-[11px] text-fg-muted">
                        {c.tags.join(', ')}
                      </div>
                    )}
                  </div>
                </button>
              </li>
            );
          })}
        </ul>
      )}
    </aside>
  );
});

export function CharacterSummary({ editing, updateField, setAvatarLoading, t, children }: {
  editing: CharacterProfile;
  updateField: (patch: Partial<CharacterProfile>) => void;
  setAvatarLoading: (loading: boolean) => void;
  t: Labels;
  children: ReactNode;
}) {
  const avatarInputRef = useRef<HTMLInputElement>(null);
  const avatarSelection = useRef(0);
  useLayoutEffect(() => () => { avatarSelection.current += 1; }, []);

  const handleAvatarChange = async (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;
    const selection = ++avatarSelection.current;
    setAvatarLoading(true);
    try {
      const dataUrl = await rasterImageFileToPngDataUrl(file);
      if (avatarSelection.current === selection) updateField({ avatarDataUrl: dataUrl, avatarPath: undefined });
    } catch (error) {
      if (avatarSelection.current === selection) toast.error(`${t.characterAvatar}: ${errorMessage(error)}`);
    } finally {
      if (avatarSelection.current === selection) setAvatarLoading(false);
    }
  };

  const handleRemoveAvatar = () => {
    avatarSelection.current += 1;
    setAvatarLoading(false);
    updateField({ avatarDataUrl: null, avatarPath: undefined });
  };

  return (
    <>
      <div className="flex items-center gap-4 rounded-2xl border border-line bg-base px-5 py-4">
        <Portrait card={editing} />
        <div className="flex flex-1 flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => avatarInputRef.current?.click()}
            className="rounded-lg border border-line px-3 py-1.5 text-xs font-medium text-fg transition-colors hover:border-accent hover:text-fg"
          >
            {t.characterAvatarChoose}
          </button>
          <input
            ref={avatarInputRef}
            type="file"
            accept="image/*"
            onChange={handleAvatarChange}
            className="hidden"
          />
          {(editing.avatarDataUrl || editing.avatarPath) && (
            <button
              type="button"
              onClick={handleRemoveAvatar}
              className="rounded-lg border border-line px-3 py-1.5 text-xs font-medium text-fg-soft transition-colors hover:border-danger hover:text-danger"
            >
              {t.characterAvatarRemove}
            </button>
          )}
          <div className="ml-auto flex items-center gap-2">
            {children}
          </div>
        </div>
      </div>

      {editing.avatarDataUrl && (
        <div className="flex items-center justify-between rounded-xl border border-line bg-base px-4 py-3">
          <span className="text-xs font-medium text-fg-soft">{t.characterShowAvatar}</span>
          <button
            type="button"
            aria-label={t.characterShowAvatar}
            aria-pressed={editing.showAvatar ?? true}
            onClick={() => updateField({ showAvatar: !(editing.showAvatar ?? true) })}
            className={`relative inline-flex h-5 w-9 shrink-0 cursor-pointer rounded-full border-2 border-transparent transition-colors duration-200 focus:outline-none ${
              (editing.showAvatar ?? true) ? 'bg-accent' : 'bg-slate-700'
            }`}
          >
            <span
              className={`pointer-events-none inline-block h-4 w-4 rounded-full bg-white shadow transform ring-0 transition duration-200 ${
                (editing.showAvatar ?? true) ? 'translate-x-4' : 'translate-x-0'
              }`}
            />
          </button>
        </div>
      )}
    </>
  );
}
