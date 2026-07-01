import { fileURLToPath } from 'node:url';
import { join } from 'node:path';

export type SizeTier = 'small' | 'medium' | 'large';

export const SIZE_TIERS: readonly SizeTier[] = ['small', 'medium', 'large'] as const;

export const FS_FIXTURE_BYTES: Record<SizeTier, number> = {
  small: 16 * 1024,
  medium: 1024 * 1024,
  large: 16 * 1024 * 1024,
};

export const AES_PAYLOAD_BYTES: Record<SizeTier, number> = {
  small: 64 * 1024,
  medium: 512 * 1024,
  large: 4 * 1024 * 1024,
};

// src/sizes.ts -> project root -> fixtures/
export const FIXTURES_DIR = fileURLToPath(new URL('../fixtures', import.meta.url));

export function isSizeTier(value: unknown): value is SizeTier {
  return typeof value === 'string' && (SIZE_TIERS as readonly string[]).includes(value);
}

export function fixturePath(tier: SizeTier): string {
  return join(FIXTURES_DIR, `${tier}.bin`);
}
