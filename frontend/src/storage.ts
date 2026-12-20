export function readSession<T>(key: string, fallback: T): T {
  try {
    const raw = sessionStorage.getItem(key);
    if (!raw) return fallback;
    return { ...fallback, ...JSON.parse(raw) };
  } catch {
    return fallback;
  }
}

export function writeSession<T extends Record<string, any>>(key: string, patch: Partial<T>) {
  try {
    const prevRaw = sessionStorage.getItem(key);
    const prev = prevRaw ? JSON.parse(prevRaw) : {};
    sessionStorage.setItem(key, JSON.stringify({ ...prev, ...patch }));
  } catch {
    // ignore quota errors
  }
}
