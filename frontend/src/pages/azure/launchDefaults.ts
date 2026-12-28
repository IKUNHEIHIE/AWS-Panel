import type { Size } from '../../azure';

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
    ...(preset ? freeDisk : { disk: 'StandardSSD_LRS', disk_gb: undefined }),
  };
}
