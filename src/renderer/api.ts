// Доступ к API main-процесса (window.nad открывается preload-скриптом).
import type { NadApi } from '../shared/ipc';

declare global {
  interface Window {
    nad: NadApi & { platform?: string; pathForFile?: (file: File) => string };
  }
}

export const api: NadApi = window.nad;

/** Путь на диске к файлу или папке, перетащенным в окно; null — если путь неизвестен. */
export function filePath(f: File): string | null {
  try {
    return window.nad.pathForFile?.(f) || null;
  } catch {
    return null;
  }
}
export const isMac = (window.nad as { platform?: string })?.platform === 'darwin' || /Mac/.test(navigator.platform);
export const MOD = isMac ? '⌘' : 'Ctrl';
