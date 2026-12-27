import {
  allowsOpenAIProfileSampling, DEFAULT_MAX_CONTEXT_TOKENS, DEFAULT_MAX_TOKENS, DEEPSEEK_DEFAULT_MAX_TOKENS,
} from '@codepapr/api';
import { IntegerSettingField } from './IntegerSettingField';
import type { ProfileFieldProps } from './types';

const title = { 'zh-CN': '上下文与采样参数', 'zh-TW': '上下文與取樣參數', en: 'Context & sampling' };

export function ProfileParameters({ draft, update, t, currentLang, claude }: ProfileFieldProps) {
  const mode = claude?.sampling ?? (draft.apiMode !== 'custom' ||
    allowsOpenAIProfileSampling(draft.baseURL, draft.model, draft.apiFormat === 'response' ? 'response' : 'chat', {
      type: draft.thinkingEnabled ? 'enabled' : 'disabled',
      reasoningEffort: draft.thinkingEffort,
    }) ? 'both' : 'omit');
  const explanation = {
    both: '', omit: t.samplingOmitted, manual: t.samplingThinking,
    'fixed-temperature': t.samplingFixedTemperature, single: t.samplingOnlyTemperature,
  }[mode];
  const sliders = [
    [t.temperature, 'temperature', 2, draft.temperature ?? 0.7, mode === 'both' || mode === 'single'],
    [t.topPLabel, 'topP', 1, draft.topP ?? 0.9, mode !== 'omit' && mode !== 'single'],
  ] as const;
  return (
    <div className="space-y-4 rounded-xl border border-line bg-base p-4">
      <div className="text-xs font-semibold uppercase tracking-wider text-fg-muted">{title[currentLang]}</div>
      <div className="grid gap-4 sm:grid-cols-2">
        <IntegerSettingField label={t.maxContextTokens} min={1000} max={2_000_000}
          value={draft.maxContextTokens ?? DEFAULT_MAX_CONTEXT_TOKENS} hint={t.maxContextTokensHint}
          change={maxContextTokens => update({ maxContextTokens })} />
        <IntegerSettingField label={t.maxTokens} min={100} max={2_000_000}
          value={draft.maxTokens ?? (draft.apiMode === 'deepseek' ? DEEPSEEK_DEFAULT_MAX_TOKENS : DEFAULT_MAX_TOKENS)}
          change={maxTokens => update({ maxTokens })} />
      </div>
      <div className="grid gap-4 sm:grid-cols-2">
        {sliders.map(([label, key, max, value, available]) => (
          <label key={key} className="text-xs font-semibold text-fg-muted">
            {label} <span className="font-mono text-accent-text">{value}</span>
            <input type="range" aria-label={label} min={0} max={max} step={0.05}
              value={value} disabled={!available}
              onChange={event => update({ [key]: event.currentTarget.valueAsNumber })}
              className="mt-1.5 w-full cursor-pointer accent-accent disabled:cursor-not-allowed disabled:opacity-50" />
          </label>
        ))}
      </div>
      {explanation && <p className="text-xs leading-relaxed text-fg-muted">{explanation}</p>}
    </div>
  );
}
