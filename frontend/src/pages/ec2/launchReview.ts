// Only the request reference and timestamp may survive a page reload.
export type LaunchRef = { id: string; startedAt: number };
const memory = new Map<string, LaunchRef | null>();
const listeners = new Set<() => void>();

export function clearLaunchRefs() {
  memory.clear();
}

export function subscribeLaunch(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function launchScope(account: string, region: string) {
  return 'awspanel_ec2_request_' + JSON.stringify([account, region]);
}

export function pendingLaunch(key: string): LaunchRef | null {
  if (memory.has(key)) return memory.get(key) ?? null;
  let current: LaunchRef | null = null;
  try {
    const ref = JSON.parse(sessionStorage.getItem(key) || 'null');
    if (typeof ref?.id === 'string' && Number.isFinite(ref.startedAt)) {
      current = { id: ref.id, startedAt: ref.startedAt };
    }
  } catch { /* storage unavailable */ }
  memory.set(key, current);
  return current;
}

export function updateLaunch(key: string, expected: LaunchRef | null, next: LaunchRef | null) {
  if (pendingLaunch(key) !== expected) return false;
  memory.set(key, next);
  try {
    if (next) sessionStorage.setItem(key, JSON.stringify({ id: next.id, startedAt: next.startedAt }));
    else sessionStorage.removeItem(key);
  } catch { /* keep the tab's in-memory guard */ }
  listeners.forEach(listener => listener());
  return true;
}

export function newLaunchRef(): LaunchRef {
  // getRandomValues also works on self-hosted HTTP installations.
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 15) | 64;
  bytes[8] = (bytes[8] & 63) | 128;
  const hex = Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
  return { id: hex.replace(/^(.{8})(.{4})(.{4})(.{4})/, '$1-$2-$3-$4-'), startedAt: Date.now() };
}

export function definitelyRejected(status: number) {
  return status >= 400 && status < 500 && status !== 408 && status !== 409;
}
