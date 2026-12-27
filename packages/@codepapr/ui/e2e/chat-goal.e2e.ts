import { test, expect } from './fixtures';
import { bootStreamingChat } from './streamingChat';

test('stopping a goal in its banner cancels an unanswered model request without losing queued work', async ({ page }) => {
  await bootStreamingChat(page);
  await page.getByRole('button', { name: /New Session/ }).click();
  const input = page.locator('.chat-input-box textarea');
  const requests = () => page.evaluate(() => window.__TAURI_INTERNALS__.invoke<string[]>('fixture-prompts'));
  await input.fill('/goal verify the completed changes');
  await input.press('Enter');
  await expect.poll(requests).toHaveLength(1);
  const stopGoal = page.locator('.goal-banner__stop');
  await expect(stopGoal).toBeVisible();
  await input.fill('Next independent task');
  await input.press('Enter');
  const queue = page.getByTestId('queue-strip');
  await expect(queue.getByRole('listitem')).toHaveCount(1);
  await stopGoal.click();
  // The response gate is deliberately still closed here.
  await expect(page.getByRole('button', { name: 'Stop current turn' })).toHaveCount(0);
  await expect(stopGoal).toHaveCount(0);
  await expect(queue.getByRole('button', { name: 'Resume' })).toBeVisible();
  await page.evaluate(() => window.__TAURI_INTERNALS__.invoke('fixture-release'));
  expect(await requests()).toHaveLength(1);
  await queue.getByRole('button', { name: 'Resume' }).click();
  await expect(page.getByText('Complete turn 2.', { exact: true })).toBeVisible();
  expect((await requests())[1]).toContain('Next independent task');
  await expect(page.getByText('Complete turn 1.', { exact: true })).toHaveCount(0);
});
