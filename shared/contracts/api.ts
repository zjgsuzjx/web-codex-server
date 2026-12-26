import type { SessionUser, Settings } from './domain.ts';
import type { ProtocolRecord } from './protocol.ts';

export interface ApiOptions extends Omit<RequestInit, 'body'> {
  body?: unknown;
}

export interface ApiResponseMap {
  '/session': { user: SessionUser | null; inviteRequired: boolean };
  '/settings': Settings;
  '/codex/version': import('../settings/codex-updates.ts').CodexUpdateStatus;
  '/codex/version/check': import('../settings/codex-updates.ts').CodexUpdateStatus;
  '/codex/version/install': import('../settings/codex-updates.ts').CodexUpdateStatus;
  '/memo': import('../workspace/memo.ts').MemoDocument;
  '/shortcuts': import('../workspace/shortcuts.ts').ShortcutDocument;
  '/notifications': import('../workspace/notifications.ts').NotificationPage;
  '/notifications/snapshot': import('../workspace/notifications.ts').NotificationSnapshot;
}

/** Legacy/provider endpoints can be narrowed at each call using api<T>(). */
export interface ApiClient {
  <K extends keyof ApiResponseMap>(url: K, options?: ApiOptions): Promise<ApiResponseMap[K]>;
  <T = ProtocolRecord>(url: string, options?: ApiOptions): Promise<T>;
}
