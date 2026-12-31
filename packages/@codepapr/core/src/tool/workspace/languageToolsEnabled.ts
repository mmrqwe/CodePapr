// Vite folds this flag in desktop builds. The Node CLI and sidecar have no import.meta.env.
export const LANGUAGE_TOOLS_ENABLED =
  (import.meta as ImportMeta & { env?: { MODE?: string } }).env?.MODE !== 'lite';
