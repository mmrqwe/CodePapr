import { test, expect } from './fixtures';
import { openReview } from './reviewFixture';

test('the built-in themes keep selected text, hints and timestamps readable in the rendered UI', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await openReview(page);
  await expect(page.locator('.chat-input-box')).toHaveCSS('transition-duration', '0s');
  const results = await page.evaluate(async () => {
    const moduleName = '/src/store/themeStore.ts';
    const { useThemeStore } = await import(moduleName);
    const colors = (value: string) => value.match(/[\d.]+/g)!.map(Number);
    const luminance = (rgb: number[]) => {
      const [r, g, b] = rgb.map((v) => v <= 10 ? v / 3294.6 : ((v / 255 + 0.055) / 1.055) ** 2.4);
      return 0.2126 * r + 0.7152 * g + 0.0722 * b;
    };
    const contrast = (element: Element, placeholder = false) => {
      const fg = luminance(colors(getComputedStyle(element, placeholder ? '::placeholder' : null).color));
      const bg = [0, 0, 0];
      let opacity = 1;
      for (let node: Element | null = element; node && opacity > 0; node = node.parentElement) {
        const rgba = colors(getComputedStyle(node).backgroundColor);
        const alpha = rgba[3] ?? 1;
        for (let i = 0; i < 3; ++i) bg[i] += opacity * alpha * rgba[i];
        opacity *= 1 - alpha;
      }
      const surface = luminance(bg);
      return (Math.max(fg, surface) + 0.05) / (Math.min(fg, surface) + 0.05);
    };
    const samples: Record<string, number[]> = {};
    for (const theme of ['paper-light', 'paper-dark', 'midnight', 'nord', 'solarized-light', 'solarized-dark']) {
      for (const accent of [null, '#fff', '#000']) {
        useThemeStore.getState().applyFromSettings({
          lightTheme: theme, darkTheme: theme, themeMode: theme.endsWith('light') ? 'light' : 'dark',
          followSystem: false, accent, customThemes: {},
        });
        await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        const query = (selector: string) => document.querySelector(selector)!;
        const message = query('[data-message-role="user"]');
        samples[theme + ' ' + accent] = [
          contrast(query('button.bg-accent')), contrast(query('input[role="searchbox"]'), true),
          contrast(query('.chat-input-box textarea'), true), contrast(message),
          contrast(message.querySelector('p:last-child.select-none')!),
        ];
      }
    }
    return samples;
  });
  expect(Object.keys(results)).toHaveLength(18);
  for (const [theme, scores] of Object.entries(results)) {
    const labels = ['primary action', 'search hint', 'input hint', 'message', 'timestamp'];
    scores.forEach((score, i) => expect(score, theme + ' ' + labels[i]).toBeGreaterThanOrEqual(4.5));
  }
});
