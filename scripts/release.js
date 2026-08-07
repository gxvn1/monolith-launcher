'use strict';

// Builds and publishes a launcher release.
//
// The token is read from a gitignored .env.local rather than taken on the
// command line, so it never lands in shell history, a screenshot, or a chat
// window. A GitHub token with `repo` scope can rewrite or delete every
// repository on the account - it deserves the same handling as a password.

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const root = path.join(__dirname, '..');
const envFile = path.join(root, '.env.local');

function readToken() {
  if (process.env.GH_TOKEN) return process.env.GH_TOKEN;
  if (!fs.existsSync(envFile)) return null;

  for (const line of fs.readFileSync(envFile, 'utf8').split(/\r?\n/)) {
    const m = /^\s*GH_TOKEN\s*=\s*(.+?)\s*$/.exec(line);
    if (m) return m[1].replace(/^["']|["']$/g, '');
  }
  return null;
}

const token = readToken();
if (!token) {
  console.error(
    '\nNo GH_TOKEN found.\n\n' +
    'Create MonolithLauncher/.env.local containing:\n\n' +
    '    GH_TOKEN=your_token_here\n\n' +
    'It is gitignored. Generate the token at github.com -> Settings ->\n' +
    'Developer settings -> Personal access tokens, with `repo` scope.\n'
  );
  process.exit(1);
}

const version = require(path.join(root, 'package.json')).version;
console.log(`Publishing launcher v${version}...`);

// Run the CLI's JavaScript through this same node binary rather than going
// via `npx.cmd`. Node refuses to spawnSync a .cmd without a shell (EINVAL,
// tightened in the CVE-2024-27980 fix), and dropping to a shell just to work
// around that would drag quoting into it. The entry point is resolved from the
// installed package, so it cannot drift.
const cli = require.resolve('electron-builder/out/cli/cli.js');

const res = spawnSync(
  process.execPath,
  [cli, '--win', '--publish', 'always'],
  { cwd: root, stdio: 'inherit', env: { ...process.env, GH_TOKEN: token } }
);
// spawnSync reports a failure to *start* the process in `error`, leaving
// `status` null. Checking only the status swallowed those entirely, which is
// how a failed release managed to look like nothing happening at all.
if (res.error) {
  console.error('\nCould not run electron-builder: ' + res.error.message);
  console.error('Try:  npm install\n');
  process.exit(1);
}
if (res.status !== 0) {
  console.error('\nelectron-builder exited with code ' + res.status + '.');
  console.error('A 403 means the token lacks Contents: Read and write on');
  console.error('gxvn1/monolith-launcher. A 404 usually means the same thing.\n');
  process.exit(res.status === null ? 1 : res.status);
}

console.log(
  `\nUploaded as a DRAFT release.\n` +
  `Open https://github.com/gxvn1/monolith-launcher/releases, check that\n` +
  `latest.yml is attached, then press "Publish release".\n` +
  `Until you do, no launcher will see v${version}.\n`
);
