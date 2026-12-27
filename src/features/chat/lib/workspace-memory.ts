import type { Turn } from '../../../../shared/contracts/protocol.ts';

export class Drafts {
  private values = new Map<string, string>();
  private listeners = new Set<() => void>();
  subscribe = (notify: () => void) => {
    this.listeners.add(notify);
    return () => {
      this.listeners.delete(notify);
    };
  };
  get(key: string) {
    return this.values.get(key) ?? '';
  }
  set(key: string, text: string) {
    if (this.get(key) === text) return;
    if (text) this.values.set(key, text);
    else this.values.delete(key);
    for (const notify of this.listeners) notify();
  }
}

export interface ConversationSnapshot {
  turns: Turn[];
  visibleFrom: string | null;
  top: number | null;
  more: boolean;
}

// Bound retained payload without serializing potentially large tool output on navigation.
function fits(value: unknown, budget: { remaining: number }, depth = 0): boolean {
  budget.remaining -= typeof value === 'string' ? 32 + value.length * 2 : 64;
  if (depth > 40 || budget.remaining < 0) return false;
  if (value && typeof value === 'object') {
    for (const key in value) {
      if (!fits(value[key as keyof typeof value], budget, depth + 1)) return false;
    }
  }
  return true;
}

export class ConversationCache extends Map<string, ConversationSnapshot> {
  remember(id: string, snapshot: ConversationSnapshot) {
    this.delete(id);
    if (!snapshot.turns.length || !fits(snapshot.turns, { remaining: 2 * 1024 * 1024 })) return;
    this.set(id, snapshot);
    if (this.size > 6) this.delete(this.keys().next().value!);
  }
}

// Only reuse older pages when the server confirms continuity with the latest page.
export function olderPrefix(snapshot: ConversationSnapshot | null, recent: Turn[]) {
  if (!snapshot || !recent.length) return [];
  const index = snapshot.turns.findIndex((turn) => turn.id === recent[0].id);
  return index > 0 ? snapshot.turns.slice(0, index) : [];
}
