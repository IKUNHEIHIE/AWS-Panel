let sessionActive = true;
let generation = 0;

export function sessionGeneration() {
  return generation;
}

export function beginPanelSession() {
  sessionActive = true;
}

export function endPanelSession() {
  generation++;
  sessionActive = false;
  clearSessionWhere(key => key.startsWith('awspanel_') || key.startsWith('ec2_inventory_') ||
    key === 'aws_inventory_changes_v1' || /^azure_(account$|subscriptions$|billing_tab$|tasks_|op_|job_|inventory_|capabilities_)/.test(key));
}

export function readSession<T>(key: string, fallback: T): T {
  if (!sessionActive) return fallback;
  try {
    const raw = sessionStorage.getItem(key);
    if (!raw) return fallback;
    const value = JSON.parse(raw);
    if (!value || typeof value !== 'object' || Array.isArray(value)) return fallback;
    return { ...fallback, ...value };
  } catch {
    return fallback;
  }
}

// Merge partial preferences and drafts. A malformed old value must not
// prevent subsequent saves from repairing the entry.
export function writeSession<T extends object>(key: string, patch: Partial<T>) {
  if (!sessionActive) return;
  try {
    sessionStorage.setItem(key, JSON.stringify({ ...readSession(key, {}), ...patch }));
  } catch {
    // A failed patch must not delete a saved draft or task reference.
  }
}

// Complete, reproducible snapshots never need to parse their predecessor.
// If storage is full, don't restore an older result as current on reload.
export function replaceSnapshot(key: string, value: object) {
  if (!sessionActive) return;
  try {
    sessionStorage.setItem(key, JSON.stringify(value));
  } catch {
    try { sessionStorage.removeItem(key); } catch { /* Storage is disabled. */ }
  }
}

export function clearSessionWhere(matches: (key: string) => boolean) {
  try {
    for (let i = sessionStorage.length - 1; i >= 0; i--) {
      const key = sessionStorage.key(i);
      if (key && matches(key)) sessionStorage.removeItem(key);
    }
  } catch {
    // In-memory state can still be cleared when session storage is disabled.
  }
}

export function preference(key: string) {
  try { return localStorage.getItem(key); } catch { return null; }
}

export function savePreference(key: string, value: string) {
  try { localStorage.setItem(key, value); } catch { /* Keep the in-memory choice. */ }
}
