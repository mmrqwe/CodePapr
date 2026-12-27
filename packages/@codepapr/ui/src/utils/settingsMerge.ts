import type { Settings } from '../store/agentStore';

type Key = keyof Settings;

// Keep a profile, its selected endpoint, and its credentials on the same side.
// This includes flat settings persisted for older versions of the app.
const profiles = new Set<Key>([
  'modelProfiles', 'primaryProfileId', 'fastProfileId', 'mentorProfileId',
  'apiMode', 'apiFormat', 'provider', 'deepseek', 'custom', 'local', 'baseURL', 'model', 'apiKey',
  'extraHeaders', 'requestBodyOverrides', 'thinkingEnabled', 'thinkingEffort', 'thinkingBudgetTokens',
  'thinkingPayload', 'temperature', 'topP', 'maxTokens', 'maxContextTokens', 'multimodalEnabled',
  'fastModelEnabled', 'fastModel', 'fastApiMode', 'fastApiFormat', 'fastApiKey', 'fastBaseURL', 'fastRequestBodyOverrides',
  'mentorEnabled', 'mentorModel', 'mentorBaseURL', 'mentorApiKey', 'mentorApiFormat', 'mentorApiMode', 'mentorExtraHeaders',
  'mentorRequestBodyOverrides', 'mentorMaxTokens', 'mentorThinkingEnabled', 'mentorThinkingEffort',
  'mentorThinkingBudgetTokens', 'mentorThinkingPayload',
]);

function differs(a: Settings, b: Settings, key: Key): boolean {
  return !Object.is(a[key], b[key]) && JSON.stringify(a[key]) !== JSON.stringify(b[key]);
}

export function editedSettings(initial: Settings, local: Settings, edited: Set<Key>): Partial<Settings> {
  return Object.fromEntries([...edited].filter(key => differs(initial, local, key)).map(key => [key, local[key]]));
}

export function mergeSettings(baseline: Settings, desired: Settings, latest: Settings) {
  const mine = { ...latest };
  const theirs = { ...latest };
  const conflicts: Key[] = [];
  const edited = new Set<Key>();
  const keys = Object.keys(desired) as Key[];
  const groups = [profiles, ...keys.filter(key => key !== 'recentWorkspaces' && !profiles.has(key)).map(key => [key])];
  for (const group of groups) {
    const fields = [...group];
    if (!fields.some(key => differs(baseline, desired, key)) || !fields.some(key => differs(latest, desired, key))) continue;
    for (const field of fields) edited.add(field);
    const changed = Object.fromEntries(fields.map(key => [key, desired[key]]));
    Object.assign(mine, changed);
    if (fields.some(key => differs(baseline, latest, key))) conflicts.push(fields[0]!);
    else Object.assign(theirs, changed);
  }
  return { latest, mine, theirs, conflicts, edited };
}
