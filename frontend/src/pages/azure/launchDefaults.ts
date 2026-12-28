import type { Size } from '../../azure';

export function resourceName(prefix: 'vm' | 'rg') {
  return (
    prefix +
    '-' +
    Array.from(crypto.getRandomValues(new Uint8Array(6)), (b) =>
      b.toString(16).padStart(2, '0')
    ).join('')
  );
}

export function randomPassword() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789!@#$%*-';
  let value: string;
  do {
    value = Array.from(
      crypto.getRandomValues(new Uint8Array(20)),
      (b) => chars[b % chars.length]
    ).join('');
  } while (
    !/[a-z]/.test(value) ||
    !/[A-Z]/.test(value) ||
    !/[0-9]/.test(value) ||
    !/[^a-zA-Z0-9]/.test(value)
  );
  return value;
}

export function newLaunchIdentity() {
  return {
    name: resourceName('vm'),
    group: resourceName('rg'),
    create_group: true,
    password: randomPassword(),
    auth: 'password' as const,
  };
}

// Prefer x64 for compatibility. Only consider offers returned for this subscription and region.
const freeSizes = ['Standard_B2ats_v2', 'Standard_B2pts_v2'];
export const freeDisk = { disk: 'Premium_LRS', disk_gb: 64 };

export function supportsFreePreset(size: Size) {
  return size.premium && freeSizes.includes(size.name);
}

export function preferredSize(sizes: Size[]) {
  for (const name of freeSizes) {
    const match = sizes.find((size) => size.name === name && size.premium);
    if (match) return match;
  }
}

export function launchDefaults(size?: Size) {
  const preset = !size || supportsFreePreset(size);
  return {
    image: preset ? 'ubuntu22' : 'ubuntu24',
    spot: false,
    zone: undefined,
    ...(preset ? freeDisk : { disk: 'StandardSSD_LRS', disk_gb: 32 }),
  };
}
