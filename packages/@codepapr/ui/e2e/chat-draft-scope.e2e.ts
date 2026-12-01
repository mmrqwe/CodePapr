import { test, expect } from './fixtures';
import { tauriMockInitScript } from './tauriMock';

const image = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jAFsAAAAASUVORK5CYII=';

for (const scope of ['session', 'workspace'] as const) {
  test(`a pre-send ${scope} switch keeps the original draft out of the new composer`, async ({ page }) => {
    await page.addInitScript(`${tauriMockInitScript}
      window.__CODEPAPR_E2E__.setHandler('load_app_settings', () => ({
        settingsJson: JSON.stringify({ lang: 'en', apiMode: 'local', model: 'fixture-draft' }),
      }));
      window.__CODEPAPR_E2E__.setHandler('list_background_processes', () => []);
      window.__CODEPAPR_E2E__.setHandler('list_workspace_files', () => ({ root: '', entries: [], truncated: false }));
      window.__CODEPAPR_E2E__.setHandler('save_message_batch', () => ({ revision: 'f'.repeat(64) }));
    `);
    await page.goto('/');
    const composer = page.locator('textarea').last();
    await expect(composer).toBeVisible();

    await page.evaluate(async (png) => {
      const agentModule = '/src/store/agentStore.ts';
      const sendModule = '/src/store/internals/sendMessage.ts';
      const { useAgentStore } = await import(agentModule);
      const { isTurnInFlight } = await import(sendModule);
      // @ts-expect-error injected by tauriMock
      const mock = window.__CODEPAPR_E2E__;
      const makeSession = (id: string) => ({
        id, name: id, provider: 'local', model: 'fixture-draft', createdAt: 1, updatedAt: 1,
      });
      const origin = makeSession('origin');
      const other = makeSession('other');
      const preview = { id: 'image', mediaType: 'image/png', data: png };
      useAgentStore.setState({
        workspacePath: '/fixture/original-workspace',
        activeSessionId: origin.id,
        sessions: [origin, other],
        messages: [],
        sessionMessages: { origin: [], other: [] },
        _sessionInputState: { origin: { draft: 'Original draft', mode: 'agent', images: [preview], files: [] } },
      });
      let releaseImage: (() => void) | undefined;
      mock.setHandler('save_chat_image', () => new Promise((resolve) => {
        releaseImage = () => resolve({ path: '.CodePapr/chat-images/fixture.png' });
      }));
      mock.setHandler('qa_draft_snapshot', () => {
        const state = useAgentStore.getState();
        return {
          inFlight: isTurnInFlight(), staging: Boolean(releaseImage),
          origin: state._sessionInputState.origin,
          other: state._sessionInputState.other,
          messages: state.messages,
        };
      });
      mock.setHandler('qa_switch_draft_scope', ({ workspace }: { workspace: boolean }) => {
        if (workspace) {
          useAgentStore.getState().closeWorkspace();
          useAgentStore.setState({
            workspacePath: '/fixture/other-workspace', sessions: [other], activeSessionId: other.id,
            messages: [], sessionMessages: { other: [] },
          });
        } else {
          useAgentStore.getState().selectSession(other.id);
        }
      });
      mock.setHandler('qa_finish_image_staging', () => releaseImage?.());
    }, image);

    await expect(composer).toHaveValue('Original draft');
    await composer.press('Enter');
    const snapshot = () => page.evaluate(() => window.__TAURI_INTERNALS__.invoke<{
      inFlight: boolean; staging: boolean;
      origin?: { draft: string; images: unknown[] };
      other?: { draft: string; images: unknown[] }; messages: unknown[];
    }>('qa_draft_snapshot'));
    await expect.poll(async () => (await snapshot()).staging).toBe(true);
    await page.evaluate((workspace) => window.__TAURI_INTERNALS__.invoke('qa_switch_draft_scope', { workspace }), scope === 'workspace');
    await page.evaluate(() => window.__TAURI_INTERNALS__.invoke('qa_finish_image_staging'));
    await expect.poll(async () => (await snapshot()).inFlight).toBe(false);
    if (scope === 'session') {
      await expect.poll(async () => (await snapshot()).origin?.draft).toBe('Original draft');
      expect((await snapshot()).origin?.images).toHaveLength(1);
    } else {
      expect((await snapshot()).origin).toBeUndefined();
    }
    await expect(composer).toHaveValue('');
    await expect(page.getByRole('img', { name: 'pending' })).toHaveCount(0);
    expect((await snapshot()).other).toBeUndefined();
    expect((await snapshot()).messages).toEqual([]);
  });
}
