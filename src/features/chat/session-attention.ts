/** Actual rendered conversations, shared without importing the chat store. */
let visibleKeys = new Set<string>();
let nativeFocused: boolean | null = null;
const listeners = new Set<() => void>();

export function setVisibleChatSessions(keys: Iterable<string>): void {
  visibleKeys = new Set(keys);
  for (const listener of listeners) listener();
}

export function setChatWindowFocused(focused: boolean | null): void {
  nativeFocused = focused;
  for (const listener of listeners) listener();
}

export function isSessionBeingViewed(key: string): boolean {
  return visibleKeys.has(key) && nativeFocused !== false &&
    typeof document !== "undefined" && !document.hidden && document.hasFocus();
}

export function subscribeSessionAttention(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
