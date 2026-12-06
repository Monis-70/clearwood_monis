/**
 * Rewrites the contract-change table of each client handoff from docs/CONTRACT_CHANGES.md
 * (AUDIT A-157) and formats the result with the repository's Prettier settings. Run it after
 * adding or completing a CONTRACT_CHANGES row:
 *
 *   npm run docs:handoff
 */
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import * as prettier from 'prettier';
import { HANDOFF_FILES, syncHandoff, type HandoffClient } from './handoff';

const root = path.resolve(__dirname, '..', '..');

async function main(): Promise<void> {
  const contractChanges = readFileSync(path.join(root, 'docs/CONTRACT_CHANGES.md'), 'utf8');

  for (const [client, file] of Object.entries(HANDOFF_FILES) as [HandoffClient, string][]) {
    const target = path.join(root, file);
    const before = readFileSync(target, 'utf8');
    const synced = syncHandoff(before, contractChanges, client);
    if (synced === before) {
      console.log(`${file}: unchanged`);
      continue;
    }

    const options = (await prettier.resolveConfig(target)) ?? {};
    writeFileSync(target, await prettier.format(synced, { ...options, filepath: target }), 'utf8');
    console.log(`${file}: updated`);
  }
}

main().catch((error: unknown) => {
  console.error(error);
  process.exit(1);
});
