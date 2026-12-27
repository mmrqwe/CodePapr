/** 兼容现行工具参数和历史会话的文件路径别名。 */
export function toolFilePath(args: Record<string, unknown> = {}): string | undefined {
  const value = args.relativePath ?? args.path ?? args.filePath ?? args.file_path
    ?? args.imagePath ?? args.image_path ?? args.file ?? args.src;
  return typeof value === 'string' && value.trim() ? value : undefined;
}

/** 写回和变更展示都以整个文件为单位，行号仅用于读取。 */
export function withoutFileLocation(path: string): string {
  return path.trim()
    .replace(/(?:#L\d+(?:C\d+)?(?:-L?\d+(?:C\d+)?)?|:\d+(?::\d+)?)$/i, '')
    .replace(/^(?:\.[/\\](?![/\\\s]))+/, '').trim();
}
