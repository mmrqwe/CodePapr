import { test, expect } from './fixtures';
import { openStreamingChat } from './streamingChat';

const decision = {
  header: 'Review',
  question: 'May I implement the plan?',
  options: [{ label: 'Approve' }, { label: 'Disapprove' }],
};

test('an actual question tool call pauses the queue and respects a negative answer', async ({ page }) => {
  const { input, prompts, finish, queue } = await openStreamingChat(page, decision);
  await input.fill('Unrelated task');
  await input.press('Enter');
  await expect(queue.getByRole('listitem')).toHaveCount(1);
  await finish();
  await expect(page.getByRole('heading', { name: decision.question })).toBeVisible();
  const resume = queue.getByRole('button', { name: 'Resume', exact: true });
  await expect(resume).toBeVisible();
  expect(await prompts()).toHaveLength(1);
  const deny = page.getByRole('button', { name: 'Disapprove', exact: true });
  await deny.click();
  await page.getByRole('button', { name: 'Confirm Selection' }).click();
  await expect(page.getByText('Complete turn 2.', { exact: true })).toBeVisible();
  await expect(resume).toBeVisible();
  expect(await prompts()).toEqual([
    expect.stringContaining('Start first turn'), expect.stringContaining('Do not start execution'),
  ]);
  await resume.click();
  await expect(page.getByText('Complete turn 3.', { exact: true })).toBeVisible();
  expect(await prompts()).toHaveLength(3);
  expect((await prompts())[2]).toContain('Unrelated task');
});

test('selecting an explicit plan approval shows its effect before sending', async ({ page }) => {
  const { finish, prompts } = await openStreamingChat(page, '## Decision | Implement now?\n1. Approve\n2. Only review');
  await finish();
  await page.getByRole('button', { name: 'Approve', exact: true }).click();
  const confirm = page.getByRole('button', { name: 'Approve and start execution' });
  await expect(confirm).toBeVisible();
  expect(await prompts()).toHaveLength(1);
  await confirm.click();
  await expect(page.getByText('Complete turn 2.', { exact: true })).toBeVisible();
  expect((await prompts())[1]).toContain('approval to execute');
});

test('changing a multi-select answer preserves a typed condition', async ({ page }) => {
  const { finish, prompts } = await openStreamingChat(page, { ...decision, multiple: true });
  await finish();
  const note = page.getByRole('group', { name: decision.question }).getByRole('textbox');
  await note.fill('Wait until review is complete');
  const choice = page.getByRole('button', { name: 'Approve', exact: true });
  await choice.click();
  await expect(choice).toHaveAttribute('aria-pressed', 'true');
  await expect(note).toHaveValue('Wait until review is complete');
  await page.getByRole('button', { name: /Confirm Selection/ }).click();
  await expect(page.getByText('Complete turn 2.', { exact: true })).toBeVisible();
  expect((await prompts())[1]).toContain('Wait until review is complete');
  expect((await prompts())[1]).toContain('Do not start execution');
});

test('IME confirmation and Enter repeat never submit a partially typed plan answer', async ({ page }) => {
  const { finish, prompts } = await openStreamingChat(page, { ...decision, multiple: true });
  await finish();
  const note = page.getByRole('group', { name: decision.question }).getByRole('textbox');
  await note.fill('先检查');
  for (const key of [{ isComposing: true }, { keyCode: 229 }, { repeat: true }]) {
    await note.dispatchEvent('keydown', { key: 'Enter', ...key, bubbles: true });
    await expect(note).toBeEditable();
  }
  expect(await prompts()).toHaveLength(1);
  await note.fill('先检查，等我确认再执行');
  await note.press('Enter');
  await expect(page.getByText('Complete turn 2.', { exact: true })).toBeVisible();
  expect(await prompts()).toEqual([
    expect.stringContaining('Start first turn'), expect.stringContaining('先检查，等我确认再执行'),
  ]);
});

test('a decision with two questions sends one complete answer', async ({ page }) => {
  const { finish, prompts } = await openStreamingChat(page, [
    '## Decision | Choose a framework',
    '1. Vue', '2. React',
    '## Decision | Should I implement it?',
    '1. Approve', '2. Review first',
  ].join('\n'));
  await finish();
  await page.getByRole('button', { name: 'Vue', exact: true }).click();
  const confirm = page.getByRole('button', { name: /Confirm Selection/ });
  await expect(confirm).toHaveCount(1);
  await expect(confirm).toBeDisabled();
  await page.getByRole('button', { name: 'Review first', exact: true }).click();
  await confirm.click();
  await expect(page.getByText('Complete turn 2.', { exact: true })).toBeVisible();
  const all = await prompts();
  expect(all).toHaveLength(2);
  for (const item of ['Choose a framework', 'Vue', 'Should I implement it?', 'Review first', 'Do not start execution']) {
    expect(all[1]).toContain(item);
  }
});

test('answer drafts stay with their question across session and composer changes', async ({ page }) => {
  const { input, finish, prompts } = await openStreamingChat(page, { ...decision, multiple: true });
  await finish();
  const note = page.getByRole('group', { name: decision.question }).getByRole('textbox');
  const choice = page.getByRole('button', { name: 'Disapprove', exact: true });
  await input.fill('Keep my next message');
  await note.fill('Retain local changes');
  await choice.click();
  await expect(choice).toHaveAttribute('aria-pressed', 'true');
  await page.getByTitle('Create a new task session.', { exact: true }).click();
  await expect(note).toHaveCount(0);
  await expect(input).toHaveValue('');
  await page.getByRole('button', { name: 'Start first turn', exact: true }).click();
  await expect(input).toHaveValue('Keep my next message');
  await expect(note).toHaveValue('Retain local changes');
  await expect(choice).toHaveAttribute('aria-pressed', 'true');
  await page.getByRole('button', { name: /Confirm Selection/ }).click();
  await expect(page.getByText('Complete turn 2.', { exact: true })).toBeVisible();
  await expect(input).toHaveValue('Keep my next message');
  expect((await prompts())[1]).toContain('Retain local changes');
});

test('resetting a plan reply reopens the card without resubmitting consent or overwriting the composer', async ({ page }) => {
  const { input, finish, prompts } = await openStreamingChat(page, decision);
  await finish();
  const approve = page.getByRole('button', { name: 'Approve', exact: true });
  const deny = page.getByRole('button', { name: 'Disapprove', exact: true });
  await approve.click();
  await page.getByRole('button', { name: 'Approve and start execution' }).click();
  await expect(page.getByText('Complete turn 2.', { exact: true })).toBeVisible();
  await input.fill('Draft after approval');
  // Seeing the last text delta does not mean the agent has finished saving.
  // A disabled button cannot take focus and Enter would submit the draft.
  const reset = page.getByRole('button', { name: 'Reset to here' }).last();
  await expect(reset).toBeEnabled();
  await reset.focus();
  await expect(reset).toBeFocused();
  await page.keyboard.press('Enter');
  const dialog = page.getByRole('dialog', { name: /Reset .*conversation/ });
  await expect(dialog).toContainText('Choose an answer again.');
  await dialog.getByRole('button', { name: 'Reset', exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect(deny).toBeEnabled();
  await expect(approve).toHaveAttribute('aria-pressed', 'false');
  await expect(input).toHaveValue('Draft after approval');
  expect(await prompts()).toHaveLength(2);
  await deny.click();
  await page.getByRole('button', { name: 'Confirm Selection' }).click();
  await expect(page.getByText('Complete turn 3.', { exact: true })).toBeVisible();
  expect((await prompts())[2]).toContain('Do not start execution');
});
