import { test, expect } from './fixtures';

/**
 * Toast UI invariants: the container appears only after a toast is queued,
 * stacks vertically on the bottom-right, and dismiss button removes it.
 */
test.describe('Toast notifications', () => {
  test('container renders only when toasts exist', async ({ page }) => {
    await page.goto('/');

    // Initially no toast container in DOM.
    await expect(page.locator('[data-toast-container]')).toHaveCount(0);

    // Vite dev only. No production hook exposes the store.
    await page.evaluate(async () => {
      const mod = await import('/src/store/toastStore.ts');
      mod.toast.info('e2e hello');
    });

    const container = page.locator('[data-toast-container]');
    await expect(container).toHaveCount(1);
    await expect(container).toContainText('e2e hello');
  });

  test('dismiss button removes a toast', async ({ page }) => {
    await page.goto('/');

    await page.evaluate(async () => {
      const mod = await import('/src/store/toastStore.ts');
      mod.toast.warning('about to dismiss', { durationMs: 0 });
    });

    const card = page
      .locator('[data-toast-container] [role="status"], [data-toast-container] [role="alert"]')
      .first();
    await expect(card).toBeVisible();
    await card.getByRole('button').click();
    await expect(card).toHaveCount(0);
  });

  test('error variant uses alert role', async ({ page }) => {
    await page.goto('/');

    await page.evaluate(async () => {
      const mod = await import('/src/store/toastStore.ts');
      mod.toast.error('boom', { durationMs: 0 });
    });

    await expect(page.locator('[data-toast-container] [role="alert"]')).toHaveCount(1);
  });

  test('long messages remain readable and dismissible in a short window', async ({ page }) => {
    await page.setViewportSize({ width: 760, height: 480 });
    await page.goto('/');
    await page.evaluate(async () => {
      const modulePath = '/src/store/toastStore.ts';
      const { toast } = await import(modulePath);
      for (let i = 0; i < 5; i++) {
        toast.error('Detail\n'.repeat(200) + 'Last line ' + i, { title: 'Recount failed ' + i, durationMs: 0 });
      }
    });
    const stack = page.locator('[data-toast-container]');
    await expect(stack.getByRole('alert')).toHaveCount(5);
    await expect(stack).toBeInViewport({ ratio: 1 });
    for (const close of await stack.getByRole('button').all()) {
      await expect(close).toBeInViewport({ ratio: 1 });
    }
    const first = stack.getByRole('alert').first();
    const text = first.getByText(/Detail.*Last line 0/s).last();
    await text.hover();
    await page.mouse.wheel(0, 20000);
    await expect.poll(() => text.evaluate(el => {
      const body = el.parentElement!;
      return body.scrollTop > 0 && body.scrollHeight - body.scrollTop <= body.clientHeight + 2;
    })).toBe(true);
    await first.getByRole('button').click();
    await expect(stack.getByRole('alert')).toHaveCount(4);
    await expect(stack).not.toContainText('Last line 0');
  });
});
