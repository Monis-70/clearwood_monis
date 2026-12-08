import path from 'node:path';

import dotenv from 'dotenv';

import {
  describeSecretProblems,
  findEnvironmentProblems,
  findPlaceholderSecrets,
  readExamplePlaceholders,
} from '../src/config/productionSecrets';

/**
 * `npm run check:production` — the refusal the app performs at boot, run on demand, plus what
 * only a production configuration must say (A-022: `NODE_ENV=production`; A-021: public https
 * origins for both realms, never localhost, 127.0.0.1, plain http or `*`).
 *
 * Deliberately NOT part of `npm run check`: it fails by design while the placeholders are still in
 * place, and a check people learn to ignore is worse than no check at all.
 */

const backendRoot = path.resolve(__dirname, '..');

dotenv.config({ path: path.join(backendRoot, '.env') });

const problems = [
  ...findEnvironmentProblems(process.env),
  ...findPlaceholderSecrets(
    process.env,
    readExamplePlaceholders(path.join(backendRoot, '.env.example')),
  ),
];

if (problems.length === 0) {
  console.log(
    'OK - every production secret has a real value, no development switch is on and every origin is public https',
  );
  process.exit(0);
}

console.error(describeSecretProblems(problems));
process.exit(1);
