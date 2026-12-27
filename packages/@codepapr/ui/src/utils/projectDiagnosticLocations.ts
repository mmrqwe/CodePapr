import { filePathFromFileUri, relativePathFromFileUri } from '@codepapr/core';
import type { ProjectDiagnosticStageResult } from './projectDiagnostics';

export interface PreviewLocation {
  path: string;
  line: number;
  column: number;
  /** Rust 文件检索按 Unicode 码点计列。LSP 与 Monaco 默认使用 UTF-16。 */
  columnEncoding?: 'codepoint' | 'utf16';
}

export interface ProjectDiagnosticLocation extends PreviewLocation {
  message: string;
  severity: 'error' | 'warning' | 'info';
  stageId: ProjectDiagnosticStageResult['id'];
  stageLabel: string;
}

function toWorkspaceRelativePath(candidate: string, workspacePath: string): string | null {
  const raw = candidate.trim().replace(/^at\s+/, '').replace(/^-->\s*/, '');
  if (/^[a-z][\w+.-]+:/i.test(raw) && !/^file:/i.test(raw)) return null;
  const path = filePathFromFileUri(raw);
  if (!path || /(?:^|\/)\.\.(?:\/|$)|\p{Cc}/u.test(path)) return null;
  if (path.startsWith('/') || /^[A-Za-z]:\//.test(path)) {
    return workspacePath ? relativePathFromFileUri(workspacePath, raw) || null : path;
  }
  return path.includes('/') || /\.[A-Za-z0-9]+$/.test(path) ? path : null;
}

function resolveSeverity(text: string): ProjectDiagnosticLocation['severity'] {
  if (/\berror\b/i.test(text)) return 'error';
  if (/\bwarning\b/i.test(text)) return 'warning';
  return 'info';
}

function cleanMessage(text: string): string {
  return text
    .replace(/^\s*[-:]\s*/, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function parseNumeric(value: string): number {
  return Number.parseInt(value, 10);
}

function buildLocation(
  workspacePath: string,
  stage: ProjectDiagnosticStageResult,
  pathValue: string,
  lineValue: string,
  columnValue: string,
  message: string
): ProjectDiagnosticLocation | null {
  const path = toWorkspaceRelativePath(pathValue, workspacePath);
  if (!path) {
    return null;
  }

  const line = parseNumeric(lineValue);
  const column = parseNumeric(columnValue);
  if (!Number.isFinite(line) || !Number.isFinite(column) || line < 1 || column < 1) {
    return null;
  }

  const cleanedMessage = cleanMessage(message) || stage.label;
  return {
    path,
    line,
    column,
    message: cleanedMessage,
    severity: resolveSeverity(cleanedMessage),
    stageId: stage.id,
    stageLabel: stage.label,
  };
}

export function parseProjectDiagnosticLocations(
  workspacePath: string,
  stage: ProjectDiagnosticStageResult
): ProjectDiagnosticLocation[] {
  const lines = `${stage.stderr || ''}\n${stage.stdout || ''}`
    .split(/\r?\n/)
    .map((line) => line.trimEnd());
  const locations: ProjectDiagnosticLocation[] = [];
  const seen = new Set<string>();
  let stylishPath: string | null = null;
  let cargoSeverity: 'error' | 'warning' | 'info' | null = null;

  const pushLocation = (location: ProjectDiagnosticLocation | null) => {
    if (!location) {
      return;
    }

    const key = [
      location.path,
      location.line,
      location.column,
      location.message,
      location.stageId,
    ].join(':');
    if (seen.has(key)) {
      return;
    }

    seen.add(key);
    locations.push(location);
  };

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) {
      stylishPath = null;
      continue;
    }

    // cargo 头部行（error[E0001]: / warning: / note:）只记录严重级别，
    // 位置在随后的 `--> path:line:col` 行。
    const cargoHead = trimmed.match(/^(error|warning|note)(?:\[[^\]]+\])?:/i);
    if (cargoHead) {
      cargoSeverity =
        cargoHead[1]!.toLowerCase() === 'error'
          ? 'error'
          : cargoHead[1]!.toLowerCase() === 'warning'
            ? 'warning'
            : 'info';
      continue;
    }

    const stylishMatch = line.match(/^\s*(\d+):(\d+)\s+(error|warning|info)\s+(.*?)(?:\s{2,}\S.*)?$/i);
    if (stylishMatch) {
      if (!stylishPath) continue;
      pushLocation(
        buildLocation(
          workspacePath,
          stage,
          stylishPath,
          stylishMatch[1]!,
          stylishMatch[2]!,
          `${stylishMatch[3]} ${stylishMatch[4]}`
        )
      );
      continue;
    }

    stylishPath = null;
    // cargo 位置行：`--> src/main.rs:10:5`；无消息时用头部行记录的严重级别
    // 作为占位消息，保证 severity 正确（normalizeCandidatePath 也会剥离 --> 前缀）。
    const cargoMatch = trimmed.match(/^-->\s*(.+):(\d+):(\d+)(?::?\s*)(.*)$/);
    if (cargoMatch) {
      pushLocation(
        buildLocation(
          workspacePath,
          stage,
          cargoMatch[1]!,
          cargoMatch[2]!,
          cargoMatch[3]!,
          cargoMatch[4] || (cargoSeverity ?? 'cargo diagnostic')
        )
      );
      continue;
    }

    const colonMatch = trimmed.match(/^(?:at\s+)?(.+):(\d+):(\d+)(?::?\s*)(.*)$/);
    if (colonMatch) {
      pushLocation(
        buildLocation(
          workspacePath,
          stage,
          colonMatch[1]!,
          colonMatch[2]!,
          colonMatch[3]!,
          colonMatch[4]!
        )
      );
      continue;
    }

    const parenMatch = trimmed.match(/^(?:at\s+)?(.+?)\((\d+),\s*(\d+)\)(?::?\s*)(.*)$/);
    if (parenMatch) {
      pushLocation(
        buildLocation(
          workspacePath,
          stage,
          parenMatch[1]!,
          parenMatch[2]!,
          parenMatch[3]!,
          parenMatch[4]!
        )
      );
      continue;
    }

    // Maven：[ERROR] /abs/path/Foo.java:[10,20] error message
    const mavenMatch = trimmed.match(/^\[(ERROR|WARNING|INFO)\]\s+(.+?):\[(\d+),(\d+)\](?::?\s*)(.*)$/i);
    if (mavenMatch) {
      pushLocation(
        buildLocation(
          workspacePath,
          stage,
          mavenMatch[2]!,
          mavenMatch[3]!,
          mavenMatch[4]!,
          `${mavenMatch[1]} ${mavenMatch[5]}`.trim()
        )
      );
      continue;
    }

    // ESLint stylish 的标题可包含 Windows 盘符，必须在带行号的诊断之后判定。
    if (!trimmed.includes('(') && (!trimmed.includes(':') || /^(?:[a-z]:[/\\]|file:)/i.test(trimmed))) {
      stylishPath = toWorkspaceRelativePath(trimmed, workspacePath);
    }
  }

  return locations;
}
