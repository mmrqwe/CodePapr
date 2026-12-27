// @vitest-environment jsdom

import { act } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { setupCharacterModal } from './characterModalFixture';

describe('Character voice controls', () => {
  const {
    container, button, click, select, field, edit, upload, render,
    mocks, t, ada, bo, voice, events, pending, useCharactersStore,
  } = setupCharacterModal();

  it('does not read local voice files or subscribe to training with voice disabled', async () => {
    await render([{ ...ada, voice }]);
    expect(mocks.invoke).not.toHaveBeenCalled();
    expect(mocks.listen).not.toHaveBeenCalled();
  });

  it('disarms voice output when removing its required reference sample', async () => {
    await render([{ ...ada, voice }], true);
    await click(t.voiceTabVoice);
    await click(t.voiceSampleRemove);
    await click(t.characterSave);
    expect(mocks.upsert).toHaveBeenCalledWith(expect.objectContaining({
      voice: expect.objectContaining({ enabled: false, referenceSamplePath: undefined }),
    }));
  });

  it('previews at the chosen speed with explicit speaking language and the selected model', async () => {
    const configured = { ...voice, fineTunedModelPath: '/ada/model.pth', textLanguage: 'en', referenceTextLanguage: 'all_zh' };
    await render([{ ...ada, voice: configured }], true);
    await click(t.voiceTabVoice);
    const speed = container.querySelector<HTMLInputElement>('input[type=range]')!;
    await edit(speed, '115');
    expect(speed.value).toBe('115');
    await act(async () => {
      const language = container.querySelector<HTMLSelectElement>('#voice-reference-language')!;
      language.value = 'all_ja';
      language.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await click(t.voiceTest);
    expect(mocks.invoke).toHaveBeenCalledWith('tts_synthesize_and_play', expect.objectContaining({
      speed: 1.15, textLanguage: 'en', promptLanguage: 'all_ja', refAudioPath: '/ref.wav', modelName: '/ada/model.pth',
    }));
  });

  it('never persists unrelated draft edits when a voice training job finishes', async () => {
    await render([{ ...ada, voice }], true);
    await click(t.voiceTabVoice);
    await click(t.voiceTabBasic);
    await edit(field(t.characterName), 'Unsaved private edits');
    await act(async () => events.get('tts-finetune-done')!({
      payload: { character_id: ada.id, model_path: '/ada/model.pth' },
    }));
    expect(useCharactersStore.getState().characters[0]?.name).toBe('Ada');
    expect(field(t.characterName).value).toBe('Unsaved private edits');
    await click(t.characterSave);
    expect(mocks.upsert).toHaveBeenLastCalledWith(expect.objectContaining({
      name: 'Unsaved private edits', voice: expect.objectContaining({ fineTunedModelPath: '/ada/model.pth' }),
    }));
  });

  it('isolates training status by role and resolves the directory using the current id', async () => {
    const first = pending<boolean>();
    mocks.invoke.mockImplementation(async (command, args) => {
      if (command === 'tts_check_training_data_exists') return args.characterId === ada.id ? first.promise : true;
      return null;
    });
    await render([{ ...ada, voice }, { ...bo, voice }], true);
    await click(t.voiceTabVoice);
    await act(async () => events.get('tts-generate-done')!({
      payload: { character_id: ada.id, train_dir: '/ada/train', count: 12 },
    }));
    await click(t.voiceFinetuneStartTraining);
    expect(mocks.invoke).toHaveBeenCalledWith('tts_finetune_collect_and_start', { characterId: ada.id });
    await select('Bo');
    await act(async () => first.resolve(false));
    expect(container.textContent).not.toContain(t.voiceFinetuneCancel);
    expect(container.textContent).not.toContain(t.voiceFinetuneGenerateDone);
    await click(t.voiceFinetuneStartTraining);
    expect(mocks.invoke).toHaveBeenCalledWith('tts_finetune_collect_and_start', { characterId: bo.id });
  });

  it('attaches a replacement sample once, preserves it on a failed upload and ignores a late upload to another role', async () => {
    vi.stubGlobal('FileReader', class {
      result = 'data:audio/wav;base64,YQ==';
      onload?: () => void;
      readAsDataURL() { this.onload?.(); }
    });
    const slow = pending<string>();
    const saveFile = vi.fn().mockResolvedValueOnce('/ada-1.wav').mockRejectedValueOnce(new Error('Invalid WAV'))
      .mockReturnValueOnce(slow.promise);
    mocks.invoke.mockImplementation(async (command) => {
      if (command === 'tts_save_voice_file') return saveFile();
      if (command === 'tts_read_voice_file') return 'data:audio/wav;base64,YQ==';
      return null;
    });
    await render([ada, bo], true);
    await click(t.voiceTabVoice);
    await upload('.wav', { name: 'voice.wav' });
    expect(mocks.invoke).toHaveBeenCalledWith('tts_save_voice_file', {
      characterId: ada.id, base64Data: 'data:audio/wav;base64,YQ==', extension: 'wav',
    });
    expect(mocks.invoke.mock.calls.filter(([name]) => name === 'tts_read_voice_file')).toHaveLength(1);
    await upload('.wav', { name: 'broken.wav' });
    expect(container.querySelector('[role=alert]')?.textContent).toContain('Invalid WAV');
    await click(t.characterSave);
    expect(mocks.upsert).toHaveBeenCalledWith(expect.objectContaining({
      id: ada.id, voice: expect.objectContaining({ referenceSamplePath: '/ada-1.wav' }),
    }));
    await upload('.wav', { name: 'late.wav' });
    await select('Bo');
    expect(button(t.characterSave).disabled).toBe(false);
    await act(async () => slow.resolve('/ada-2.wav'));
    expect(container.querySelector('audio')).toBeNull();
    expect(container.textContent).not.toContain('Invalid WAV');
  });

  it('waits for the saved WAV and retries preview when identical content reuses the same path', async () => {
    vi.stubGlobal('FileReader', class {
      result = 'data:audio/mpeg;base64,YQ==';
      onload?: () => void;
      readAsDataURL() { this.onload?.(); }
    });
    const saved = pending<string>();
    const read = vi.fn().mockRejectedValueOnce(new Error('Read busy')).mockReturnValueOnce(saved.promise);
    mocks.invoke.mockImplementation(async (command) => {
      if (command === 'tts_save_voice_file') return voice.referenceSamplePath;
      if (command === 'tts_read_voice_file') return read();
      return null;
    });
    await render([{ ...ada, voice }], true);
    await click(t.voiceTabVoice);
    expect(container.textContent).toContain('Read busy');
    await upload('.mp3', { name: 'retry.mp3' });
    expect(read).toHaveBeenCalledTimes(2);
    expect(container.querySelector('audio')).toBeNull();
    await act(async () => saved.resolve('data:audio/wav;base64,Yg=='));
    const preview = container.querySelector('audio')!;
    expect(preview.src).toBe('data:audio/wav;base64,Yg==');
    expect(container.textContent).not.toContain(t.voiceSampleLoaded);
    await act(async () => { preview.dispatchEvent(new Event('loadedmetadata')); });
    expect(container.textContent).toContain(t.voiceSampleLoaded);
    expect(container.textContent).not.toContain('Read busy');
  });

  it('does not report a missing reference sample as loaded', async () => {
    mocks.invoke.mockImplementation(async (command) => {
      if (command === 'tts_read_voice_file') throw new Error('File missing');
      return null;
    });
    await render([{ ...ada, voice }], true);
    await click(t.voiceTabVoice);
    expect(container.textContent).not.toContain(t.voiceSampleLoaded);
    expect(container.querySelector('[role=alert]')?.textContent).toContain('File missing');
    expect(button(t.voiceSampleReplace).disabled).toBe(false);
  });

  it('rejects oversized audio before reading it, and reports a browser decode failure', async () => {
    const read = vi.fn();
    vi.stubGlobal('FileReader', class { readAsDataURL = read; });
    mocks.invoke.mockImplementation(async (command) =>
      command === 'tts_read_voice_file' ? 'data:audio/wav;base64,YmFk' : null);
    await render([{ ...ada, voice }], true);
    await click(t.voiceTabVoice);
    await act(async () => { container.querySelector('audio')!.dispatchEvent(new Event('error')); });
    expect(container.textContent).not.toContain(t.voiceSampleLoaded);
    expect(container.querySelector('[role=alert]')?.textContent).toContain(t.voiceSampleRef);
    await upload('.wav', { name: 'huge.wav', size: 50 * 1024 * 1024 + 1 });
    expect(read).not.toHaveBeenCalled();
    expect(container.textContent).toContain('50 MiB');
    expect(mocks.invoke).not.toHaveBeenCalledWith('tts_save_voice_file', expect.anything());
  });

  it('keeps the activity form mounted if automatic model persistence fails', async () => {
    await render([{ ...ada, voice }], true);
    await click(t.voiceTabVoice);
    await click(t.characterActivityTab);
    await edit(container.querySelector('textarea')!, 'Keep this objective');
    mocks.upsert.mockResolvedValueOnce(false);
    await act(async () => events.get('tts-finetune-done')!({
      payload: { character_id: ada.id, model_path: '/ada/model.pth' },
    }));
    expect(mocks.upsert).toHaveBeenCalledOnce();
    expect(container.textContent).not.toContain(t.characterActivitySaveCard);
    expect(container.querySelector('textarea')?.value).toBe('Keep this objective');
    await click(t.characterActivitySave);
    expect(mocks.configure).toHaveBeenCalledWith(ada.id, expect.objectContaining({ objective: 'Keep this objective' }));
  });

  it('recovers a model trained while closed and ignores previous-role events', async () => {
    mocks.invoke.mockImplementation(async (command, args) =>
      command === 'tts_finetune_status' && args.characterId === ada.id ? '/ada/model.pth' : null);
    await render([{ ...ada, voice }, { ...bo, voice }], true);
    await click(t.voiceTabVoice);
    expect(mocks.upsert).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      id: ada.id, voice: expect.objectContaining({ fineTunedModelPath: '/ada/model.pth' }),
    }));
    const stale = events.get('tts-finetune-done')!;
    await select('Bo');
    await act(async () => stale({ payload: { character_id: ada.id, model_path: '/obsolete.pth' } }));
    expect(container.textContent).not.toContain(t.voiceFinetuneDone);
    expect(mocks.upsert).toHaveBeenCalledOnce();
  });

  it('does not hand a delayed model script to a changed reference or a different role', async () => {
    const response = { response: { choices: [{ message: { content: 'A test line. '.repeat(10) } }] } };
    const first = pending<typeof response>();
    const second = pending<typeof response>();
    mocks.runModel.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise).mockResolvedValue(response);
    await render([{ ...ada, voice }, { ...bo, voice: { ...voice, referenceSamplePath: '/bo.wav' } }], true);
    await click(t.voiceTabVoice);
    const generate = button(t.voiceFinetuneGenerate);
    await act(async () => { generate.click(); generate.click(); });
    expect(mocks.runModel).toHaveBeenCalledOnce();
    await edit(field(t.voiceReferenceText), 'Changed transcript');
    await act(async () => first.resolve(response));
    expect(mocks.invoke).not.toHaveBeenCalledWith('tts_generate_training_data', expect.anything());
    expect(container.querySelector('[role=alert]')).not.toBeNull();

    await click(t.voiceFinetuneGenerate);
    await select('Bo');
    await act(async () => second.resolve(response));
    expect(mocks.invoke).not.toHaveBeenCalledWith('tts_generate_training_data', expect.anything());
    await click(t.voiceFinetuneGenerate);
    expect(mocks.runModel).toHaveBeenLastCalledWith(expect.objectContaining({ userPrompt: expect.stringContaining('Bo') }));
    expect(mocks.invoke).toHaveBeenCalledWith('tts_generate_training_data', expect.objectContaining({
      characterId: bo.id, refAudioPath: '/bo.wav', promptText: 'Hello',
    }));
  });

  it('reports cancellation errors without losing training status and lets the user retry', async () => {
    const cancel = vi.fn().mockRejectedValueOnce(new Error('Cancel failed')).mockResolvedValueOnce(null);
    mocks.invoke.mockImplementation(async (command) => {
      if (command === 'tts_check_training_data_exists') return true;
      if (command === 'tts_finetune_cancel') return cancel();
      return null;
    });
    await render([{ ...ada, voice }], true);
    await click(t.voiceTabVoice);
    await click(t.voiceFinetuneStartTraining);
    await click(t.voiceFinetuneCancel);
    expect(container.querySelector('[role=alert]')?.textContent).toContain('Cancel failed');
    await click(t.voiceFinetuneCancel);
    expect(container.querySelector('[role=alert]')).toBeNull();
    expect(button(t.voiceFinetuneStartTraining).disabled).toBe(false);
  });

  it('retries a failed scan, rejects a stale preview and reports partial cleanup without claiming success', async () => {
    const summary = vi.fn()
      .mockRejectedValueOnce(new Error('unavailable'))
      .mockResolvedValueOnce({ revision: 2, storageState: 'first', orphanBytes: 400, totalBytes: 4096 })
      .mockResolvedValue({ revision: 2, storageState: 'changed', orphanBytes: 300, totalBytes: 3996 });
    const clean = vi.fn().mockRejectedValueOnce(new Error('voice-storage-changed'))
      .mockResolvedValueOnce({ deletedFiles: 1, freedBytes: 100, failedEntries: 2 });
    mocks.invoke.mockImplementation(async (command, args) => {
      if (command === 'tts_voice_storage_summary') return summary();
      if (command === 'tts_prune_voice_storage') return clean(args);
      return null;
    });
    await render([ada], true);
    await click(t.voiceTabVoice);
    expect(container.textContent).toContain(t.voiceStorageReadError);
    expect(container.textContent).not.toContain(t.voiceStorageClean);
    await click(t.onboardingRetry);
    for (const expectedStorageState of ['first', 'changed']) {
      await click(t.voiceStorageClean);
      await click(t.voiceStorageDelete);
      expect(clean).toHaveBeenLastCalledWith({
        expectedRevision: 2, expectedStorageState, protectedCharacterIds: [ada.id],
      });
    }
    expect(mocks.error).toHaveBeenCalledWith(t.voiceStorageChanged);
    expect(mocks.warning).toHaveBeenCalledWith(t.voiceStoragePartial.replace('{{size}}', '100 B'));
    expect(mocks.success).not.toHaveBeenCalled();
    expect(summary).toHaveBeenCalledTimes(4);
    expect(button(t.voiceStorageClean).disabled).toBe(false);
  });

  it.each([false, true])('keeps the rescan focus local unless the user moved away (%s)', async (move) => {
    const initial = { revision: 1, totalBytes: 300, orphanBytes: 200, storageState: 'one' };
    const recheck = pending<typeof initial>();
    const summary = vi.fn().mockResolvedValueOnce(initial).mockReturnValue(recheck.promise);
    mocks.invoke.mockImplementation(async command => {
      if (command === 'tts_voice_storage_summary') return summary();
      if (command === 'tts_prune_voice_storage') throw new Error('voice-storage-changed');
      return null;
    });
    await render([ada], true);
    await click(t.voiceTabVoice);
    button(t.voiceStorageClean).focus();
    await click(t.voiceStorageClean);
    await click(t.voiceStorageDelete);
    const group = container.querySelector('[role="group"][aria-label="' + t.voiceStorageTitle + '"]');
    expect(document.activeElement).toBe(group);
    if (move) button(t.voiceTabVoice).focus();
    await act(async () => recheck.resolve({ ...initial, storageState: 'two', orphanBytes: 100 }));
    expect(document.activeElement).toBe(button(move ? t.voiceTabVoice : t.voiceStorageClean));
  });

  it('uses only the selected role and its current library revision for orphan cleanup', async () => {
    const previous = pending<{ revision: number; orphanBytes: number; totalBytes: number }>();
    mocks.invoke.mockImplementation(async (command, args) => {
      if (command === 'tts_voice_storage_summary') {
        return args.protectedCharacterIds[0] === ada.id ? previous.promise : { revision: 2, orphanBytes: 100, totalBytes: 4096, storageState: 'second' };
      }
      if (command === 'tts_prune_voice_storage') return { deletedFiles: 1, freedBytes: 100, failedEntries: 0 };
      return null;
    });
    await render([ada, bo], true);
    await click(t.voiceTabVoice);
    await select('Bo');
    await act(async () => previous.resolve({ revision: 1, orphanBytes: 0, totalBytes: 50 }));
    await click(t.voiceStorageClean);
    const dialog = () => container.querySelector<HTMLElement>('[role=dialog] [role=dialog]')!;
    expect(dialog().textContent).toContain('100 B');
    await act(async () => dialog().querySelector<HTMLButtonElement>('button')!.click());
    expect(mocks.invoke).not.toHaveBeenCalledWith('tts_prune_voice_storage', expect.anything());
    await click(t.voiceStorageClean);
    await click(t.voiceStorageDelete);
    expect(mocks.invoke).toHaveBeenCalledWith('tts_prune_voice_storage', {
      expectedRevision: 2, expectedStorageState: 'second', protectedCharacterIds: [bo.id],
    });
  });
});
