import type {
  ImagePreview,
  SessionInputState,
  TextFileAttachment,
  UIMessage,
} from '../../store/agentStore';
import { isExecutionHeavyTask } from '../../utils/modelRouting';

export const MAX_STREAMING_MESSAGE_CHARS = 50_000;
export const MAX_STREAMING_REASONING_CHARS = 12_000;

export const SUPPORTED_IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'] as const;
export const MAX_TEXT_FILE_BYTES = 1_000_000;
export const MAX_PENDING_FILES = 20;
export const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
export const MAX_PENDING_IMAGES = 8;

/** 历史消息 ID 是任意字符串，不把它拼接进 CSS 选择器。 */
export function findChatMessage(container: HTMLElement | null, id: string): HTMLElement | null {
  if (!container) return null;
  for (const element of container.querySelectorAll<HTMLElement>('[data-message-id]')) {
    if (element.dataset.messageId === id) return element;
  }
  return null;
}

const IMAGE_EXT_TO_MIME: Record<string, (typeof SUPPORTED_IMAGE_TYPES)[number]> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
};

const UNSUPPORTED_IMAGE_EXTENSIONS = new Set([
  '.heic', '.heif', '.bmp', '.tif', '.tiff', '.ico', '.avif', '.jfif',
]);

const BINARY_EXTENSIONS = new Set([
  '.pdf', '.zip', '.gz', '.tar', '.tgz', '.7z', '.rar', '.bz2', '.xz',
  '.docx', '.xlsx', '.pptx', '.doc', '.xls', '.ppt', '.odt', '.ods', '.odp',
  '.exe', '.dll', '.so', '.dylib', '.bin', '.wasm', '.class', '.jar', '.pyc',
  '.woff', '.woff2', '.ttf', '.otf', '.eot',
  '.mp3', '.mp4', '.mov', '.wav', '.avi', '.mkv', '.webm', '.ogg', '.flac',
  '.dmg', '.pkg', '.iso', '.sqlite', '.db', '.psd', '.ai', '.sketch', '.icns',
]);

export type IncomingFileKind = 'image' | 'unsupported-image' | 'text' | 'binary';

const TEXT_EXTENSIONS = new Set([
  '.txt,.md,.json,.jsonc,.ts,.tsx,.js,.jsx,.mjs,.cjs,.py,.rs,.go,.java,.c,.cpp,.h,.hpp,.cs,.csproj',
  '.html,.css,.yaml,.yml,.toml,.xml,.csv,.log,.env,.sh,.bash,.zsh,.ps1,.rb,.swift,.kt,.dart,.vue',
  '.svelte,.graphql,.sql,.prisma,.proto,.cmake,.editorconfig,.gitignore,.dockerignore,.php,.scss,.less',
].flatMap((group) => group.split(',')));
export const ATTACHMENT_ACCEPT = [...TEXT_EXTENSIONS, 'text/plain', 'image/*'].join(',');

export function getFileExtension(name: string): string {
  const base = name.split(/[/\\]/).pop() ?? name;
  const dot = base.lastIndexOf('.');
  if (dot <= 0) return '';
  return base.slice(dot).toLowerCase();
}

export function inferImageMediaType(file: { name: string; type: string }): string | null {
  if ((SUPPORTED_IMAGE_TYPES as readonly string[]).includes(file.type)) {
    return file.type;
  }
  return IMAGE_EXT_TO_MIME[getFileExtension(file.name)] ?? null;
}

export function classifyIncomingFile(file: { name: string; type: string }): IncomingFileKind {
  const type = (file.type || '').toLowerCase();
  const ext = getFileExtension(file.name);
  if (type === 'image/svg+xml' || ext === '.svg') {
    return 'text';
  }
  if (inferImageMediaType(file)) {
    return 'image';
  }
  if (type.startsWith('image/') || UNSUPPORTED_IMAGE_EXTENSIONS.has(ext)) {
    return 'unsupported-image';
  }
  // Windows may label TypeScript as MPEG transport and source files as
  // opaque data. Candidates still pass strict decoding and binary detection.
  if ((ext === '.ts' && type === 'video/mp2t') ||
      (type === 'application/octet-stream' &&
        (TEXT_EXTENSIONS.has(ext || file.name.toLowerCase()) || /^(?:Dockerfile|Makefile)$/i.test(file.name)))) {
    return 'text';
  }
  if (
    type.startsWith('audio/')
    || type.startsWith('video/')
    || type.startsWith('font/')
    || type === 'application/pdf'
    || type === 'application/zip'
    || type === 'application/gzip'
    || type === 'application/octet-stream'
    || type === 'application/x-msdownload'
    || BINARY_EXTENSIONS.has(ext)
  ) {
    return 'binary';
  }
  return 'text';
}

export function partitionIncomingFiles(files: File[]): {
  images: File[];
  textFiles: File[];
  unsupportedImages: string[];
  binaries: string[];
} {
  const images: File[] = [];
  const textFiles: File[] = [];
  const unsupportedImages: string[] = [];
  const binaries: string[] = [];
  for (const file of files) {
    const kind = classifyIncomingFile(file);
    if (kind === 'image') images.push(file);
    else if (kind === 'unsupported-image') unsupportedImages.push(file.name);
    else if (kind === 'binary') binaries.push(file.name);
    else textFiles.push(file);
  }
  return { images, textFiles, unsupportedImages, binaries };
}

export function collectDataTransferFiles(data: DataTransfer | null | undefined): File[] {
  if (!data) return [];
  const files = Array.from(data.files ?? []);
  // DataTransfer exposes the same files via two APIs. Match across the lists
  // one by one, retaining distinct files with identical metadata in either.
  const counts = new Map<string, number>();
  const key = (file: File) => [file.name, file.size, file.type, file.lastModified].join('\0');
  for (const file of files) counts.set(key(file), (counts.get(key(file)) ?? 0) + 1);
  for (const item of Array.from(data.items ?? [])) {
    if (item?.kind !== 'file') continue;
    const file = item.getAsFile();
    if (!file) continue;
    const name = key(file);
    const remaining = counts.get(name) ?? 0;
    if (remaining) counts.set(name, remaining - 1);
    else files.push(file);
  }
  return files;
}

export function looksLikeBinaryText(text: string): boolean {
  if (text.includes('\0') || /^%PDF-\d\.\d(?:[\r\n]|$)/.test(text)) return true;
  const sample = text.slice(0, 8192);
  if (sample.length === 0) return false;
  let suspicious = 0;
  for (let i = 0; i < sample.length; i++) {
    const code = sample.charCodeAt(i);
    if (code === 0xfffd) {
      suspicious++;
    } else if (code < 32 && code !== 9 && code !== 10 && code !== 13) {
      suspicious++;
    }
  }
  return suspicious / sample.length > 0.1;
}

export function formatBytesAsMbLabel(bytes: number): string {
  const mb = bytes / (1024 * 1024);
  if (mb >= 1) return String(Math.round(mb));
  return mb.toFixed(1).replace(/\.0$/, '');
}

export const DEFAULT_SESSION_INPUT: SessionInputState = { mode: 'agent', draft: '', images: [], files: [] };
export const NO_PENDING_IMAGES: ImagePreview[] = [];
export const NO_PENDING_FILES: TextFileAttachment[] = [];

export function truncateText(value: string, maxLength: number = 120): string {
  return value.length > maxLength ? `${value.slice(0, maxLength - 1)}…` : value;
}

export { imagePreviewFromDataUri, readFileAsImagePreview } from './imageAttachment';

/**
 * 从光标前文本里找最后一个可作为 @ 提及起点的位置。
 * 要求 `@` 在开头，或前面是空白/非单词字符（且不是另一个 `@`）。
 */
export function findAtTriggerIndex(textBeforeCursor: string): number {
  const index = textBeforeCursor.lastIndexOf('@');
  return index > 0 && /[\w@]/.test(textBeforeCursor[index - 1]) ? -1 : index;
}

export interface ComposerFilterUpdate {
  atFilter: string | null;
  atTriggerIndex: number;
  slashFilter: string | null;
}

/** 根据当前草稿和光标位置决定 slash / @ 下拉是否打开。 */
export function resolveComposerFilters(
  value: string,
  cursorPos: number,
): ComposerFilterUpdate {
  const textBeforeCursor = value.slice(0, cursorPos);
  const lastAtIndex = findAtTriggerIndex(textBeforeCursor);
  if (lastAtIndex >= 0) {
    const filterText = textBeforeCursor.slice(lastAtIndex + 1);
    if (!/\s/.test(filterText) && !/[\w-]/.test(value[cursorPos] ?? '')) {
      return {
        atFilter: filterText,
        atTriggerIndex: lastAtIndex,
        slashFilter: null,
      };
    }
  }
  return {
    atFilter: null,
    atTriggerIndex: -1,
    slashFilter: cursorPos === value.length ? slashCommandNameFilter(value) : null,
  };
}

/**
 * 仅在用户还在输入命令名（`/` 后无空白、无换行）时返回过滤串。
 * 已开始写参数则返回 null，调用方应关闭 slash 下拉，让 Enter 发送。
 */
export function slashCommandNameFilter(value: string): string | null {
  if (!value.startsWith('/')) {
    return null;
  }
  const rest = value.slice(1);
  if (rest.includes('\n') || /\s/.test(rest)) {
    return null;
  }
  return rest;
}

export function buildUserPromptWithFiles(userText: string, files: TextFileAttachment[]): string {
  if (files.length === 0) return userText;
  const parts: string[] = [];
  if (userText) {
    parts.push(userText);
  }
  for (let i = 0; i < files.length; i++) {
    const sep = parts.length > 0 ? '\n\n' : '';
    const safeName = files[i].name.replace(/---/g, '\\-\\-\\-').replace(/\n/g, '\\n').replace(/\r/g, '\\r');
    parts.push(`${sep}--- ${safeName} ---\n${files[i].content}`);
  }
  return parts.join('');
}

export function getStreamingPreviewContent(content: string, maxChars: number): string {
  return content.length > maxChars ? content.slice(-maxChars) : content;
}

export function getProcessGroupCopy(lang: 'zh-CN' | 'zh-TW' | 'en') {
  switch (lang) {
    case 'en':
      return {
        title: 'Execution Process',
        steps: (count: number) => `${count} steps`,
        duration: (value: string) => `Duration ${value}`,
      };
    case 'zh-TW':
      return {
        title: '執行過程',
        steps: (count: number) => `${count} 個步驟`,
        duration: (value: string) => `耗時 ${value}`,
      };
    default:
      return {
        title: '处理过程',
        steps: (count: number) => `${count} 个步骤`,
        duration: (value: string) => `耗时 ${value}`,
      };
  }
}

export function formatProcessDuration(durationMs: number, lang: 'zh-CN' | 'zh-TW' | 'en'): string {
  const totalSeconds = Math.max(1, Math.round(durationMs / 1000));
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;

  if (lang === 'en') {
    return minutes > 0 ? `${minutes}m ${seconds}s` : `${seconds}s`;
  }

  return minutes > 0 ? `${minutes}分${seconds}秒` : `${seconds}秒`;
}

export interface ExecutionProcessGroup {
  summaryMessageId: string;
  userMessageId: string;
  messages: UIMessage[];
  durationMs: number;
}

/**
 * 按回合（user 消息切分）折叠所有已结束的 agent 执行过程，而不只是最后一轮：
 * 否则新消息一发出，上一轮的执行过程就会重新铺满屏幕。
 */
export function buildExecutionProcessGroups(messages: UIMessage[]): ExecutionProcessGroup[] {
  const groups: ExecutionProcessGroup[] = [];
  let roundStart = -1;
  for (let index = 0; index <= messages.length; index += 1) {
    const isRoundBoundary = index === messages.length || messages[index].role === 'user';
    if (!isRoundBoundary) continue;
    if (roundStart >= 0) {
      const group = buildRoundExecutionProcessGroup(messages, roundStart, index);
      if (group) groups.push(group);
    }
    roundStart = index;
  }
  return groups;
}

function buildRoundExecutionProcessGroup(
  messages: UIMessage[],
  userIndex: number,
  roundEnd: number,
): ExecutionProcessGroup | null {
  if (roundEnd - userIndex < 3) {
    return null;
  }

  const userMessage = messages[userIndex];
  const summaryMessage = messages[roundEnd - 1];
  if (!userMessage || !summaryMessage) {
    return null;
  }

  if (summaryMessage.role !== 'assistant' || summaryMessage.isStreaming) {
    return null;
  }

  const isExecutionRun =
    summaryMessage.workMode === 'agent' || isExecutionHeavyTask(userMessage.content);
  if (!isExecutionRun) {
    return null;
  }

  // Adjacent user boundaries delimit the slice, which excludes both ends.
  const processMessages = messages.slice(userIndex + 1, roundEnd - 1);

  return {
    summaryMessageId: summaryMessage.id,
    userMessageId: userMessage.id,
    messages: processMessages,
    durationMs: Math.max(0, summaryMessage.timestamp - userMessage.timestamp),
  };
}

export type Lang = 'zh-CN' | 'zh-TW' | 'en';
