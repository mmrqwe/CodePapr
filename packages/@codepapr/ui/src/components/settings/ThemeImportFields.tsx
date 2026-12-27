import { useState, type Dispatch, type SetStateAction } from 'react';
import { validateCustomTheme } from '../../theme/themeEngine';
import type { ThemeMode } from '../../theme/types';
import type { SettingsTabProps } from './types';

interface ThemeImportDraft {
  name: string;
  mode: ThemeMode;
  json: string;
}

export const emptyThemeImport: ThemeImportDraft = { name: '', mode: 'dark', json: '' };

export interface ThemeImportProps extends SettingsTabProps {
  themeImport: ThemeImportDraft;
  setThemeImport: Dispatch<SetStateAction<ThemeImportDraft>>;
}

const example = JSON.stringify({ 'bg-deep': '#002b36', 'bg-base': '#002b36', foreground: '#93a1a1' }, null, 2);

function isObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

export function ThemeImportFields({ themeImport, setThemeImport, local, update, t }: ThemeImportProps) {
  const [error, setError] = useState('');
  const [imported, setImported] = useState(false);
  const edit = (patch: Partial<ThemeImportDraft>) => {
    setThemeImport(previous => ({ ...previous, ...patch }));
    setError('');
    setImported(false);
  };

  const importTheme = () => {
    let raw: unknown;
    try {
      raw = JSON.parse(themeImport.json);
    } catch {
      return setError(t.themeCustomInvalidJson);
    }
    if (!isObject(raw)) return setError(t.themeCustomInvalidMap);
    // Exported packages carry their own name and mode. Plain maps use the form fields.
    const packaged = isObject(raw.tokens);
    const tokens = packaged ? raw.tokens : raw;
    const name = (packaged && typeof raw.name === 'string' && raw.name.trim()) || themeImport.name.trim();
    const mode = packaged && (raw.mode === 'light' || raw.mode === 'dark') ? raw.mode : themeImport.mode;
    if (!name) return setError(t.themeCustomMissingName);
    if (!isObject(tokens)) return setError(t.themeCustomInvalidMap);
    const invalid = Object.keys(tokens).find(key => typeof tokens[key] !== 'string');
    if (invalid !== undefined) return setError(t.themeCustomInvalidMap + ' ' + invalid);
    const id = `custom-${Math.random().toString(36).slice(2, 8)}`;
    const record = { name, mode, tokens: tokens as Record<string, string> };
    const validation = validateCustomTheme(id, record);
    if (!validation.ok) {
      return setError(validation.missingTokens
        ? t.themeCustomMissingTokens + ' · ' + validation.missingTokens.join(', ')
        : t.themeCustomInvalidMap);
    }
    update({
      customThemes: { ...local.customThemes, [id]: record },
      ...(mode === 'light' ? { lightTheme: id } : { darkTheme: id }),
    });
    setThemeImport(emptyThemeImport);
    setError('');
    setImported(true);
  };

  return (
    <>
      <p className="mb-3 text-xs text-fg-muted">{t.themeCustomThemesDesc}</p>
      <div className="grid grid-cols-2 gap-3">
        <input
          value={themeImport.name}
          onChange={e => edit({ name: e.target.value })}
          aria-label={t.themeCustomName}
          placeholder={t.themeCustomName}
          className="w-full rounded-xl border border-line bg-base px-4 py-2.5 text-sm text-fg focus:border-accent-soft focus:outline-none"
        />
        <select
          value={themeImport.mode}
          onChange={e => edit({ mode: e.target.value as ThemeMode })}
          aria-label={t.themeCustomMode}
          className="w-full cursor-pointer rounded-xl border border-line bg-base px-4 py-2.5 text-sm text-fg focus:border-accent-soft focus:outline-none"
        >
          <option value="dark">{t.themeDarkSelect}</option>
          <option value="light">{t.themeLightSelect}</option>
        </select>
      </div>
      <textarea
        value={themeImport.json}
        onChange={e => edit({ json: e.target.value })}
        placeholder={example}
        aria-label={t.themeCustomImportJson}
        rows={6}
        spellCheck={false}
        className="mt-3 w-full resize-y rounded-xl border border-line bg-base px-4 py-2.5 font-mono text-xs text-fg focus:border-accent-soft focus:outline-none"
      />
      {error && <p role="alert" className="mt-2 break-all text-xs text-danger">{t.themeCustomImportInvalid}{error}</p>}
      {imported && <p role="status" className="mt-2 text-xs text-ok">{t.themeCustomImportSuccess}</p>}
      <button type="button" onClick={importTheme}
        className="mt-3 rounded-xl bg-accent px-5 py-2 text-sm font-medium text-on-accent transition-shadow hover:shadow-md">
        {t.themeCustomImportBtn}
      </button>
    </>
  );
}
