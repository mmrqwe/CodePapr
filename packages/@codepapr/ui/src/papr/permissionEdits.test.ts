import { afterEach, expect, it, vi } from 'vitest';
import type { PaprAccess, PaprAppSettings } from '@codepapr/types';
import { invoke } from '@tauri-apps/api/core';
import { mergePermissions, samePermissions } from './permissionEdits';
import { savePermissionDraft } from './permissionStore';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));
const rpc = vi.mocked(invoke);
const read: PaprAccess = { local: 'read', network: false };
const none: PaprAccess = { local: 'none', network: false };
const write: PaprAccess = { local: 'write', network: false };
const net: PaprAccess = { local: 'read', network: true };
const permissions = (appOverrides: Record<string, PaprAccess>): PaprAppSettings => ({
  defaultLocal: 'read', defaultNetwork: false, appOverrides,
});
afterEach(() => { rpc.mockReset(); });

it('treats the permission pair as one edit and preserves unrelated project changes on either choice', () => {
  const old = permissions({ 'a::demo': read, 'b::demo': read, obsolete: none });
  const mine = permissions({ 'a::demo': net, 'b::demo': read });
  const theirs = permissions({ 'a::demo': write, 'b::demo': none, obsolete: none, 'c::demo': read });
  const merged = mergePermissions(old, mine, theirs);
  expect(merged.conflict).toBe(true);
  expect(merged.mine).toEqual(permissions({ 'a::demo': net, 'b::demo': none, 'c::demo': read }));
  expect(merged.theirs).toEqual(permissions({ 'a::demo': write, 'b::demo': none, 'c::demo': read }));
  expect(theirs.appOverrides.obsolete).toEqual(none);
});

it('distinguishes a removal from a concurrent change to the same grant', () => {
  const base = permissions({ key: read });
  const cleared = permissions({});
  const changed = permissions({ key: none });
  expect(mergePermissions(base, cleared, changed)).toMatchObject({ conflict: true, mine: cleared, theirs: changed });
  expect(mergePermissions(base, changed, cleared)).toMatchObject({ conflict: true, mine: changed, theirs: cleared });
  expect(mergePermissions(base, cleared, cleared).conflict).toBe(false);
});

it('does not rewrite a matching change after an uncertain save or a change in map order', async () => {
  const mine = permissions({ a: none, b: net });
  const other = permissions({ b: net, a: none });
  expect(samePermissions(mine, other)).toBe(true);
  rpc.mockResolvedValueOnce(other);
  expect(await savePermissionDraft(permissions({}), mine)).toEqual({ saved: other });
  expect(rpc).toHaveBeenCalledOnce();
});

it('keeps concurrent legacy migrations scoped to the affected project', () => {
  const legacy = permissions({ demo: read });
  const theirs = permissions({ 'elsewhere::demo': read });
  const mine = permissions({ 'here::demo': none });
  const result = mergePermissions(legacy, mine, theirs);
  expect(result.conflict).toBe(false);
  expect(result.mine).toEqual(permissions({ 'here::demo': none, 'elsewhere::demo': read }));
});

it('limits automatic merges under contention and refuses unreadable replies', async () => {
  const base = permissions({});
  const desired = permissions({ key: none });
  for (let i = 1; i <= 4; i++) rpc.mockResolvedValueOnce(permissions({ [i]: read }));
  await expect(savePermissionDraft(base, desired)).rejects.toThrow(/changing/);
  expect(rpc).toHaveBeenCalledTimes(3);
  rpc.mockReset().mockResolvedValue({ defaultLocal: 'none' });
  await expect(savePermissionDraft(base, desired)).rejects.toThrow(/invalid application/i);
  expect(rpc).toHaveBeenCalledOnce();
});
