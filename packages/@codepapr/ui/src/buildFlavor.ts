/** Vite replaces the mode at build time. The Node sidecar has no import.meta.env. */
export const IS_LITE = import.meta.env?.MODE === 'lite';
