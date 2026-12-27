import type { ThemeTokens } from './types';

type RGB = [number, number, number];

export function hexToRgb(hex: string): RGB | null {
  if (typeof hex !== 'string') return null;
  const normalized = hex.replace(/^#/, '');
  const full =
    normalized.length === 3
      ? normalized
          .split('')
          .map((c) => c + c)
          .join('')
      : normalized;
  if (!/^[0-9a-fA-F]{6}$/.test(full)) {
    return null;
  }
  return [
    parseInt(full.slice(0, 2), 16),
    parseInt(full.slice(2, 4), 16),
    parseInt(full.slice(4, 6), 16),
  ];
}

export function mixHex(hex: string, other: RGB, ratio: number): string {
  const rgb = hexToRgb(hex);
  if (!rgb) return hex;
  const [r, g, b] = rgb;
  const mixed: [number, number, number] = [
    Math.round(r + (other[0] - r) * ratio),
    Math.round(g + (other[1] - g) * ratio),
    Math.round(b + (other[2] - b) * ratio),
  ];
  return `#${mixed.map((v) => v.toString(16).padStart(2, '0')).join('')}`;
}

function layer(color: string, background: string) {
  if (hexToRgb(color)) return color;
  const parts = typeof color === 'string' && color.match(/^rgba?\(\s*([\d.,\s]+)\)$/i);
  if (!parts) return background;
  const [r, g, b, a = 1] = parts[1].split(',').map(Number);
  if (![r, g, b].every((n) => n >= 0 && n <= 255) || !(a >= 0 && a <= 1)) return background;
  return mixHex(background, [r, g, b], a);
}

function luminance(color: string) {
  const channels = hexToRgb(color)!;
  const [r, g, b] = channels.map((n) => {
    const v = n / 255;
    return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrast(a: number, b: number) {
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
}

/** Keep the supplied shade if readable, otherwise move just far enough
 *  toward the higher contrast endpoint. Only runs when applying a theme. */
function readable(ink: string, surfaces: string[], minimum = 4.55) {
  if (!hexToRgb(ink) || !surfaces.length) return ink;
  const levels = surfaces.map(luminance);
  const score = (value: number) => Math.min(...levels.map((bg) => contrast(value, bg)));
  if (score(luminance(ink)) >= minimum) return ink;
  const end = score(0) > score(1) ? '#000000' : '#ffffff';
  const target = hexToRgb(end)!;
  let best = end;
  let lo = 0;
  let hi = 1;
  for (let i = 0; i < 8; ++i) {
    const mid = (lo + hi) / 2;
    const candidate = mixHex(ink, target, mid);
    if (score(luminance(candidate)) >= minimum) {
      best = candidate;
      hi = mid;
    } else lo = mid;
  }
  return best;
}

const ROLES = { accent: 'accent', danger: 'red', warn: 'amber', ok: 'green', info: 'cyan' };

/** Ink colors are derived from the selected palette, never written back to
 *  the user's theme. Preserve custom CSS expressions that cannot be measured. */
export function textTokens(tokens: ThemeTokens): ThemeTokens {
  const result: ThemeTokens = {};
  const surfaces = ['bg-base', 'bg-raised', 'bg-deep'].map((key) => tokens[key]).filter(hexToRgb);
  const message = surfaces.length && layer(tokens['accent-soft'], surfaces[0]);
  const content = message ? [...surfaces, message] : surfaces;
  for (const [name, min] of Object.entries({
    'foreground': 6.5, 'foreground-soft': 5.5, 'foreground-muted': 4.9, 'foreground-dim': 4.55,
  })) {
    result[name] = readable(tokens[name], content, min);
  }
  for (const [role, key] of Object.entries(ROLES)) {
    const solid = tokens[key];
    const tint = tokens[role === 'accent' ? 'accent-soft' : key + '-bg'];
    const background = surfaces.map((base) => layer(solid, base));
    const tinted = surfaces.map((base) => layer(tint, base));
    result['on-' + role] = readable('#ffffff', background, 7);
    const ink = role === 'accent' ? tokens['accent-text'] : solid;
    result[role + '-text'] = readable(ink, [...content, ...tinted]);
  }
  return result;
}
