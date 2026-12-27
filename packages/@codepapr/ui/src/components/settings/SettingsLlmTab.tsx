import React, { useState } from 'react';
import type { ModelProfile } from '../../store/agentStore';
import { createDefaultProfile } from '../../store/internals/settingsNormalizer';
import { IntegerSettingField } from './IntegerSettingField';
import { ConnectionTestButton } from './ConnectionTestButton';
import { connectionAddress } from './connectionPrivacy';
import { ProfileEditorModal } from './ProfileEditorModal';
import { profileDisplayName } from './profileDisplayName';
import { testProfileConnection } from './testConnection';
import type { SettingsTabProps } from './types';

export function SettingsLlmTab({ local, update, t, currentLang }: SettingsTabProps) {
  const [editingProfile, setEditingProfile] = useState<ModelProfile | null>(null);

  const profiles: ModelProfile[] =
    local.modelProfiles && local.modelProfiles.length > 0
      ? local.modelProfiles
      : [];

  const primaryProfile =
    profiles.find((p) => p.id === local.primaryProfileId) || profiles[0];
  const fastProfile =
    profiles.find((p) => p.id === local.fastProfileId) || primaryProfile;
  const mentorProfile =
    profiles.find((p) => p.id === local.mentorProfileId) || primaryProfile;

  const handleCreateProfile = () => {
    const newProf = createDefaultProfile(
      t.newProfileModalTitle,
      'custom'
    );
    setEditingProfile(newProf);
  };

  const handleEditProfile = (prof: ModelProfile) => {
    setEditingProfile({ ...prof });
  };

  const handleDuplicateProfile = (prof: ModelProfile) => {
    const copySuffix = currentLang === 'en' ? ' (Copy)' : ' (副本)';
    const cloned: ModelProfile = {
      ...prof,
      id: `profile-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      name: `${profileDisplayName(prof, currentLang)}${copySuffix}`,
    };
    const nextProfiles = [...profiles, cloned];
    update({ modelProfiles: nextProfiles });
  };

  const handleDeleteProfile = (prof: ModelProfile) => {
    if (prof.id === local.primaryProfileId) {
      alert(t.cannotDeleteInUseProfile);
      return;
    }
    if (profiles.length <= 1) {
      alert(currentLang === 'en' ? 'Keep at least one model profile.'
        : currentLang === 'zh-TW' ? '至少需要保留一個模型配置。' : '至少需要保留一个模型配置。');
      return;
    }
    const fast = local.fastProfileId === prof.id;
    const mentor = local.mentorProfileId === prof.id;
    const active = [
      fast && local.fastModelEnabled && t.fastModelSlot,
      mentor && local.mentorEnabled && t.mentorModelSlot,
    ].filter(Boolean).join(currentLang === 'en' ? ' and ' : '、');
    const message = currentLang === 'en'
      ? `This will turn off ${active}. You can select a different profile in Settings.`
      : currentLang === 'zh-TW'
        ? `刪除後會關閉${active}。你可以選擇其他配置後重新啟用。`
        : `删除后会关闭${active}。你可以选择其他配置后重新启用。`;
    if (!confirm(active ? t.deleteProfileConfirm + '\n' + message : t.deleteProfileConfirm)) return;

    // Removing a shared profile must not start sending future requests
    // to another account just because it happens to be first in the list.
    update({
      modelProfiles: profiles.filter(item => item.id !== prof.id),
      ...(fast && { fastModelEnabled: false, fastProfileId: primaryProfile.id }),
      ...(mentor && { mentorEnabled: false, mentorProfileId: primaryProfile.id }),
    });
  };

  const handleSaveProfile = (saved: ModelProfile) => {
    let nextProfiles: ModelProfile[];
    const exists = profiles.some((p) => p.id === saved.id);
    if (exists) {
      nextProfiles = profiles.map((p) => (p.id === saved.id ? saved : p));
    } else {
      nextProfiles = [...profiles, saved];
    }
    update({ modelProfiles: nextProfiles });
    setEditingProfile(null);
  };

  const testLabels = {
    idle: t.testProfileConnection, connecting: t.llmTestConnecting,
    success: t.llmTestSuccess, failedPrefix: t.llmTestFailed, timeout: t.connectionTimedOut,
  };
  const connectionButton = (profile: ModelProfile, targetName: string) => (
    <ConnectionTestButton
      target={profile}
      targetName={targetName}
      labels={testLabels}
      onTest={signal => testProfileConnection(profile, currentLang, signal, local.streamIdleTimeoutMs)}
    />
  );

  const roleActions = (profile: ModelProfile, label: string) => (
    <div className="flex min-w-0 flex-wrap items-center gap-2">
      <button type="button" onClick={() => handleEditProfile(profile)}
        aria-label={`${label} · ${t.editProfile}`}
        className="rounded-xl border border-line bg-base px-3 py-2 text-xs font-medium text-fg hover:border-accent hover:text-accent-text">
        {t.editProfile}
      </button>
      {connectionButton(profile, label)}
    </div>
  );

  const getProfileBadge = (p: ModelProfile) => {
    if (p.apiMode === 'deepseek') return t.deepseekOfficial;
    if (p.apiMode === 'local') return currentLang === 'en' ? 'Local Model' : '本地模型';
    if (p.apiFormat === 'response') return 'Responses API';
    return p.apiFormat === 'claude' ? 'Claude' : 'OpenAI';
  };

  const noModel = currentLang === 'en' ? 'No model set' : currentLang === 'zh-TW' ? '尚未設定模型' : '未设置模型';
  const names = profiles.map(profile => profileDisplayName(profile, currentLang) || t.unnamedProfile);
  const counts = new Map<string, number>();
  for (const name of names) counts.set(name, (counts.get(name) ?? 0) + 1);
  const labels = names.map((name, i) => counts.get(name) === 1 ? name : name + ' #' + (i + 1));
  const roles = new Set([t.primaryModelSlot, t.fastModelSlot, t.mentorModelSlot]);
  const profileOptions = profiles.map((profile, i) => {
    const name = labels[i];
    const provider = getProfileBadge(profile);
    const details = name === provider ? '' : provider + ' · ';
    return <option key={profile.id} value={profile.id}>{name} ({details}{profile.model || noModel})</option>;
  });

  const profileChoice = (
    key: 'primaryProfileId' | 'fastProfileId' | 'mentorProfileId',
    profile: ModelProfile | undefined,
    label: string
  ) => {
    const primary = key === 'primaryProfileId';
    const surface = primary ? 'bg-base' : 'bg-raised';
    const color = primary ? 'text-accent-text' : key === 'fastProfileId' ? 'text-warn' : 'text-info';
    return (
      <div className="grid min-w-0 gap-3 md:grid-cols-2">
        <select
          aria-label={label}
          value={local[key] || profile?.id}
          onChange={event => update({ [key]: event.target.value })}
          className={`w-full min-w-0 cursor-pointer rounded-xl border border-line ${surface} px-3.5 py-2.5 text-sm font-medium text-fg focus:border-accent focus:outline-none`}
        >
          {profileOptions}
        </select>
        {profile && (
          <div className={`flex min-w-0 flex-wrap items-center gap-2 rounded-xl border border-line ${surface} px-3 py-2 text-xs text-fg-muted [overflow-wrap:anywhere]`}>
            <span className={`font-mono font-semibold ${color}`}>{profile.model || noModel}</span>
            <span>·</span>
            <span>{getProfileBadge(profile)}</span>
            {profile.multimodalEnabled && (
              <>
                <span>·</span>
                <span className="text-accent-text font-medium">🖼️ {t.profileVision}</span>
              </>
            )}
            {!!profile.maxContextTokens && (
              <>
                <span>·</span>
                <span>{Math.round(profile.maxContextTokens / 1000)}k {currentLang === 'en' ? 'Context' : '上下文'}</span>
              </>
            )}
            {primary && profile.thinkingEnabled && (
              <>
                <span>·</span>
                <span className="text-ok">🧠 {currentLang === 'en' ? 'Thinking' : '思考模式'}</span>
              </>
            )}
          </div>
        )}
      </div>
    );
  };

  return (
    <div className="grid grid-cols-1 gap-7">
      {/* 1. 角色模型指定 (Role Slots) */}
      <div className="space-y-4">
        <div>
          <h3 className="text-sm font-bold uppercase tracking-wider text-fg">
            {t.modelSlotsTitle}
          </h3>
          <p className="text-xs text-fg-muted mt-1">
            {currentLang === 'en'
              ? 'Choose a profile for each role. Editing a shared profile updates every role that uses it.'
              : currentLang === 'zh-TW'
                ? '為每個角色選擇配置。編輯共用配置會同步更新所有使用它的角色。'
                : '为每个角色选择配置。编辑同一份配置会同步更新所有使用它的角色。'}
          </p>
        </div>

        <div className="grid gap-4">
          {/* 主模型插槽 (Primary Model) */}
          <div className="rounded-2xl border border-accent-soft/40 bg-accent-soft/5 p-4 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <span className="flex h-6 w-6 items-center justify-center rounded-lg bg-accent text-xs font-bold text-on-accent shadow-sm">
                  ★
                </span>
                <div>
                  <div className="text-sm font-semibold text-fg">
                    {t.primaryModelSlot}
                  </div>
                  <div className="text-xs text-fg-muted">
                    {t.primaryModelSlotDesc}
                  </div>
                </div>
              </div>

              {primaryProfile && roleActions(primaryProfile, t.primaryModelSlot)}
            </div>

            {profileChoice('primaryProfileId', primaryProfile, t.primaryModelSlot)}
          </div>

          {/* 快速模型插槽 (Fast Model) */}
          <div className="rounded-2xl border border-line bg-base p-4 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <span className="flex h-6 w-6 items-center justify-center rounded-lg bg-warn-bg text-xs font-bold text-warn">
                  ⚡
                </span>
                <div>
                  <div className="text-sm font-semibold text-fg">
                    {t.fastModelSlot}
                  </div>
                  <div className="text-xs text-fg-muted">
                    {t.fastModelSlotDesc}
                  </div>
                </div>
              </div>

              <div className="flex min-w-0 flex-wrap items-center gap-3">
                <label className="flex cursor-pointer items-center gap-2">
                  <input
                    type="checkbox"
                    checked={local.fastModelEnabled}
                    aria-label={t.fastModel}
                    onChange={(e) => update({ fastModelEnabled: e.target.checked })}
                    className="h-4 w-4 cursor-pointer rounded border-line-strong bg-base accent-accent"
                  />
                  <span className="text-xs font-medium text-fg">
                    {local.fastModelEnabled ? t.profileEnabled : t.profileDisabled}
                  </span>
                </label>

                {local.fastModelEnabled && fastProfile && roleActions(fastProfile, t.fastModelSlot)}
              </div>
            </div>

            {local.fastModelEnabled && profileChoice('fastProfileId', fastProfile, t.fastModelSlot)}
          </div>

          {/* 导师模型插槽 (Mentor Model) */}
          <div className="rounded-2xl border border-line bg-base p-4 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <span className="flex h-6 w-6 items-center justify-center rounded-lg bg-info-bg text-xs font-bold text-info">
                  🎓
                </span>
                <div>
                  <div className="text-sm font-semibold text-fg">
                    {t.mentorModelSlot}
                  </div>
                  <div className="text-xs text-fg-muted">
                    {t.mentorModelSlotDesc}
                  </div>
                </div>
              </div>

              <div className="flex min-w-0 flex-wrap items-center gap-3">
                <label className="flex cursor-pointer items-center gap-2">
                  <input
                    type="checkbox"
                    checked={local.mentorEnabled}
                    aria-label={t.mentorEnabled}
                    onChange={(e) => update({ mentorEnabled: e.target.checked })}
                    className="h-4 w-4 cursor-pointer rounded border-line-strong bg-base accent-accent"
                  />
                  <span className="text-xs font-medium text-fg">
                    {local.mentorEnabled ? t.profileEnabled : t.profileDisabled}
                  </span>
                </label>

                {local.mentorEnabled && mentorProfile && roleActions(mentorProfile, t.mentorModelSlot)}
              </div>
            </div>

            {local.mentorEnabled && profileChoice('mentorProfileId', mentorProfile, t.mentorModelSlot)}
          </div>
        </div>
      </div>

      {/* 2. 模型配置池 (Model Profiles Pool) */}
      <div className="space-y-4">
        <div className="flex items-center justify-between">
          <div>
            <h3 className="text-sm font-bold uppercase tracking-wider text-fg">
              {t.modelProfilesTitle}
            </h3>
            <p className="text-xs text-fg-muted mt-0.5">
              {t.modelProfilesDesc}
            </p>
          </div>
          <button
            type="button"
            onClick={handleCreateProfile}
            className="flex items-center gap-1.5 rounded-xl bg-accent px-3.5 py-2 text-xs font-semibold text-on-accent shadow-sm hover:opacity-90 transition-opacity"
          >
            <span>+</span>
            <span>{t.addProfile}</span>
          </button>
        </div>

        <div className="grid grid-cols-1 gap-3 lg:grid-cols-2">
          {profiles.map((prof, i) => {
            const name = labels[i];
            const testLabel = roles.has(name) ? name + ' · ' + (prof.model || noModel) : name;
            const isPrimary = local.primaryProfileId === prof.id;
            const isFast = local.fastModelEnabled && local.fastProfileId === prof.id;
            const isMentor = local.mentorEnabled && local.mentorProfileId === prof.id;

            const address = prof.baseURL && connectionAddress(prof.baseURL);
            const maskedKey = prof.apiKey
              ? prof.apiKey.length < 12 ? '••••' : `${prof.apiKey.slice(0, 3)}••••${prof.apiKey.slice(-4)}`
              : prof.apiMode === 'local'
              ? t.profileKeyOptional
              : (currentLang === 'en' ? 'No key' : '未填 Key');

            return (
              <div
                key={prof.id}
                className={`rounded-2xl border p-4 space-y-3 transition-colors ${
                  isPrimary
                    ? 'border-accent-soft bg-accent-soft/5 shadow-[0_0_12px_rgba(99,102,241,0.08)]'
                    : 'border-line bg-base hover:border-line-strong'
                }`}
              >
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <div className="flex items-center gap-2 flex-wrap">
                      <span className="font-semibold text-sm text-fg truncate">
                        {name}
                      </span>
                      <span className="rounded-md border border-line bg-raised px-2 py-0.5 text-[10px] text-fg-muted font-mono">
                        {getProfileBadge(prof)}
                      </span>
                    </div>
                    <div className="font-mono text-xs text-accent-text mt-1 truncate">
                      {prof.model || noModel}
                    </div>
                  </div>

                  {/* In-use badges */}
                  <div className="flex flex-wrap gap-1 items-center justify-end">
                    {isPrimary && (
                      <span className="rounded bg-accent/20 px-2 py-0.5 text-[10px] font-bold text-accent-text">
                        ★ {t.profileInUsePrimary}
                      </span>
                    )}
                    {isFast && (
                      <span className="rounded bg-warn-bg px-2 py-0.5 text-[10px] font-bold text-warn">
                        ⚡ {t.profileInUseFast}
                      </span>
                    )}
                    {isMentor && (
                      <span className="rounded bg-info-bg px-2 py-0.5 text-[10px] font-bold text-info">
                        🎓 {t.profileInUseMentor}
                      </span>
                    )}
                  </div>
                </div>

                <div className="text-xs text-fg-muted space-y-1">
                  {address && (
                    <div className="truncate" title={address}>
                      URL: <span className="font-mono">{address}</span>
                    </div>
                  )}
                  <div>
                    Key: <span className="font-mono">{maskedKey}</span>
                  </div>
                </div>

                <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-fg-muted">
                  {prof.multimodalEnabled && (
                    <span className="rounded bg-accent/10 px-1.5 py-0.5 text-accent font-medium">
                      🖼️ {t.profileVision}
                    </span>
                  )}
                  {prof.maxContextTokens && (
                    <span className="rounded bg-raised border border-line px-1.5 py-0.5 font-mono">
                      {Math.round(prof.maxContextTokens / 1000)}k {currentLang === 'en' ? 'ctx' : '上下文'}
                    </span>
                  )}
                  {prof.temperature !== undefined && (
                    <span className="rounded bg-raised border border-line px-1.5 py-0.5 font-mono">
                      T: {prof.temperature}
                    </span>
                  )}
                  {prof.thinkingEnabled && (
                    <span className="rounded bg-ok/10 px-1.5 py-0.5 text-ok font-medium">
                      🧠 {currentLang === 'en' ? 'Thinking' : '思考'}
                    </span>
                  )}
                </div>

                {/* Card Actions */}
                <div className="flex flex-wrap items-center justify-between gap-2 border-t border-line/60 pt-2.5">
                  {connectionButton(prof, testLabel)}

                  <div className="flex items-center gap-1">
                    <button
                      type="button"
                      onClick={() => handleEditProfile(prof)}
                      aria-label={`${t.editProfile} · ${name}`}
                      className="rounded-lg px-2.5 py-1 text-xs text-fg-muted hover:bg-raised hover:text-fg transition-colors"
                      title={t.editProfile}
                    >
                      {t.editProfile}
                    </button>
                    <button
                      type="button"
                      onClick={() => handleDuplicateProfile(prof)}
                      aria-label={`${t.duplicateProfile} · ${name}`}
                      className="rounded-lg px-2.5 py-1 text-xs text-fg-muted hover:bg-raised hover:text-fg transition-colors"
                      title={t.duplicateProfile}
                    >
                      {t.duplicateProfile}
                    </button>
                    <button
                      type="button"
                      disabled={isPrimary || profiles.length <= 1}
                      onClick={() => handleDeleteProfile(prof)}
                      aria-label={`${t.deleteProfile} · ${name}`}
                      className="rounded-lg px-2 py-1 text-xs text-danger hover:bg-danger-bg disabled:opacity-30 disabled:cursor-not-allowed transition-colors"
                      title={t.deleteProfile}
                    >
                      ✕
                    </button>
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      </div>

      {/* 3. 工具执行与运行控制 */}
      <div className="space-y-4 border-t border-line pt-6">
        <div>
          <h3 className="text-sm font-bold uppercase tracking-wider text-fg">
            {t.profileExecutionTitle}
          </h3>
          <p className="text-xs text-fg-muted mt-1">
            {t.profileExecutionHint}
          </p>
        </div>

        <div className="max-w-md">
          <IntegerSettingField
            label={t.maxToolRounds} min={1} value={local.maxToolRounds}
            change={maxToolRounds => update({ maxToolRounds })}
          />
        </div>
      </div>

      {/* Profile Editor Modal */}
      {editingProfile && (
        <ProfileEditorModal
          profile={editingProfile}
          creating={!profiles.some(item => item.id === editingProfile.id)}
          isOpen={true}
          onSave={handleSaveProfile}
          onClose={() => setEditingProfile(null)}
          t={t}
          currentLang={currentLang}
        />
      )}
    </div>
  );
}
