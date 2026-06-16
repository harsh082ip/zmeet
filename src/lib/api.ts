// Single source for the backend origin.
// - Dev (unified): PUBLIC_API_BASE is unset → "" → relative URLs hit the same
//   origin (Vite proxies /api + /ws to the Go backend).
// - Prod (split): PUBLIC_API_BASE=https://api.zmeet.online → calls go to the
//   Oracle backend; the frontend itself is on Cloudflare Pages.
export const API_BASE = (import.meta.env.PUBLIC_API_BASE || '').replace(/\/+$/, '');

/** Absolute URL for an API path (or relative in dev). */
export const api = (path: string) => API_BASE + path;

/** WebSocket URL for a path, derived from API_BASE (or the current origin in dev). */
export function wsURL(path: string): string {
  if (API_BASE) return API_BASE.replace(/^http/, 'ws') + path;
  const proto = location.protocol === 'https:' ? 'wss' : 'ws';
  return `${proto}://${location.host}${path}`;
}
