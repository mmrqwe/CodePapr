import { convertFileSrc, invoke } from '@tauri-apps/api/core';
import type { IImageContent } from '@codepapr/types';

interface SaveChatImageResult {
  path: string;
}

interface ChatImageEntry {
  path: string;
  mediaType: string;
  data: string;
}

interface LoadChatImagesResult {
  images: ChatImageEntry[];
  nextIndex?: number;
}

const CHAT_IMAGE_PREFIX = '.CodePapr/chat-images/';
const CHAT_IMAGE_PREFIX_BARE = 'chat-images/';

function readStringField(value: unknown, ...keys: string[]): string | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const record = value as Record<string, unknown>;
  for (const key of keys) {
    const candidate = record[key];
    if (typeof candidate === 'string' && candidate.trim()) return candidate;
  }
  return undefined;
}

/** 落盘引用的规范形式，供预览 URL 与回填索引对齐。 */
export function normalizeChatImageRef(path: string): string {
  const trimmed = path.trim().replace(/\\/g, '/').replace(/^\.\//, '');
  const fileName = trimmed.startsWith(CHAT_IMAGE_PREFIX)
    ? trimmed.slice(CHAT_IMAGE_PREFIX.length)
    : trimmed.startsWith(CHAT_IMAGE_PREFIX_BARE)
      ? trimmed.slice(CHAT_IMAGE_PREFIX_BARE.length)
      : trimmed;
  // A tool result can refer to its original source path. Never substitute a
  // same-named attachment from the current project for an unrelated file.
  if (!fileName || /[/:]/.test(fileName) || fileName.includes('..') || fileName === '.') return '';
  return `${CHAT_IMAGE_PREFIX}${fileName}`;
}

export function chatImageDataUri(image: Pick<IImageContent, 'mediaType' | 'data'>): string | null {
  if (!image.data) return null;
  return `data:${image.mediaType};base64,${image.data}`;
}

/** 有落盘路径时走 asset 协议，重启后不必等 IPC 回填 base64 也能显示。 */
export function chatImageAssetSrc(workspacePath: string, relativePath: string): string | null {
  const normalized = normalizeChatImageRef(relativePath);
  const root = workspacePath.trim().replace(/[\\/]+$/, '');
  if (!root || !normalized) return null;
  return convertFileSrc(`${root}/${normalized}`);
}

export function chatImageDisplaySrc(
  workspacePath: string,
  image: Pick<IImageContent, 'mediaType' | 'data' | 'path'>
): string | null {
  return chatImageDataUri(image)
    ?? (image.path ? chatImageAssetSrc(workspacePath, image.path) : null);
}

/** 发送时把图片写入 .CodePapr/chat-images/，返回路径引用（写入失败则无
 *  path，该图片将不被持久化）。单张失败不影响其它图片。 */
export async function persistChatImage(
  workspacePath: string,
  image: IImageContent
): Promise<IImageContent> {
  if (image.path) return image;
  if (!image.data) return image;
  try {
    const result = await invoke<SaveChatImageResult>('save_chat_image', {
      workspacePath: workspacePath.trim(),
      mediaType: image.mediaType,
      dataBase64: image.data,
    });
    const path = readStringField(result, 'path');
    if (!path) return image;
    return { ...image, path };
  } catch (err) {
    console.warn(
      '[CodePapr] 聊天图片落盘失败（重启后不可见）:',
      err instanceof Error ? err.message : err
    );
    return image;
  }
}

function entriesFromLoadResult(response: unknown): Array<{ path: string; mediaType: string; data: string }> {
  if (!response || typeof response !== 'object') return [];
  const raw = (response as LoadChatImagesResult).images
    ?? (response as { Images?: ChatImageEntry[] }).Images;
  if (!Array.isArray(raw)) return [];
  const entries: Array<{ path: string; mediaType: string; data: string }> = [];
  for (const item of raw) {
    const path = readStringField(item, 'path');
    const data = readStringField(item, 'data');
    if (!path || !data) continue;
    entries.push({
      path,
      mediaType: readStringField(item, 'mediaType', 'media_type') ?? 'image/png',
      data,
    });
  }
  return entries;
}

/** 加载消息后按路径回填图片 base64（图片文件缺失/损坏时跳过，消息其余内容
 *  不受影响）。返回按 path 索引的映射，由调用方合并回消息。 */
export async function loadChatImageData(
  workspacePath: string,
  paths: string[],
  isCurrent: () => boolean = () => true,
): Promise<Map<string, { mediaType: string; data: string }>> {
  // Rust only reads prefixed paths with forward slashes. Old conversations
  // can contain just a filename or backslashes, even after moving projects.
  const unique = [...new Set(paths.map(normalizeChatImageRef).filter(Boolean))];
  const result = new Map<string, { mediaType: string; data: string }>();
  if (unique.length === 0) return result;
  // Keep one IPC call for many small pictures. New hosts also cap each
  // response to 16 MB before base64. Older hosts return the entire batch.
  const BATCH = 96;
  for (let i = 0; i < unique.length;) {
    if (!isCurrent()) return new Map();
    const end = Math.min(i + BATCH, unique.length);
    try {
      const response = await invoke<LoadChatImagesResult>('load_chat_images', {
        workspacePath: workspacePath.trim(),
        paths: unique.slice(i, end),
        maxBytes: 16_000_000,
      });
      if (!isCurrent()) return new Map();
      for (const entry of entriesFromLoadResult(response)) {
        const normalized = normalizeChatImageRef(entry.path);
        if (!normalized) continue;
        const payload = { mediaType: entry.mediaType, data: entry.data };
        result.set(entry.path, payload);
        result.set(normalized, payload);
      }
      // Advance by consumed paths, not returned images. Missing files are
      // skipped and a malformed continuation must never restart the batch.
      const count = response?.nextIndex ?? (end - i);
      if (!Number.isSafeInteger(count) || count <= 0 || count > end - i) break;
      i += count;
    } catch (err) {
      if (!isCurrent()) return new Map();
      console.warn(
        '[CodePapr] 回填聊天图片失败:',
        err instanceof Error ? err.message : err
      );
      i = end;
    }
  }
  return result;
}

/** 收集消息列表中缺少 data、需要从磁盘回填的图片路径。 */
export function collectUnresolvedImagePaths(messages: readonly { images?: IImageContent[] }[]): string[] {
  const paths = new Set<string>();
  for (const message of messages) {
    for (const image of message.images ?? []) {
      if (image.path && !image.data) paths.add(image.path);
    }
  }
  return [...paths];
}

function lookupImageData(
  path: string,
  dataByPath: Map<string, { mediaType: string; data: string }>
): { mediaType: string; data: string } | undefined {
  return dataByPath.get(path) ?? dataByPath.get(normalizeChatImageRef(path));
}

/** 用回填的数据补齐消息图片的 data 字段（无数据则保持原样）。 */
export function applyImageDataToMessages<T extends { images?: IImageContent[] }>(
  messages: T[],
  dataByPath: Map<string, { mediaType: string; data: string }>
): T[] {
  if (dataByPath.size === 0) return messages;
  return messages.map((message) => {
    if (!message.images?.some((image) => image.path && !image.data)) return message;
    return {
      ...message,
      images: message.images.map((image) => {
        if (!image.path || image.data) return image;
        const entry = lookupImageData(image.path, dataByPath);
        if (!entry) return image;
        return { ...image, mediaType: entry.mediaType || image.mediaType, data: entry.data };
      }),
    };
  });
}

/** 一站式：收集缺 data 的图片路径 → 从磁盘读取 → 回填。无待回填项时原样返回。 */
export async function hydrateImageMessages<T extends { images?: IImageContent[] }>(
  workspacePath: string,
  messages: T[],
  isCurrent?: () => boolean,
): Promise<T[]> {
  const paths = collectUnresolvedImagePaths(messages);
  if (paths.length === 0 || !workspacePath) return messages;
  const dataByPath = await loadChatImageData(workspacePath, paths, isCurrent);
  return applyImageDataToMessages(messages, dataByPath);
}
