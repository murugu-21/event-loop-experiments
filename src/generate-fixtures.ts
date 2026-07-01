import { mkdir, stat, writeFile } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { FS_FIXTURE_BYTES, FIXTURES_DIR, SIZE_TIERS, fixturePath } from './sizes.ts';
import type { SizeTier } from './sizes.ts';

async function fileHasSize(path: string, bytes: number): Promise<boolean> {
  try {
    const info = await stat(path);
    return info.size === bytes;
  } catch {
    return false;
  }
}

export async function ensureFixture(tier: SizeTier): Promise<string> {
  await mkdir(FIXTURES_DIR, { recursive: true });
  const path = fixturePath(tier);
  const bytes = FS_FIXTURE_BYTES[tier];
  if (await fileHasSize(path, bytes)) return path;
  await writeFile(path, randomBytes(bytes));
  return path;
}

export async function ensureAllFixtures(): Promise<string[]> {
  const paths: string[] = [];
  for (const tier of SIZE_TIERS) {
    paths.push(await ensureFixture(tier));
  }
  return paths;
}

const isMain = process.argv[1] === fileURLToPathSafe(import.meta.url);
if (isMain) {
  const created = await ensureAllFixtures();
  console.log(`Fixtures ready:\n${created.join('\n')}`);
}

function fileURLToPathSafe(url: string): string {
  try {
    return new URL(url).pathname;
  } catch {
    return url;
  }
}
