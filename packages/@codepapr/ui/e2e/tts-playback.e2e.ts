import { test, expect, configureVoiceTest } from './fixtures';

const sentences = [
  '第一句，我们沿着河边的小路一直往前走。',
  '第二句，公园里有许多鲜花和高大的树木。',
  '第三句，远处的孩子们正在草地上放风筝。',
  '第四句，回家以前记得去面包店买点心',
];

for (const mode of ['whole', 'streamed-pipeline', 'streamed-pcm', 'ws-batch'] as const) {
  test(`chat plays and replays every sentence at 16 steps in ${mode} mode`, async ({ page }) => {
    await configureVoiceTest(page, mode);
    await page.goto('/');
    await page.getByRole('button', { name: 'Characters', exact: true }).click();
    await page.getByRole('button', { name: 'Enable', exact: true }).click();
    await page.getByTitle('Cancel', { exact: true }).click();
    await expect(page.getByTitle(/Show TTS server log/)).toBeVisible();
    await page.evaluate(async (playbackMode) => {
      const agentModule = '/src/store/agentStore.ts';
      const { useAgentStore } = await import(agentModule);
      const mock = window.__CODEPAPR_E2E__;
      const calls: unknown[] = [];
      let resume: (() => void) | undefined;
      const record = (cmd: string) => (args: unknown) => {
        calls.push({ cmd, args });
        if (calls.length === 1 && playbackMode === 'ws-batch') {
          return new Promise<void>((resolve) => { resume = resolve; });
        }
      };
      mock.setHandler('tts_synthesize_batch_ws', record('tts_synthesize_batch_ws'));
      mock.setHandler('tts_synthesize_batch_ws_nonblocking', record('tts_synthesize_batch_ws_nonblocking'));
      mock.setHandler('tts_synthesize_and_play', record('tts_synthesize_and_play'));
      mock.setHandler('qa_resume_voice', () => resume?.());
      mock.setHandler('qa_voice_calls', () => calls);
      mock.setHandler('qa_message', ({ content, isStreaming }: { content: string; isStreaming: boolean }) => {
        useAgentStore.setState({
          messages: [{ id: 'speech-qa', role: 'assistant', content, isStreaming, timestamp: Date.now() }],
        });
      });
    }, mode);
    const feed = (parts: string[], isStreaming: boolean) => page.evaluate(
      ({ content, isStreaming }) => window.__TAURI_INTERNALS__.invoke('qa_message', { content, isStreaming }),
      { content: parts.join(''), isStreaming },
    );
    const readCalls = () => page.evaluate(() => window.__TAURI_INTERNALS__.invoke<
      { cmd: string; args: { text?: string; sentences?: string[]; sampleSteps: number; playbackMode?: string } }[]
    >('qa_voice_calls'));
    await feed(sentences.slice(0, 1), true);
    await expect(page.getByText(sentences[0], { exact: true })).toBeVisible();
    await expect.poll(async () => (await readCalls()).length).toBe(mode === 'whole' ? 0 : 1);

    await feed(sentences, true);
    await expect(page.getByText(sentences.join(''), { exact: true })).toBeVisible();
    await feed(sentences, false);
    if (mode === 'ws-batch') {
      await page.evaluate(() => window.__TAURI_INTERNALS__.invoke('qa_resume_voice'));
    }

    const expectedCalls = mode === 'whole' ? 1 : mode === 'ws-batch' ? 2 : 4;
    await expect.poll(async () => (await readCalls()).length).toBe(expectedCalls);
    const verify = (calls: Awaited<ReturnType<typeof readCalls>>) => {
      expect(calls.map(({ args }) => args.sentences?.join('') ?? args.text).join('')).toBe(sentences.join(''));
      expect(calls.every(({ args }) => args.sampleSteps === 16)).toBe(true);
      if (mode === 'ws-batch') {
        expect(calls.every(({ cmd }) => cmd === 'tts_synthesize_batch_ws')).toBe(true);
        expect(calls.flatMap(({ args }) => args.sentences)).toEqual(sentences);
      } else {
        expect(calls.every(({ args }) => args.playbackMode === mode)).toBe(true);
      }
    };
    verify(await readCalls());

    const replay = page.getByRole('button', { name: 'Replay', exact: true });
    await replay.locator('../..').hover();
    await replay.click();
    await expect.poll(async () => (await readCalls()).length).toBe(expectedCalls * 2);
    verify((await readCalls()).slice(expectedCalls));
  });
}

test('switching a conversation interrupts voice without reading a restored reply', async ({ page }) => {
  await configureVoiceTest(page, 'whole');
  await page.goto('/');
  await page.getByRole('button', { name: 'Characters', exact: true }).click();
  await page.getByRole('button', { name: 'Enable', exact: true }).click();
  await page.getByTitle('Cancel', { exact: true }).click();
  await expect(page.getByTitle(/Show TTS server log/)).toBeVisible();
  await page.evaluate(async () => {
    const agentModule = '/src/store/agentStore.ts';
    const { useAgentStore } = await import(agentModule);
    const mock = window.__CODEPAPR_E2E__;
    const spoken: string[] = [];
    mock.setHandler('tts_synthesize_and_play', ({ text }: { text: string }) => { spoken.push(text); });
    mock.setHandler('tts_stop_playback', () => { spoken.push('stop'); });
    mock.setHandler('qa_spoken', () => spoken);
    mock.setHandler('qa_session', ({ session, text, isStreaming }: { session: string; text: string; isStreaming: boolean }) => {
      useAgentStore.setState({
        activeSessionId: session,
        messages: [{ id: 'legacy-id', role: 'assistant', timestamp: 1, content: text, isStreaming }],
      });
    });
  });
  const frame = async (session: string, text: string, isStreaming: boolean) => {
    await page.evaluate((args) => window.__TAURI_INTERNALS__.invoke('qa_session', args), { session, text, isStreaming });
    await expect(page.getByText(text, { exact: true })).toBeVisible();
    await page.evaluate(() => new Promise<void>((done) => requestAnimationFrame(() => requestAnimationFrame(() => done()))));
  };
  const spoken = () => page.evaluate(() => window.__TAURI_INTERNALS__.invoke<string[]>('qa_spoken'));
  await frame('active', sentences[0], true);
  await frame('restored', sentences[1], false);
  expect((await spoken()).filter((item) => item !== 'stop')).toEqual([]);
  expect(await spoken()).toContain('stop');
  await frame('restored', sentences[2], true);
  await frame('restored', sentences[2], false);
  await expect.poll(async () => (await spoken()).filter((item) => item !== 'stop')).toEqual([sentences[2]]);
});

test('switching sessions stops manual replay even when automatic speech is off', async ({ page }) => {
  await configureVoiceTest(page, 'ws-batch');
  await page.goto('/');
  await page.getByRole('button', { name: 'Characters', exact: true }).click();
  await page.getByRole('button', { name: 'Enable', exact: true }).click();
  await page.getByTitle('Cancel', { exact: true }).click();
  await expect(page.getByTitle(/Show TTS server log/)).toBeVisible();
  await page.evaluate(async (content) => {
    const agentModule = '/src/store/agentStore.ts';
    const charactersModule = '/src/store/charactersStore.ts';
    const { useAgentStore } = await import(agentModule);
    const { useCharactersStore } = await import(charactersModule);
    const [character] = useCharactersStore.getState().characters;
    useCharactersStore.setState({ characters: [{ ...character, voice: { ...character.voice, enabled: false } }] });
    useAgentStore.setState({ activeSessionId: 'first', messages: [
      { id: 'answer', role: 'assistant', content, timestamp: 1 },
    ] });
    const mock = window.__CODEPAPR_E2E__;
    const log: string[] = [];
    let release: () => void;
    mock.setHandler('tts_stop_playback', () => { log.push('stop'); });
    mock.setHandler('tts_synthesize_batch_ws', ({ sentences }: { sentences: string[] }) => {
      log.push(...sentences);
      return new Promise<void>((resolve) => { release = resolve; });
    });
    mock.setHandler('qa_log', () => log.slice());
    mock.setHandler('qa_select_idle', () => {
      log.length = 0;
      useAgentStore.setState({ activeSessionId: 'second' });
    });
    mock.setHandler('qa_release', () => release());
  }, sentences.join(''));
  const log = () => page.evaluate(() => window.__TAURI_INTERNALS__.invoke<string[]>('qa_log'));
  const replay = page.getByRole('button', { name: 'Replay', exact: true });
  await replay.locator('../..').hover();
  await page.evaluate(async () => {
    await window.__TAURI_INTERNALS__.invoke('qa_select_idle');
    await new Promise<void>(done => requestAnimationFrame(() => requestAnimationFrame(() => done())));
  });
  expect(await log()).toEqual([]);
  await replay.locator('../..').hover();
  await replay.click();
  await expect.poll(async () => (await log()).slice(-3)).toEqual(sentences.slice(0, 3));
  await page.getByTitle('Create a new task session.', { exact: true }).click();
  await expect(replay).toHaveCount(0);
  await page.evaluate(() => window.__TAURI_INTERNALS__.invoke('qa_release'));
  await expect.poll(async () => (await log()).at(-1)).toBe('stop');
  expect((await log()).filter(item => item !== 'stop')).toEqual(sentences.slice(0, 3));
});

test('the voice log is readable in a narrow window and returns focus on Escape', async ({ page }) => {
  await page.setViewportSize({ width: 1000, height: 680 });
  await configureVoiceTest(page, 'whole');
  await page.goto('/');
  await page.getByRole('button', { name: 'Characters', exact: true }).click();
  await page.getByRole('button', { name: 'Enable', exact: true }).click();
  await page.getByTitle('Cancel', { exact: true }).click();
  const trigger = page.getByRole('button', { name: /Show TTS server log/ });
  await trigger.click();
  const log = page.getByRole('dialog', { name: /TTS server log/ });
  await expect(log).toBeInViewport({ ratio: 1 });
  await expect(log).toContainText('No log yet');
  await page.keyboard.press('Escape');
  await expect(log).toHaveCount(0);
  await expect(trigger).toBeFocused();
});
