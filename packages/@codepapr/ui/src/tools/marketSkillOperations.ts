import { errorMessage } from '@codepapr/common';
import { readProjectFile } from '../utils/projectConfigFiles';
import {
  buildLockEntry, collectDefinitionIds, collectOverwriteCandidates, collectUninstallSkillIds,
  findLockEntry, isSkillFile, isSkillId, isSkillSource, loadSkillsLockSnapshot, pruneSkillFromLock, readExistingSkillFiles,
  removeListingFromLock, saveSkillsLock, skillMarkdownPath, trackedSkillPaths, upsertLockEntry,
  type SkillCatalogRef, type SkillListingRef, type SkillLockFileEntry, type SkillsLockFile, type SkillsLockSnapshot,
} from '../utils/skillsLock';
import type { PlannedFile, SkillInstallInvoke, SkillInstallPlan } from './marketSkillInstall';

interface SkillOperation {
  invoke: SkillInstallInvoke;
  workspacePath: string;
  active: () => boolean;
  definitions: readonly SkillCatalogRef[];
}

function managedPaths(id: string, entry: SkillLockFileEntry | undefined, source?: string): string[] {
  const paths = entry ? trackedSkillPaths(entry, id) : [];
  if (paths.length) return paths;
  if (source && isSkillSource(id, source)) return [source];
  return [];
}

function checkOwnership(
  affected: string[], remaining: SkillsLockFile, definitions: readonly SkillCatalogRef[]
): void {
  const reserved = Object.values(remaining.skills).flatMap(entry => entry.skillIds);
  for (const id of collectDefinitionIds(definitions)) {
    if (!affected.includes(id)) reserved.push(id);
  }
  const taken = new Set(reserved.map(id => id.toLowerCase()));
  for (const id of affected) {
    const lower = id.toLowerCase();
    if (taken.has(lower)) throw new Error(`Skill path conflict: ${id}`);
    taken.add(lower);
  }
}

function validatePlan(plan: SkillInstallPlan): void {
  if (!plan.skillFiles.length) throw new Error('Missing SKILL.md');
  const ids = plan.skillFiles.map(file => file.skillId);
  for (const file of plan.skillFiles) {
    if (!isSkillId(file.skillId) || file.relativePath !== skillMarkdownPath(file.skillId) || !file.content.trim()) {
      throw new Error(`Invalid skill: ${file.relativePath}`);
    }
  }
  const paths = new Set<string>();
  for (const file of [...plan.skillFiles, ...plan.extraFiles]) {
    const lower = file.relativePath.toLowerCase();
    if (paths.has(lower) || !ids.some(id =>
      file.relativePath.startsWith(`.CodePapr/skills/${id}/`) && isSkillFile(id, file.relativePath))) {
      throw new Error(`Invalid skill file: ${file.relativePath}`);
    }
    paths.add(lower);
  }
}

// 只操作登记到具体路径的文件，保留包内其他内容。文件变更全部成功后才写锁。
async function publish(
  { invoke, workspacePath }: SkillOperation, previous: SkillsLockSnapshot, next: SkillsLockFile,
  originals: Map<string, string>, deletions: string[], files: PlannedFile[] = []
) {
  const written: Array<{ relativePath: string; content: string | null }> = [];
  try {
    for (const file of files) {
      await invoke('write_text_file', {
        workspacePath, relativePath: file.relativePath, content: file.content,
        expectedOriginal: { content: originals.get(file.relativePath) ?? null },
      });
      written.push(file);
    }
    for (const relativePath of deletions) {
      const original = originals.get(relativePath);
      if (original === undefined) continue;
      const deleted = await invoke<boolean>('delete_workspace_file', {
        workspacePath, relativePath, expectedOriginal: { content: original },
      });
      if (!deleted) throw new Error(`File changed: ${relativePath}`);
      written.push({ relativePath, content: null });
    }
    if (next !== previous.lock) await saveSkillsLock(invoke, workspacePath, next, previous.original);
    return written.map(file => file.relativePath);
  } catch (error) {
    const failures = [errorMessage(error)];
    for (const { relativePath, content } of written.reverse()) {
      try {
        // 不覆盖期间另一编辑器写入的新版本。
        if (await readProjectFile(invoke, workspacePath, relativePath, 20_000_000) !== content) {
          failures.push(`File changed: ${relativePath}`);
        } else if (originals.has(relativePath)) {
          await invoke('write_text_file', {
            workspacePath, relativePath, content: originals.get(relativePath), expectedOriginal: { content },
          });
        } else if (content !== null) {
          await invoke('delete_workspace_file', { workspacePath, relativePath, expectedOriginal: { content } });
        }
      } catch (err) {
        failures.push(errorMessage(err));
      }
    }
    throw new Error(failures.join('\n'));
  }
}

/** 在项目的 queueSkillOperation 中，下载完成后才进入锁文件读改写阶段。 */
export async function changeMarketSkill(
  operation: SkillOperation,
  listing: SkillListingRef & { sourceRepo: string },
  plan: SkillInstallPlan | null,
  confirmOverwrite: () => boolean
) {
  const { invoke, workspacePath, active, definitions } = operation;
  if (!active()) return null;
  if (!isSkillId(listing.id) || !isSkillId(listing.name)) throw new Error('Invalid skill ID');
  if (plan) validatePlan(plan);
  const snapshot = await loadSkillsLockSnapshot(invoke, workspacePath);
  const current = snapshot.lock;
  if (!active()) return null;
  const entry = findLockEntry(current, listing);
  const remaining = removeListingFromLock(current, listing);
  const plannedIds = plan?.skillFiles.map(file => file.skillId) ?? [];
  const ids = collectDefinitionIds(definitions, current);
  // 无锁时，只能迁移与市场卡片和新方案都同名的旧版技能。
  const previous = collectUninstallSkillIds(listing, current, ids)
    .filter(id => entry || !plan || plannedIds.includes(id));
  for (const id of plannedIds) {
    const source = definitions.find(item => item.id === id)?.sourcePath;
    if (source && source !== skillMarkdownPath(id) && (!ids.has(id) || !previous.includes(id))) {
      throw new Error(`Skill path conflict: ${source}`);
    }
  }
  const removed = previous.filter(id => !plannedIds.includes(id));
  if (!plan && !removed.length) return null;
  checkOwnership([...plannedIds, ...removed], remaining, definitions);
  const files = plan ? [...plan.skillFiles, ...plan.extraFiles] : [];
  const targets = new Set(files.map(file => file.relativePath.toLowerCase()));
  const tracked = previous.flatMap(id => managedPaths(id, entry,
    ids.has(id) ? definitions.find(skill => skill.id === id)?.sourcePath : undefined));
  const obsolete = [...new Set(tracked)].filter(path => !targets.has(path.toLowerCase()));
  const originals = await readExistingSkillFiles(invoke, workspacePath, [
    ...(plan ? collectOverwriteCandidates(listing, current, plannedIds) : []),
    ...files.map(file => file.relativePath), ...obsolete,
  ]);
  if (!active() || (plan && originals.size && !confirmOverwrite())) return null;
  const next = plan ? upsertLockEntry(remaining, buildLockEntry({
    listingId: listing.id, listingName: listing.name, sourceRepo: listing.sourceRepo, ...plan,
  })) : remaining;
  const paths = await publish(operation, snapshot, next, originals, obsolete, files);
  return { lock: next, removed: removed.filter(id => ids.has(id)), paths };
}

/** 项目设置可删除单个子技能，保留同一包的其他子技能。 */
export async function deleteProjectSkill(
  operation: SkillOperation, skill: { id: string; relativePath: string }, expected: string | null
) {
  const { invoke, workspacePath, active } = operation;
  const { id, relativePath } = skill;
  if (!isSkillSource(id, relativePath)) throw new Error(`Invalid skill: ${relativePath}`);
  const snapshot = await loadSkillsLockSnapshot(invoke, workspacePath);
  const current = snapshot.lock;
  const owners = Object.values(current.skills).filter(entry => entry.skillIds.includes(id));
  if (owners.length > 1) throw new Error(`Skill path conflict: ${id}`);
  const tracked = managedPaths(id, owners[0], relativePath);
  const registered = tracked.includes(relativePath);
  const deletions = registered ? tracked : [relativePath];
  const next = registered ? pruneSkillFromLock(current, id) : current;
  const originals = await readExistingSkillFiles(invoke, workspacePath, deletions);
  if (!active()) return null;
  if (originals.get(relativePath) !== expected) throw new Error(`File changed: ${relativePath}`);
  await publish(operation, snapshot, next, originals, deletions);
  return relativePath;
}
