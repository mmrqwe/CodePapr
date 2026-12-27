import { useState } from 'react';
import { CLAUDE_THINKING_BUDGET_TOKENS, officialOpenAIThinkingOptions } from '@codepapr/api';
import { resolveThinkingPayload } from '../../store/internals/settingsNormalizer';
import { InlineSelectRow, TextField, ToggleField } from '../forms';
import { THINKING_EFFORT_CUSTOM, THINKING_EFFORT_PRESETS } from './constants';
import { IntegerSettingField } from './IntegerSettingField';
import type { ProfileFieldProps } from './types';

const thinkingHint = {
  'zh-CN': {
    astra: 'Astra 始终推理。关闭此项时使用模型默认强度 medium。',
    luna: 'Chat Completions 使用工具时强度固定为 none。要同时推理和使用工具，请选择 Responses。',
    local: '为支持思考的本地模型（如 DeepSeek-R1、QwQ）开启深度思考。',
  },
  'zh-TW': {
    astra: 'Astra 一律使用推理。關閉此項時使用模型預設強度 medium。',
    luna: 'Chat Completions 使用工具時強度固定為 none。若要同時推理與使用工具，請選擇 Responses。',
    local: '為支援思考的本機模型（如 DeepSeek-R1、QwQ）開啟深度思考。',
  },
  en: {
    astra: 'Astra always reasons. Turn this off to use the model default of medium.',
    luna: 'Chat Completions requires none when using tools. Choose Responses to use reasoning and tools together.',
    local: 'Enable reasoning for local models such as DeepSeek-R1 or QwQ.',
  },
};

export function ProfileThinkingFields({ draft, update, t, currentLang, claude }: ProfileFieldProps) {
  const [custom, setCustom] = useState(false);
  const isLocal = draft.apiMode === 'local';
  const claudeEffort = draft.thinkingEffort?.trim().toLowerCase() || '';
  const budget = claude?.budget;
  const fixed = draft.apiMode === 'custom' && !claude
    ? officialOpenAIThinkingOptions(draft.baseURL, draft.model,
      draft.apiFormat === 'response' ? 'response' : 'chat', draft.thinkingEffort)
    : undefined;
  const hints = thinkingHint[currentLang];
  const description = draft.apiMode === 'deepseek' ? t.thinkingModeDesc
    : isLocal ? hints.local
    : claude?.efforts ? t.thinkingClaudeAdaptive
    : claude ? t.thinkingClaudeManual
    : fixed && !fixed.luna ? hints.astra
    : fixed?.luna && draft.apiFormat === 'openai' ? hints.luna
    : t.thinkingModeCustomDesc;
  const effortIsCustom = !fixed && (custom || (draft.thinkingEffort &&
    !(THINKING_EFFORT_PRESETS as readonly string[]).includes(draft.thinkingEffort)));
  const selected = fixed ? fixed.effort ?? 'medium'
    : effortIsCustom ? THINKING_EFFORT_CUSTOM : draft.thinkingEffort || 'max';

  return (
    <div className="rounded-xl border border-line bg-base p-4 space-y-4">
      <ToggleField
        checked={draft.thinkingEnabled ?? false}
        onChange={(checked) => update({ thinkingEnabled: checked })}
        label={t.thinkingMode}
        desc={description}
      />

      {draft.thinkingEnabled && claude?.efforts && (
        <InlineSelectRow
          title={t.thinkingEffort}
          value={claude.efforts.includes(claudeEffort) ? claudeEffort : ''}
          onChange={(thinkingEffort) => update({ thinkingEffort })}
        >
          <option value="">{t.thinkingEffortDefault}</option>
          {claude.efforts.map((effort) => (
            <option key={effort} value={effort}>{effort}</option>
          ))}
        </InlineSelectRow>
      )}

      {draft.thinkingEnabled && claude && !claude.efforts && (
        budget ? (
          <IntegerSettingField
            label={t.thinkingBudgetLabel} hint={t.thinkingBudgetHint}
            min={budget.min} max={budget.max}
            value={Math.min(budget.max, Math.max(budget.min, draft.thinkingBudgetTokens || CLAUDE_THINKING_BUDGET_TOKENS))}
            change={thinkingBudgetTokens => update({ thinkingBudgetTokens })}
          />
        ) : <p role="status" className="text-xs text-warn">{t.thinkingBudgetLimited}</p>
      )}

      {draft.thinkingEnabled && !claude && (
        <>
          <InlineSelectRow
            title={t.thinkingEffort}
            value={selected}
            onChange={(val) => {
              setCustom(val === THINKING_EFFORT_CUSTOM);
              update({
                thinkingEffort: val === THINKING_EFFORT_CUSTOM ? '' : val,
              });
            }}
          >
            {(fixed?.options ?? THINKING_EFFORT_PRESETS).map((val) => (
              <option key={val} value={val}>
                {val}
              </option>
            ))}
            {!fixed && <option value={THINKING_EFFORT_CUSTOM}>{t.thinkingEffortCustom}</option>}
          </InlineSelectRow>

          {selected === THINKING_EFFORT_CUSTOM && (
            <TextField
              label={t.thinkingEffortCustomLabel}
              value={effortIsCustom ? draft.thinkingEffort : ''}
              onChange={(e) => update({ thinkingEffort: e.target.value.trim() })}
              placeholder={t.thinkingEffortCustomPlaceholder}
            />
          )}

          {!fixed && (
            <>
              <InlineSelectRow
                title={t.thinkingPayload}
                desc={t.thinkingPayloadDesc}
                value={resolveThinkingPayload(draft.thinkingPayload, draft.apiMode)}
                onChange={(val) => {
                  if (val === 'reasoning' || val === 'thinking' || val === 'both') {
                    update({ thinkingPayload: val });
                  }
                }}
              >
                <option value="reasoning">{t.thinkingPayloadReasoning}</option>
                <option value="thinking">{t.thinkingPayloadThinking}</option>
                <option value="both">{t.thinkingPayloadBoth}</option>
              </InlineSelectRow>
              <p className="text-xs text-fg-muted">{t.thinkingPayloadHint}</p>
            </>
          )}
        </>
      )}
    </div>
  );
}
