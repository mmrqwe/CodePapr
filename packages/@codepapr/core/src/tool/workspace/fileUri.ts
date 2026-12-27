function isWindowsLongPathPrefix(value: string): boolean {
  return value.startsWith('//?/') || value.startsWith('//./');
}

function isUncPath(value: string): boolean {
  return /^\/\/[^/?]/.test(value) && !isWindowsLongPathPrefix(value);
}

function stripWindowsLongPathPrefix(value: string): string {
  if (!value.startsWith('//?/')) {
    return value;
  }
  const rest = value.slice(4);
  if (/^[A-Za-z]:\//.test(rest)) {
    return rest;
  }
  if (rest.startsWith('UNC/')) {
    return `//${rest.slice(4)}`;
  }
  return value;
}

/** Preserve the spelling of names and UNC roots. Never collapse a parent traversal. */
export function normalizeWorkspacePath(value: string): string {
  let normalized = value.replace(/\\/g, '/');
  normalized = stripWindowsLongPathPrefix(normalized);
  const unc = isUncPath(normalized);
  normalized = normalized.replace(/\/+/g, '/');
  if (unc && !normalized.startsWith('//')) {
    normalized = `/${normalized}`;
  }
  return normalized.replace(/(^|\/)(?:\.\/)+/g, '$1');
}

function isWindowsPath(path: string): boolean {
  return isUncPath(path) || /^[A-Za-z]:(?:\/|$)/.test(path);
}

export function workspacePathKey(workspacePath: string, relativePath: string): string {
  const path = normalizeWorkspacePath(relativePath);
  return isWindowsPath(normalizeWorkspacePath(workspacePath)) ? path.toLowerCase() : path;
}

export function normalizeAbsolutePath(value: string): string {
  const normalized = normalizeWorkspacePath(value).replace(/\/+$/, '');
  return normalized.replace(/^\/([A-Za-z]:\/)/, '$1');
}

function encodeFileUriPath(fullPath: string): string {
  const prefix = isUncPath(fullPath)
    ? 'file:'
    : /^[A-Za-z]:\//.test(fullPath)
      ? 'file:///'
      : 'file://';
  return encodeURI(`${prefix}${fullPath}`).replace(/[?#]/g, (ch) => (ch === '?' ? '%3F' : '%23'));
}

export function workspaceFileUri(workspacePath: string, relativePath: string): string {
  const workspace = normalizeAbsolutePath(workspacePath);
  const relative = normalizeWorkspacePath(relativePath);
  if (relative.startsWith('/') || isWindowsPath(relative)) return encodeFileUriPath(relative);
  const fullPath = relative ? `${workspace}/${relative}` : workspace;
  return encodeFileUriPath(fullPath);
}

function pathFromFileUrl(url: URL): string {
  const pathname = decodeURIComponent(url.pathname);
  const host = url.host || url.hostname;
  // URL already parses file://C:/dir as file:///C:/dir. A one-letter host is UNC.
  if (host) {
    return normalizeAbsolutePath(`//${host}${pathname}`);
  }
  return normalizeAbsolutePath(pathname);
}

export function filePathFromFileUri(uri: string): string | null {
  const trimmed = uri.trim();
  if (!trimmed) {
    return null;
  }
  if (!trimmed.toLowerCase().startsWith('file:')) {
    return normalizeAbsolutePath(trimmed);
  }
  // Reject ambiguous paths before URL removes dot segments or strips control characters.
  if (/[?#]|\p{Cc}|%(?:2f|5c|00)|[/\\](?:\.|%2e){2}(?:[/\\]|$)/iu.test(trimmed)) return null;
  try {
    return pathFromFileUrl(new URL(trimmed));
  } catch {
    return null;
  }
}

export function findFileUriForRelativePath(
  workspacePath: string,
  relativePath: string,
  uris: Iterable<string>,
): string | undefined {
  const wanted = relativePathFromFileUri(workspacePath, workspaceFileUri(workspacePath, relativePath));
  if (!wanted) return undefined;
  const windows = isWindowsPath(normalizeWorkspacePath(workspacePath));
  let fallback: string | undefined;
  for (const uri of uris) {
    const mapped = relativePathFromFileUri(workspacePath, uri);
    if (mapped === null) continue;
    if (mapped === wanted) return uri;
    if (windows && mapped.toLowerCase() === wanted.toLowerCase()) fallback ??= uri;
  }
  return fallback;
}

export function relativePathFromFileUri(workspacePath: string, uri: string | undefined): string | null {
  if (!uri) {
    return null;
  }

  try {
    const rawPath = filePathFromFileUri(uri);
    if (rawPath === null) {
      return null;
    }
    const workspace = normalizeAbsolutePath(workspacePath);
    const root = rawPath.slice(0, workspace.length);
    if (isWindowsPath(workspace) ? root.toLowerCase() !== workspace.toLowerCase() : root !== workspace) return null;
    if (rawPath.length === workspace.length) return '';
    if (rawPath[workspace.length] !== '/' || (!workspace && isUncPath(rawPath))) return null;
    const relative = rawPath.slice(workspace.length + 1);
    if (relative.trim() !== relative || /(?:^|\/)\.\.(?:\/|$)|\p{Cc}/u.test(relative)) return null;
    return relative;
  } catch {
    return null;
  }
}
