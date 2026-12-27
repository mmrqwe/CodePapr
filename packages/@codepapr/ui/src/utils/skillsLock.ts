/**
 * 项目级 Skill 市场安装锁：记录 listing id → 实际写入的 Skill 路径与 SHA-256。
 *
 * 插件包的市场卡片 id 往往不等于磁盘上的子 Skill 目录名；没有这张表，
 * 「已安装」会按卡片 id 对不上，重装也会漏掉子路径上的本地修改。
 */

import { sha256 } from '@codepapr/common';
import { readProjectFile } from './projectConfigFiles';

export const SKILLS_LOCK_PATH = '.CodePapr/skills-lock.json';
const MAX_LOCK_BYTES = 1_000_000;

export interface SkillLockFileEntry {
  listingId: string;
  listingName: string;
  source: string;
  sourceType: 'github';
  sourceRepo: string;
  skillIds: string[];
  files: Record<string, string>;
  installedAt: number;
}

export interface SkillsLockFile {
  version: 1;
  skills: Record<string, SkillLockFileEntry>;
}

export interface SkillListingRef {
  id: string;
  name: string;
}

export interface SkillCatalogRef {
  id?: string;
  name?: string;
  sourcePath?: string;
  rootPath?: string;
}

export interface SkillLockInvoke {
  <T>(command: string, args?: Record<string, unknown>): Promise<T>;
}

export function emptySkillsLock(): SkillsLockFile {
  return { version: 1, skills: {} };
}

export function skillMarkdownPath(skillId: string): string {
  return `.CodePapr/skills/${skillId}/SKILL.md`;
}

export function isSkillPathSegment(part: string): boolean {
  return !!part && part.trim() === part && !part.endsWith('.') && !/[\\/:*?"<>|#]/.test(part) &&
    ![...part].some(char => char.charCodeAt(0) < 32);
}

export function isSkillId(id: string): boolean {
  return id.split('/').every(isSkillPathSegment);
}

export function isSkillSource(id: string, path: string): boolean {
  const root = `.CodePapr/skills/${id}`;
  return isSkillId(id) && path.startsWith(root) && /^(?:\.md|\/skill\.md)$/i.test(path.slice(root.length));
}

export function isSkillFile(id: string, path: string): boolean {
  return isSkillId(id) && (isSkillSource(id, path) ||
    (path.startsWith(`.CodePapr/skills/${id}/`) && path.split('/').every(isSkillPathSegment)));
}

export function hashSkillContent(content: string): string {
  return sha256(content);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseStringRecord(value: unknown): Record<string, string> {
  if (!isRecord(value)) {
    return {};
  }
  const files: Record<string, string> = {};
  for (const [path, hash] of Object.entries(value)) {
    if (typeof hash === 'string' && hash.trim() && path.trim()) {
      files[path] = hash;
    }
  }
  return files;
}

function parseSkillIds(value: unknown, files: Record<string, string>): string[] {
  const fromField = Array.isArray(value)
    ? value.filter((id): id is string => typeof id === 'string' && id.trim().length > 0)
    : [];
  if (fromField.length > 0) {
    return [...new Set(fromField)];
  }
  const fromFiles: string[] = [];
  for (const path of Object.keys(files)) {
    const nested = path.match(/^\.CodePapr\/skills\/(.+)\/SKILL\.md$/i);
    if (nested?.[1]) {
      fromFiles.push(nested[1]);
      continue;
    }
    const flat = path.match(/^\.CodePapr\/skills\/([^/]+)\.md$/i);
    if (flat?.[1]) {
      fromFiles.push(flat[1]);
    }
  }
  return [...new Set(fromFiles)];
}

function parseLockEntry(key: string, value: unknown): SkillLockFileEntry | null {
  if (!isRecord(value)) {
    return null;
  }
  const listingId = typeof value.listingId === 'string' && value.listingId.trim() ? value.listingId : key;
  const listingName =
    typeof value.listingName === 'string' && value.listingName.trim() ? value.listingName : listingId;
  const sourceRepo = typeof value.sourceRepo === 'string' ? value.sourceRepo : '';
  const source =
    typeof value.source === 'string' && value.source.trim()
      ? value.source
      : sourceRepo.replace(/^https?:\/\/github\.com\//, '');
  const files = parseStringRecord(value.files);
  if (typeof value.computedHash === 'string' && typeof value.skillPath === 'string' && Object.keys(files).length === 0) {
    files[value.skillPath] = value.computedHash;
  }
  const skillIds = parseSkillIds(value.skillIds, files);
  if (!listingId || skillIds.length === 0) {
    return null;
  }
  return {
    listingId,
    listingName,
    source,
    sourceType: 'github',
    sourceRepo,
    skillIds,
    files,
    installedAt: typeof value.installedAt === 'number' ? value.installedAt : 0,
  };
}

export function parseSkillsLock(raw: string | null | undefined, strict = false): SkillsLockFile {
  try {
    const parsed: unknown = JSON.parse(raw ?? '');
    if (!isRecord(parsed) || !isRecord(parsed.skills) || (parsed.version != null && parsed.version !== 1)) {
      throw new Error(SKILLS_LOCK_PATH);
    }
    const skills: Record<string, SkillLockFileEntry> = Object.create(null);
    for (const [key, value] of Object.entries(parsed.skills)) {
      const entry = parseLockEntry(key, value);
      if (!entry || !isRecord(value) || Object.hasOwn(skills, entry.listingId) ||
          !entry.skillIds.every(isSkillId) ||
          (value.skillIds != null && (!Array.isArray(value.skillIds) ||
            value.skillIds.some(id => typeof id !== 'string' || !isSkillId(id)))) ||
          (value.files != null && (!isRecord(value.files) ||
            Object.keys(value.files).some(path => !Object.hasOwn(entry.files, path)))) ||
          Object.keys(entry.files).some(path => !entry.skillIds.some(id => isSkillFile(id, path)))) {
        if (strict) throw new Error(SKILLS_LOCK_PATH);
        continue;
      }
      skills[entry.listingId] = entry;
    }
    return { version: 1, skills };
  } catch {
    if (strict) throw new Error(`Invalid ${SKILLS_LOCK_PATH}`);
    return emptySkillsLock();
  }
}

export function serializeSkillsLock(lock: SkillsLockFile): string {
  return `${JSON.stringify({ version: 1, skills: lock.skills }, null, 2)}\n`;
}

/**
 * 「已安装」判定与卸载匹配只用磁盘目录 id（安装时写入的路径片段）。
 * frontmatter `name` 用户可随时改、也可能恰好撞上市场卡片名，
 * 参与匹配会误报已安装、卸载时误删用户手建的同名 skill。
 */
export function collectDefinitionIds(skills: readonly SkillCatalogRef[], lock?: SkillsLockFile): Set<string> {
  const ids = new Set<string>();
  const sources = new Map<string, string>();
  for (const entry of Object.values(lock?.skills ?? {})) {
    const paths = Object.keys(entry.files);
    for (const id of entry.skillIds) {
      const source = paths.find(path => isSkillSource(id, path));
      if (source) sources.set(id, source);
    }
  }
  for (const skill of skills) {
    const id = skill.id?.trim();
    if (id && isSkillId(id) &&
        (!skill.sourcePath || (isSkillSource(id, skill.sourcePath) &&
          (!sources.has(id) || skill.sourcePath === sources.get(id)))) &&
        (!skill.rootPath || skill.rootPath === `.CodePapr/skills/${id}`)) ids.add(id);
  }
  return ids;
}

export function findLockEntry(
  lock: SkillsLockFile,
  listing: SkillListingRef
): SkillLockFileEntry | undefined {
  if (Object.hasOwn(lock.skills, listing.id)) return lock.skills[listing.id];
  if (Object.hasOwn(lock.skills, listing.name)) return lock.skills[listing.name];
  return undefined;
}

/**
 * 卡片已安装：锁里登记的子 Skill 至少还有一条在磁盘定义中；
 * 无锁时回退到 listing.id / listing.name 与本地 Skill 对得上（旧的单包安装）。
 */
export function isSkillListingInstalled(
  listing: SkillListingRef,
  lock: SkillsLockFile,
  definitionIds: Set<string>
): boolean {
  const entry = findLockEntry(lock, listing);
  if (entry) {
    return entry.skillIds.some((id) => definitionIds.has(id));
  }
  return collectUninstallSkillIds(listing, lock, definitionIds).length > 0;
}

export function collectOverwriteCandidates(
  listing: SkillListingRef,
  lock: SkillsLockFile,
  plannedSkillIds: readonly string[] = []
): string[] {
  const paths = new Set<string>();
  paths.add(skillMarkdownPath(listing.name));
  if (listing.id !== listing.name) {
    paths.add(skillMarkdownPath(listing.id));
  }
  const entry = findLockEntry(lock, listing);
  if (entry) {
    for (const filePath of Object.keys(entry.files)) {
      paths.add(filePath);
    }
    for (const skillId of entry.skillIds) {
      paths.add(skillMarkdownPath(skillId));
    }
  }
  for (const skillId of plannedSkillIds) {
    paths.add(skillMarkdownPath(skillId));
  }
  return [...paths];
}

export function githubSourceFromRepo(sourceRepo: string): string {
  const match = sourceRepo.match(/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)/);
  if (match?.[1]) {
    return match[1];
  }
  return sourceRepo.replace(/^https?:\/\//, '');
}

export function buildLockEntry(params: {
  listingId: string;
  listingName: string;
  sourceRepo: string;
  skillFiles: Array<{ skillId: string; relativePath: string; content: string }>;
  extraFiles?: Array<{ relativePath: string; content: string }>;
  installedAt?: number;
}): SkillLockFileEntry {
  const files: Record<string, string> = {};
  const skillIds: string[] = [];
  for (const file of params.skillFiles) {
    files[file.relativePath] = hashSkillContent(file.content);
    if (!skillIds.includes(file.skillId)) {
      skillIds.push(file.skillId);
    }
  }
  for (const file of params.extraFiles ?? []) {
    files[file.relativePath] = hashSkillContent(file.content);
  }
  return {
    listingId: params.listingId,
    listingName: params.listingName,
    source: githubSourceFromRepo(params.sourceRepo),
    sourceType: 'github',
    sourceRepo: params.sourceRepo,
    skillIds,
    files,
    installedAt: params.installedAt ?? Date.now(),
  };
}

export function upsertLockEntry(lock: SkillsLockFile, entry: SkillLockFileEntry): SkillsLockFile {
  const skills = { ...lock.skills, [entry.listingId]: entry };
  return { version: 1, skills };
}

/** 子技能允许嵌套，文件归所属路径最长的技能管理。 */
export function trackedSkillPaths(entry: SkillLockFileEntry, skillId: string): string[] {
  const children = entry.skillIds.filter(id => id.startsWith(`${skillId}/`));
  return Object.keys(entry.files).filter(path =>
    isSkillFile(skillId, path) && !children.some(id => isSkillFile(id, path)));
}

export function pruneSkillFromLock(lock: SkillsLockFile, skillId: string): SkillsLockFile {
  const id = skillId.trim();
  if (!id) return lock;
  const skills = { ...lock.skills };
  let changed = false;
  for (const [key, entry] of Object.entries(lock.skills)) {
    if (!entry.skillIds.includes(id)) continue;
    changed = true;
    const skillIds = entry.skillIds.filter(other => other !== id);
    if (!skillIds.length) {
      delete skills[key];
      continue;
    }
    const files = { ...entry.files };
    for (const path of trackedSkillPaths(entry, id)) delete files[path];
    skills[key] = { ...entry, skillIds, files };
  }
  return changed ? { version: 1, skills } : lock;
}

/** 卸载时要删的 Skill 目录名：优先锁里的子 Skill，否则回退 listing 身份。 */
export function collectUninstallSkillIds(
  listing: SkillListingRef,
  lock: SkillsLockFile,
  definitionIds: Set<string>
): string[] {
  const entry = findLockEntry(lock, listing);
  if (entry) {
    return [...new Set(entry.skillIds)];
  }
  // 避免将另一张卡片的子技能识别为旧版单包。
  const match = [listing.id, listing.name].find(id =>
    definitionIds.has(id) && !Object.values(lock.skills).some(other => other.skillIds.includes(id)));
  return match ? [match] : [];
}

/** 从锁中去掉整张市场卡片（含其全部子 Skill）。 */
export function removeListingFromLock(
  lock: SkillsLockFile,
  listing: SkillListingRef
): SkillsLockFile {
  const entry = findLockEntry(lock, listing);
  if (!entry) return lock;
  const skills = { ...lock.skills };
  delete skills[entry.listingId];
  return { version: 1, skills };
}

/** 保留磁盘上的原文，重新序列化会丢掉旧版字段和不同的缩进。 */
export interface SkillsLockSnapshot {
  lock: SkillsLockFile;
  original: string | null;
}

export async function loadSkillsLockSnapshot(
  invoke: SkillLockInvoke,
  workspacePath: string
): Promise<SkillsLockSnapshot> {
  const original = await readProjectFile(invoke, workspacePath, SKILLS_LOCK_PATH, MAX_LOCK_BYTES);
  const lock = original === null ? emptySkillsLock() : parseSkillsLock(original, true);
  return { lock, original };
}

export async function loadSkillsLock(
  invoke: SkillLockInvoke,
  workspacePath: string
): Promise<SkillsLockFile> {
  return (await loadSkillsLockSnapshot(invoke, workspacePath)).lock;
}

export async function saveSkillsLock(
  invoke: SkillLockInvoke,
  workspacePath: string,
  lock: SkillsLockFile,
  original: string | null,
): Promise<void> {
  const content = serializeSkillsLock(lock);
  if (new TextEncoder().encode(content).byteLength > MAX_LOCK_BYTES) {
    throw new Error(`${SKILLS_LOCK_PATH} exceeds ${MAX_LOCK_BYTES} bytes`);
  }
  await invoke('write_text_file', {
    workspacePath,
    relativePath: SKILLS_LOCK_PATH,
    content,
    expectedOriginal: { content: original },
  });
}

/** 安装前保留将被覆盖的内容，写入失败时用于恢复。 */
export async function readExistingSkillFiles(
  invoke: SkillLockInvoke,
  workspacePath: string,
  candidates: readonly string[]
): Promise<Map<string, string>> {
  const originals = new Map<string, string>();
  for (const relativePath of new Set(candidates)) {
    const content = await readProjectFile(invoke, workspacePath, relativePath, 20_000_000);
    if (content !== null) originals.set(relativePath, content);
  }
  return originals;
}
