const FETCH_TIMEOUT_MS = 60_000;
export const AGENTUSE_REPO = 'zerone-agent/agent-use-skills';

/** 目录探测可跳过 404。限流、超时与网络故障不能被误判为包内文件已移除。 */
export function fetchSkillData<T>(url: string, format: 'json' | 'text'): Promise<T>;
export function fetchSkillData<T>(url: string, format: 'json' | 'text', optional: true): Promise<T | null>;
export async function fetchSkillData<T>(
  url: string, format: 'json' | 'text', optional = false
): Promise<T | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    const response = await fetch(url, {
      signal: controller.signal,
      headers: { Accept: format === 'json' ? 'application/json' : 'text/plain' },
    });
    if (optional && response.status === 404) return null;
    if (!response.ok) throw new Error(`HTTP ${response.status} ${response.statusText ?? ''}`.trim());
    return format === 'json' ? await response.json() as T : await response.text() as T;
  } finally {
    clearTimeout(timer);
  }
}
