// A-180 — writes dist/release.json: the release every cache key of this build ends with, so a
// deploy never reads the answers the previous release cached. Run after `tsc` (it uses the compiled
// src/config/buildIdentity, the same code the server resolves its release with). The value is the
// backend version and the commit the build came from, or a digest of the build without git.
const fs = require('node:fs');
const path = require('node:path');

const backendRoot = path.resolve(__dirname, '..');
const distDir = path.join(backendRoot, 'dist');
const identityModule = path.join(distDir, 'config', 'buildIdentity.js');

if (!fs.existsSync(identityModule)) {
  console.error('[build] dist/config/buildIdentity.js does not exist - run tsc first');
  process.exit(1);
}

const { RELEASE_STAMP_NAME, checkoutRelease, contentRelease } = require(identityModule);
const { version = '0.0.0' } = JSON.parse(
  fs.readFileSync(path.join(backendRoot, 'package.json'), 'utf8'),
);

const stamp = checkoutRelease(version, backendRoot) ?? contentRelease(version, distDir);
fs.writeFileSync(path.join(distDir, RELEASE_STAMP_NAME), `${JSON.stringify(stamp, null, 2)}\n`);

console.log(`[build] release ${stamp.release} -> dist/${RELEASE_STAMP_NAME}`);
