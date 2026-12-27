import type { PaprAccess, PaprAppSettings } from '@codepapr/types';

function same(a: PaprAccess | undefined, b: PaprAccess | undefined) {
  return a === b || a?.local === b?.local && a?.network === b?.network;
}

export function samePermissions(a: PaprAppSettings | null, b: PaprAppSettings | null): boolean {
  if (a === b) return true;
  return !!a && !!b && same(defaults(a), defaults(b))
    && Object.keys(a.appOverrides).length === Object.keys(b.appOverrides).length
    && Object.entries(a.appOverrides).every(([key, rule]) => same(b.appOverrides[key], rule));
}

const defaults = (s: PaprAppSettings) => ({ local: s.defaultLocal, network: s.defaultNetwork });

// Keep each application's local/network pair together. Combining the two
// independently could create a grant that neither window approved.
export function mergePermissions(base: PaprAppSettings, draft: PaprAppSettings, latest: PaprAppSettings) {
  let conflict = false;
  const originals = new Map(Object.entries(base.appOverrides));
  const edits = new Map(Object.entries(draft.appOverrides));
  const current = new Map(Object.entries(latest.appOverrides));
  const keys = new Set([...originals.keys(), ...edits.keys(), ...current.keys()]);
  function resolve(preferMine: boolean): PaprAppSettings {
    function pick(before: PaprAccess | undefined, mine: PaprAccess | undefined, other: PaprAccess | undefined) {
      if (same(before, mine)) return other;
      if (same(before, other) || same(mine, other)) return mine;
      conflict = true;
      return preferMine ? mine : other;
    }
    const fallback = pick(defaults(base), defaults(draft), defaults(latest))!;
    const overrides = new Map<string, PaprAccess>();
    for (const key of keys) {
      const access = pick(originals.get(key), edits.get(key), current.get(key));
      if (access) overrides.set(key, access);
    }
    return {
      defaultLocal: fallback.local, defaultNetwork: fallback.network,
      appOverrides: Object.fromEntries(overrides),
    };
  }
  const mine = resolve(true);
  return { mine, theirs: conflict ? resolve(false) : mine, latest, conflict };
}
