import { redactSecrets } from '@codepapr/core';
import type { ProviderConfig } from './ILLMProvider';

export type ConnectionProfile = Pick<ProviderConfig, 'apiKey' | 'baseURL' | 'extraHeaders'>;
const credentialKey = /(?:auth(?:orization)?|key|pass(?:word|wd)?|secret|signature|sig|token|credential)$/i;

/** Display only. Keep routing parameters, never forward the masked URL. */
export function connectionAddress(value: string, secrets = new Set<string>()): string {
  let url: URL | undefined;
  try {
    url = new URL(value);
  } catch {
    // Invalid or relative URLs can still carry credentials in their query.
  }
  let masked = false;
  if (url?.username || url?.password) {
    for (const part of [url.username, url.password]) {
      secrets.add(part);
      try { secrets.add(decodeURIComponent(part)); } catch { /* Invalid escape: match literally. */ }
    }
    url.username = '***';
    url.password = '';
    masked = true;
  }
  const query = url?.searchParams ?? new URLSearchParams(value.split('?', 2)[1]?.split('#')[0]);
  for (const [key, text] of [...query]) {
    if (!credentialKey.test(key)) continue;
    secrets.add(text);
    query.set(key, '***');
    masked = true;
  }
  if (!url) return value.split(/[?#]/, 1)[0]!.replace(/\/\/[^/]*@/, '//***@');
  return masked ? url.href : value;
}

/** A gateway may echo credentials without their key names. Mask before clipping the response. */
export function connectionErrorText(message: string, target?: ConnectionProfile | string): string {
  const secrets = new Set<string>();
  const endpoint = typeof target === 'string' ? target : target?.baseURL;
  if (endpoint) {
    const summary = connectionAddress(endpoint, secrets);
    if (summary !== endpoint) message = message.split(endpoint).join(summary);
  }
  if (typeof target === 'object') {
    secrets.add(target.apiKey.trim());
    for (const value of Object.values(target.extraHeaders ?? {})) {
      if (typeof value !== 'string') continue;
      secrets.add(value.trim());
      secrets.add(value.trim().replace(/^(?:Bearer|Basic)\s+/i, ''));
    }
  }
  for (const raw of [...secrets]) {
    secrets.add(JSON.stringify(raw).slice(1, -1));
    try { secrets.add(encodeURIComponent(raw)); } catch { /* Keep malformed Unicode literal. */ }
  }
  for (const value of [...secrets].sort((a, b) => b.length - a.length)) {
    if (!value || !message.includes(value)) continue;
    // A one-character header such as "1" should not destroy HTTP codes or ordinary words.
    message = /^\w{1,3}$/.test(value)
      ? message.replace(new RegExp(`\\b${value}\\b`, 'g'), '••••')
      : message.split(value).join('••••');
  }
  return redactSecrets(message);
}
