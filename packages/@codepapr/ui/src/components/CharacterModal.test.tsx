// @vitest-environment jsdom

import { act } from 'react';
import { describe, expect, it, vi } from 'vitest';
import type { CharacterProfile } from '../utils/characterTypes';
import { setupCharacterModal } from './character/characterModalFixture';
import { hasUnsavedDrafts } from '../hooks/useUnsavedDraft';

describe('CharacterModal', () => {
  const {
    container, button, click, select, field, edit, upload, json, render,
    mocks, t, role, ada, bo, voice, pending, persist, useCharactersStore,
  } = setupCharacterModal();

  it('creates a role with typed, comma-separated tags and trims only when saving', async () => {
    await render([]);
    await click(t.characterNew);
    expect(button(t.characterSave).disabled).toBe(true);
    expect(hasUnsavedDrafts()).toBe(false);
    await edit(field(t.characterName), '  Ada  ');
    expect(hasUnsavedDrafts()).toBe(true);
    const tags = field(t.characterTags);
    for (const char of 'a, b, a') await edit(tags, tags.value + char);
    await click(t.characterSave);
    expect(mocks.upsert).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ name: 'Ada', tags: ['a', 'b'] }));
    expect(field(t.characterName).value).toBe('Ada');
    expect(hasUnsavedDrafts()).toBe(false);
    await click(t.characterCancel);
    expect(mocks.close).toHaveBeenCalledOnce();
    expect(window.confirm).not.toHaveBeenCalled();
  });

  it('persists the edited persona and selected greeting before enabling an imported role', async () => {
    await render([]);
    await upload('.json', json(JSON.stringify({
      name: 'Guest', first_mes: 'Default', alternate_greetings: ['Alt'], creator: 'Original', character_version: '1',
    })));
    await click(t.characterInteractionRoleplay);
    await edit(field(t.characterDescription), 'A guest at the lodge');
    await edit(field(t.characterPersonality), 'Curious');
    await edit(field(t.characterScenario), 'Winter trip');
    await edit(field(t.characterFirstMessage), 'Welcome');
    await edit(field(t.characterExampleMessages), 'Hello there');
    await edit(field(t.characterSystemPrompt), 'Be brief');
    await edit(field(t.characterPostHistory), 'Use short answers');
    await act(async () => {
      const select = container.querySelector('select')!;
      select.value = '1';
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await click(t.characterEnable);
    expect(mocks.upsert).toHaveBeenLastCalledWith(expect.objectContaining({
      interactionMode: 'roleplay', selectedGreetingIndex: 1, firstMessage: 'Welcome',
      description: 'A guest at the lodge', personality: 'Curious', scenario: 'Winter trip',
      exampleMessages: 'Hello there', systemPrompt: 'Be brief', postHistoryInstructions: 'Use short answers',
      creator: 'Original', characterVersion: '1',
    }));
    expect(mocks.upsert.mock.invocationCallOrder.at(-1)).toBeLessThan(mocks.bind.mock.invocationCallOrder[0]!);
  });

  it('keeps a dirty draft when cancelling a switch, import or close', async () => {
    await render();
    await edit(field(t.characterName), 'Unfinished');
    vi.mocked(window.confirm).mockReturnValue(false);
    await select('Bo');
    await click(t.characterCancel);
    await upload('.json', json('{"name":"Imported"}'));
    expect(mocks.close).not.toHaveBeenCalled();
    expect(mocks.upsert).not.toHaveBeenCalled();
    expect(field(t.characterName).value).toBe('Unfinished');
    vi.mocked(window.confirm).mockReturnValue(true);
    await select('Bo');
    expect(field(t.characterName).value).toBe('Bo');
  });

  it('keeps the selected role if an earlier import finishes late', async () => {
    const read = pending<ArrayBuffer>();
    await render();
    await upload('.json', { arrayBuffer: () => read.promise });
    await select('Bo');
    await edit(field(t.characterName), 'Later edits');
    await act(async () => read.resolve(new TextEncoder().encode('{"name":"Imported"}').buffer));
    expect(field(t.characterName).value).toBe('Later edits');
  });

  it('retains the existing role on bad input or failed import and clears the old error on retry', async () => {
    await render();
    await upload('.json', json('broken'));
    expect(container.textContent).toContain(t.characterImportFailed);
    expect(mocks.upsert).not.toHaveBeenCalled();
    mocks.upsert.mockResolvedValueOnce(false);
    await upload('.json', json('{"name":"New role"}'));
    expect(container.textContent).toContain(t.characterSaveFailed);
    expect(field(t.characterName).value).toBe('Ada');
    await upload('.json', json('{"name":"New role"}'));
    expect(container.textContent).not.toContain(t.characterSaveFailed);
    expect(field(t.characterName).value).toBe('New role');
  });

  it('does not mark later edits saved and coalesces repeated submissions', async () => {
    const slow = pending<void>();
    mocks.upsert.mockImplementationOnce(async (card: CharacterProfile) => { await slow.promise; return persist(card); });
    await render();
    await edit(field(t.characterName), 'First');
    const save = button(t.characterSave);
    await act(async () => { save.click(); save.click(); });
    await edit(field(t.characterName), 'Second');
    await act(async () => slow.resolve());
    expect(mocks.upsert).toHaveBeenCalledOnce();
    expect(field(t.characterName).value).toBe('Second');
    expect(hasUnsavedDrafts()).toBe(true);
    expect(container.textContent).not.toContain(t.characterSavedState);
    vi.mocked(window.confirm).mockReturnValue(false);
    await click(t.characterCancel);
    expect(mocks.close).not.toHaveBeenCalled();
  });

  it('retries a failed save before binding once to the captured conversation', async () => {
    mocks.upsert.mockResolvedValueOnce(false);
    await render();
    await edit(field(t.characterName), 'Updated');
    await click(t.characterEnable);
    expect(mocks.bind).not.toHaveBeenCalled();
    expect(mocks.success).not.toHaveBeenCalled();
    const bound = pending<boolean>();
    mocks.bind.mockReturnValueOnce(bound.promise);
    await click(t.characterEnable);
    await click(t.characterEnable);
    await act(async () => bound.resolve(true));
    expect(mocks.bind).toHaveBeenCalledExactlyOnceWith(ada.id, expect.objectContaining({ workspacePath: '/fixture' }));
    expect(mocks.greet).toHaveBeenCalledOnce();
    expect(mocks.upsert).toHaveBeenCalledTimes(2);
  });

  it('does not save over an in-flight delete and keeps the card on failure', async () => {
    const deleted = pending<boolean>();
    mocks.remove.mockReturnValueOnce(deleted.promise);
    await render();
    vi.mocked(window.confirm).mockReturnValueOnce(false);
    await click(t.characterDelete);
    expect(mocks.remove).not.toHaveBeenCalled();
    await click(t.characterDelete);
    await click(t.characterSave);
    await click(t.characterDelete);
    await act(async () => deleted.resolve(false));
    expect(mocks.remove).toHaveBeenCalledExactlyOnceWith(ada.id);
    expect(mocks.upsert).not.toHaveBeenCalled();
    expect(field(t.characterName).value).toBe('Ada');
    mocks.remove.mockImplementationOnce(async () => {
      useCharactersStore.setState({ characters: [bo] });
      return true;
    });
    await click(t.characterDelete);
    expect(field(t.characterName).value).toBe('Bo');
  });

  it('keeps unsaved activity settings when changing the avatar or declining a tab switch', async () => {
    await render([{ ...ada, avatarDataUrl: 'data:image/png;base64,YQ==' }]);
    await click(t.characterActivityTab);
    await edit(container.querySelector('textarea')!, 'Read notes');
    expect(hasUnsavedDrafts()).toBe(true);
    vi.mocked(window.confirm).mockReturnValue(false);
    await click(t.characterAvatarRemove);
    await click(t.voiceTabBasic);
    expect(container.querySelector('textarea')?.value).toBe('Read notes');
    mocks.configure.mockRejectedValueOnce(new Error('Settings write failed'));
    await click(t.characterActivitySave);
    expect(container.querySelector('[role=alert]')?.textContent).toContain('Settings write failed');
    expect(container.querySelector('textarea')?.value).toBe('Read notes');
    await click(t.characterActivitySave);
    expect(mocks.configure).toHaveBeenLastCalledWith(ada.id, expect.objectContaining({ objective: 'Read notes' }));
  });

  it('exports a saved avatar and portable card only after the destination is selected', async () => {
    await render([{ ...ada, avatarPath: '/avatar.png', voice }]);
    mocks.invoke.mockImplementation(async (command) => command === 'read_character_avatar' ? 'data:image/png;base64,YQ==' : null);
    mocks.save.mockResolvedValueOnce(null).mockResolvedValueOnce('/exports/Ada.png');
    await click(t.characterExport);
    expect(mocks.invoke).not.toHaveBeenCalledWith('export_character_card', expect.anything());
    await click(t.characterExport);
    expect(mocks.invoke).toHaveBeenCalledWith('export_character_card', expect.objectContaining({
      savePath: '/exports/Ada.png', avatarDataUrl: 'data:image/png;base64,YQ==',
      jsonSpec: expect.not.stringContaining('/ref.wav'),
    }));
    expect(mocks.success).toHaveBeenCalledExactlyOnceWith(t.characterExportSuccess);
  });

  it('discards an avatar conversion completed after selecting a different role', async () => {
    const bitmap = pending<unknown>();
    vi.stubGlobal('createImageBitmap', () => bitmap.promise);
    const close = vi.fn();
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({ drawImage: vi.fn() } as never);
    vi.spyOn(HTMLCanvasElement.prototype, 'toDataURL').mockReturnValue('data:image/png;base64,YQ==');
    await render();
    await upload('image/*', new File(['a'], 'a.jpg'));
    expect(button(t.characterSave).disabled).toBe(true);
    await select('Bo');
    await act(async () => bitmap.resolve({ width: 512, height: 256, close }));
    expect(close).toHaveBeenCalledOnce();
    expect(container.querySelector('img')).toBeNull();
    expect(button(t.characterSave).disabled).toBe(false);
  });

  it('keeps a dirty role editable on rejected persistence and gives keyboard users the same discard prompt', async () => {
    mocks.upsert.mockRejectedValueOnce(new Error('write interrupted'));
    await render();
    await edit(field(t.characterName), 'Retry me');
    await click(t.characterSave);
    expect(mocks.error).toHaveBeenCalledWith(expect.stringContaining('write interrupted'));
    expect(field(t.characterName).value).toBe('Retry me');
    expect(container.querySelector('[role=dialog]')?.getAttribute('aria-modal')).toBe('true');
    const escape = async (isComposing: boolean) => act(async () => {
      field(t.characterName).dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', isComposing, bubbles: true }));
    });
    await escape(true);
    expect(window.confirm).not.toHaveBeenCalled();
    vi.mocked(window.confirm).mockReturnValue(false);
    await escape(false);
    expect(mocks.close).not.toHaveBeenCalled();
    expect(window.confirm).toHaveBeenCalledWith(t.characterUnsavedConfirm);
    await click(t.characterSave);
    await escape(false);
    expect(mocks.close).toHaveBeenCalledOnce();
  });

  it('does not replace new activity text if an imported role is saved while typing', async () => {
    const saving = pending<boolean>();
    mocks.upsert.mockReturnValueOnce(saving.promise);
    await render();
    await click(t.characterActivityTab);
    await upload('.json', json('{"name":"Elsewhere"}'));
    await edit(container.querySelector('textarea')!, 'Do not discard');
    await act(async () => saving.resolve(true));
    expect(container.querySelector('textarea')?.value).toBe('Do not discard');
  });

  it('shows export failure and keeps non-Latin filenames distinct', async () => {
    await render([role('青竹')]);
    mocks.invoke.mockRejectedValueOnce(new Error('Write denied'));
    mocks.save.mockResolvedValueOnce('/exports/青竹.png');
    await click(t.characterExport);
    expect(mocks.save).toHaveBeenCalledWith(expect.objectContaining({ defaultPath: '青竹.png' }));
    expect(mocks.error).toHaveBeenCalledWith(expect.stringContaining('Write denied'));
    expect(mocks.success).not.toHaveBeenCalled();
  });
});
