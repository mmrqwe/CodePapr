import type { useSettingsForm } from '../../hooks/useSettingsForm';
import type { Lang } from '../../utils/i18n';

type Props = Pick<ReturnType<typeof useSettingsForm>, 'saving' | 'conflicted' | 'recover' | 'choose' | 'conflicts'> & { lang: Lang };

export function SettingsConflict({ lang, saving, conflicted, recover, choose, conflicts }: Props) {
  const tr = (zh: string, tw: string, en: string) => lang === 'en' ? en : lang === 'zh-TW' ? tw : zh;
  const button = (label: string, onClick: () => void) => (
    <button type="button" aria-label={label} disabled={saving} onClick={onClick}
      className="rounded-lg border border-line px-3 py-2 font-medium text-accent hover:bg-raised disabled:opacity-50">
      {label}
    </button>
  );
  const fields = conflicts?.map(field => field === 'modelProfiles'
    ? tr('模型配置及凭据', '模型設定及憑證', 'Model profiles and credentials')
    : field === 'appPermissions' ? tr('应用权限', '應用權限', 'App permissions')
    : field === 'lang' ? tr('语言', '語言', 'Language') : field).join(lang === 'en' ? ', ' : '、');
  return (
    <div role="status" data-settings-conflict className="flex max-h-[30vh] flex-wrap items-center gap-3 overflow-y-auto border-t border-line px-7 py-3 text-sm text-fg max-lg:gap-2 max-lg:px-4">
      {fields ? (
        <>
          <span className="min-w-48 flex-1 break-words">{tr(
            `两个窗口都修改了「${fields}」。请选择保留哪一版，其余修改都会保留。`,
            `兩個視窗都修改了「${fields}」。請選擇保留哪一版，其餘修改都會保留。`,
            `Both windows edited ${fields}. Choose which version to keep. All other edits will be preserved.`,
          )}</span>
          {button(tr('保留我的冲突项', '保留我的衝突項目', 'Keep my conflicting edits'), () => choose('mine'))}
          {button(tr('采用其他窗口的冲突项', '採用其他視窗的衝突項目', 'Use the other window’s edits'), () => choose('theirs'))}
        </>
      ) : conflicted ? (
        <>
          <span className="flex-1">{tr('其他窗口已更改设置。合并时会保留你的草稿。', '其他視窗已修改設定。合併時會保留你的草稿。', 'Another window changed settings. Merging keeps your draft.')}</span>
          {button(tr('合并最新设置', '合併最新設定', 'Merge latest settings'), recover)}
        </>
      ) : tr('已合并最新设置，请检查后再保存。', '已合併最新設定，請檢查後再儲存。', 'Settings merged. Review your changes before saving.')}
    </div>
  );
}
