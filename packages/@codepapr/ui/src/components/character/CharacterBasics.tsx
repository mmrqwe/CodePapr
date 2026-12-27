import type { CharacterInteractionMode, CharacterProfile } from '../../utils/characterTypes';
import type { getTranslation } from '../../utils/i18n';

export function FieldRow({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div>
      <label className="mb-2 block text-xs font-semibold uppercase tracking-[0.18em] text-fg-muted">
        {label}
      </label>
      {children}
    </div>
  );
}

export function CharacterBasics({ editing, t, updateField }: {
  editing: CharacterProfile;
  t: ReturnType<typeof getTranslation>;
  updateField: (patch: Partial<CharacterProfile>) => void;
}) {
  return (
    <div className="space-y-4">
      <FieldRow label={t.characterName}>
        <input
          aria-label={t.characterName}
          value={editing.name}
          onChange={(e) => updateField({ name: e.target.value })}
          placeholder={t.characterNamePlaceholder}
          className="w-full rounded-xl border border-line bg-base px-4 py-3 text-sm text-fg placeholder:text-fg-muted focus:border-accent-soft focus:outline-none"
        />
      </FieldRow>

      <FieldRow label={t.characterInteractionMode}>
        <div className="flex gap-2">
          {(['persona', 'roleplay'] as CharacterInteractionMode[]).map((mode) => {
            const active = (editing.interactionMode ?? 'persona') === mode;
            return (
              <button
                key={mode}
                aria-pressed={active}
                type="button"
                onClick={() => updateField({ interactionMode: mode })}
                className={`flex-1 rounded-lg border px-3 py-2 text-left transition-colors ${
                  active
                    ? 'border-accent-soft bg-accent-soft text-accent-text'
                    : 'border-line text-fg-muted hover:text-fg'
                }`}
              >
                <div className="text-xs font-medium">
                  {mode === 'persona' ? t.characterInteractionPersona : t.characterInteractionRoleplay}
                </div>
              </button>
            );
          })}
        </div>
        <p className="mt-1.5 text-[11px] leading-relaxed text-fg-muted">
          {(editing.interactionMode ?? 'persona') === 'persona'
            ? t.characterInteractionPersonaDesc
            : t.characterInteractionRoleplayDesc}
        </p>
      </FieldRow>

      <div className="grid gap-4 xl:grid-cols-2">
        <FieldRow label={t.characterCreator}>
          <input
            aria-label={t.characterCreator}
            value={editing.creator}
            onChange={(e) => updateField({ creator: e.target.value })}
            className="w-full rounded-xl border border-line bg-base px-4 py-3 text-sm text-fg focus:border-accent-soft focus:outline-none"
          />
        </FieldRow>
        <FieldRow label={t.characterVersion}>
          <input
            aria-label={t.characterVersion}
            value={editing.characterVersion}
            onChange={(e) => updateField({ characterVersion: e.target.value })}
            className="w-full rounded-xl border border-line bg-base px-4 py-3 text-sm text-fg focus:border-accent-soft focus:outline-none"
          />
        </FieldRow>
      </div>

      <FieldRow label={t.characterTags}>
        <input
          aria-label={t.characterTags}
          value={editing.tags.join(',')}
          onChange={(e) => updateField({ tags: e.target.value.split(/[,，]/) })}
          className="w-full rounded-xl border border-line bg-base px-4 py-3 text-sm text-fg focus:border-accent-soft focus:outline-none"
        />
      </FieldRow>

      <FieldRow label={t.characterDescription}>
        <textarea
          aria-label={t.characterDescription}
          value={editing.description}
          onChange={(e) => updateField({ description: e.target.value })}
          placeholder={t.characterDescriptionPlaceholder}
          rows={4}
          className="w-full rounded-xl border border-line bg-base px-4 py-3 text-sm leading-relaxed text-fg placeholder:text-fg-muted focus:border-accent-soft focus:outline-none"
        />
      </FieldRow>

      <FieldRow label={t.characterPersonality}>
        <textarea
          aria-label={t.characterPersonality}
          value={editing.personality}
          onChange={(e) => updateField({ personality: e.target.value })}
          placeholder={t.characterPersonalityPlaceholder}
          rows={3}
          className="w-full rounded-xl border border-line bg-base px-4 py-3 text-sm leading-relaxed text-fg placeholder:text-fg-muted focus:border-accent-soft focus:outline-none"
        />
      </FieldRow>

      <FieldRow label={t.characterScenario}>
        <textarea
          aria-label={t.characterScenario}
          value={editing.scenario}
          onChange={(e) => updateField({ scenario: e.target.value })}
          placeholder={t.characterScenarioPlaceholder}
          rows={3}
          className="w-full rounded-xl border border-line bg-base px-4 py-3 text-sm leading-relaxed text-fg placeholder:text-fg-muted focus:border-accent-soft focus:outline-none"
        />
      </FieldRow>

      <FieldRow label={t.characterFirstMessage}>
        <textarea
          aria-label={t.characterFirstMessage}
          value={editing.firstMessage}
          onChange={(e) => updateField({ firstMessage: e.target.value })}
          placeholder={t.characterFirstMessagePlaceholder}
          rows={3}
          className="w-full rounded-xl border border-line bg-base px-4 py-3 text-sm leading-relaxed text-fg placeholder:text-fg-muted focus:border-accent-soft focus:outline-none"
        />
      </FieldRow>

      {(editing.alternateGreetings?.some((line) => line.trim()) ?? false) && (
        <FieldRow label={t.characterGreetingSelect}>
          <select
            aria-label={t.characterGreetingSelect}
            value={editing.selectedGreetingIndex ?? 0}
            onChange={(e) => updateField({ selectedGreetingIndex: Number(e.target.value) })}
            className="w-full rounded-xl border border-line bg-base px-4 py-3 text-sm text-fg focus:border-accent-soft focus:outline-none"
          >
            <option value={0}>
              {editing.firstMessage.trim()
                ? editing.firstMessage.trim().slice(0, 48)
                : t.characterGreetingDefault}
            </option>
            {(editing.alternateGreetings ?? []).map((line, index) => (
              <option key={`${index}-${line.slice(0, 12)}`} value={index + 1}>
                {t.characterGreetingAlternate.replace('{{n}}', String(index + 1))}: {line.trim().slice(0, 40)}
              </option>
            ))}
          </select>
        </FieldRow>
      )}

      <FieldRow label={t.characterExampleMessages}>
        <textarea
          aria-label={t.characterExampleMessages}
          value={editing.exampleMessages}
          onChange={(e) => updateField({ exampleMessages: e.target.value })}
          placeholder={t.characterExampleMessagesPlaceholder}
          rows={4}
          className="w-full rounded-xl border border-line bg-base px-4 py-3 text-sm leading-relaxed text-fg placeholder:text-fg-muted focus:border-accent-soft focus:outline-none"
        />
      </FieldRow>

      <FieldRow label={t.characterSystemPrompt}>
        <textarea
          aria-label={t.characterSystemPrompt}
          value={editing.systemPrompt}
          onChange={(e) => updateField({ systemPrompt: e.target.value })}
          placeholder={t.characterSystemPromptPlaceholder}
          rows={3}
          className="w-full rounded-xl border border-line bg-base px-4 py-3 text-sm leading-relaxed text-fg placeholder:text-fg-muted focus:border-accent-soft focus:outline-none"
        />
      </FieldRow>

      <FieldRow label={t.characterPostHistory}>
        <textarea
          aria-label={t.characterPostHistory}
          value={editing.postHistoryInstructions}
          onChange={(e) => updateField({ postHistoryInstructions: e.target.value })}
          placeholder={t.characterPostHistoryPlaceholder}
          rows={3}
          className="w-full rounded-xl border border-line bg-base px-4 py-3 text-sm leading-relaxed text-fg placeholder:text-fg-muted focus:border-accent-soft focus:outline-none"
        />
      </FieldRow>
    </div>
  );
}
