type Instance = {
  name: string;
  state?: { name?: string };
  publicIpAddress?: string;
  ipv6Addresses?: string[];
};

export function lightsailProgress<T extends Instance>(names: string[], rows: T[], elapsed: number) {
  const trackedInstances = rows.filter(row => names.includes(row.name));
  const ready = names.length > 0 && names.every(name => trackedInstances.some(row =>
    row.name === name && row.state?.name === 'running' &&
    !!(row.publicIpAddress || row.ipv6Addresses?.some(Boolean))));
  const stopped = trackedInstances.some(row => ['stopped', 'stopping', 'terminated'].includes(row.state?.name ?? ''));
  const paused = !ready && (stopped || elapsed >= 180_000);
  return { trackedInstances, ready, paused };
}
