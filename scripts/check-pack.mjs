import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const pkg = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'));
const MiB = 1024 * 1024;
const limits = {
  targetTarball: 5 * MiB,
  download: 20 * MiB,
  unpacked: 50 * MiB,
  files: 1000,
};
const required = [
  'package.json',
  'README.md',
  'LICENSE',
  'LICENSE-GATE',
  'LICENSE-COMMERCIAL.md',
  'NOTICE',
  'NOTICE-WINGS.md',
  'SCOPE.md',
  'CHANGES.md',
  'index.js',
  'client.js',
  'cordis.patch.yml',
  'gate.json',
  'scope.txt',
  'bin/wings.js',
  'bin/kernel.js',
  'lib/gate.js',
  'lib/command.js',
  'lib/store-v2.js',
  'lib/snapshots.js',
  'lib/routes/snapshots.js',
  'lib/eval-v2.js',
  'lib/routes/eval-v2.js',
  'eval/eval-v2.mjs',
  'lib/worker.js',
  'lib/state/workers.js',
  'lib/routes/workers.js',
  'lib/forecast.js',
  'lib/observability.js',
  'lib/routes/observability.js',
  'lib/insights.js',
  'lib/settings-apply.js',
  'lib/settings-policy.js',
  'lib/routes/control.js',
  'lib/bench.js',
  'lib/state/sqlite.js',
  'lib/state/transfer.js',
  'lib/audit-ledger.js',
  'lib/state/core.js',
  'lib/state/instances.js',
  'prompts/README.md',
  'docs/extending.md',
  'docs/performance.md',
  'docs/upgrading.md',
  'docs/support-matrix.md',
  'docs/eval-report/0.7.0-offline.md',
  'examples/custom-extension.mjs',
  'research-arms/wings-pack.json',
  'research-arms/extension/wings-extension.json',
];
const forbidden = [
  /^eval\/results\//,
  /^test\//,
  /^node_modules\//,
  /\.tgz$/,
];

let raw;
try {
  raw = execFileSync(process.platform === 'win32' ? 'npm.cmd' : 'npm', ['pack', '--dry-run', '--json'], {
    cwd: root,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
} catch (error) {
  console.error(`pack check: npm pack --dry-run failed: ${error?.stderr || error?.message || error}`);
  process.exit(1);
}

let parsed;
try {
  parsed = JSON.parse(raw);
} catch {
  console.error('pack check: npm pack --dry-run did not return JSON');
  process.exit(1);
}
const pack = Array.isArray(parsed) ? parsed[0] : Object.values(parsed)[0];
if (!pack || typeof pack !== 'object') {
  console.error('pack check: npm pack --dry-run returned no package entry');
  process.exit(1);
}

const errors = [];
const paths = new Set((pack.files ?? []).map((file) => file.path));
if (pack.name !== pkg.name) errors.push(`package name ${pack.name} does not match package.json ${pkg.name}`);
if (pack.version !== pkg.version) errors.push(`package version ${pack.version} does not match package.json ${pkg.version}`);
if (!Number.isFinite(pack.size) || pack.size <= 0) errors.push('tarball size is missing');
if (!Number.isFinite(pack.unpackedSize) || pack.unpackedSize <= 0) errors.push('unpacked size is missing');
if (pack.size > limits.download) errors.push(`tarball ${pack.size} bytes exceeds ${limits.download} bytes`);
if (pack.size > limits.targetTarball) errors.push(`tarball ${pack.size} bytes exceeds the ${limits.targetTarball} byte target`);
if (pack.unpackedSize > limits.unpacked) errors.push(`unpacked ${pack.unpackedSize} bytes exceeds ${limits.unpacked} bytes`);
if (paths.size > limits.files) errors.push(`${paths.size} files exceeds ${limits.files}`);
for (const file of required) if (!paths.has(file)) errors.push(`missing required package file ${file}`);
for (const file of paths) if (forbidden.some((pattern) => pattern.test(file))) errors.push(`forbidden package file ${file}`);

if (errors.length) {
  console.error(`pack check failed for ${pack.name}@${pack.version}:`);
  for (const error of errors) console.error(`- ${error}`);
  process.exit(1);
}

const size = (bytes) => bytes >= MiB ? `${(bytes / MiB).toFixed(1)} MiB` : `${(bytes / 1024).toFixed(1)} kB`;
console.log(`pack check: ${pack.name}@${pack.version}`);
console.log(`  tarball  ${size(pack.size)} / target ${size(limits.targetTarball)} (download cap ${size(limits.download)})`);
console.log(`  unpacked ${size(pack.unpackedSize)} / ${size(limits.unpacked)}`);
console.log(`  files    ${paths.size} / ${limits.files}`);
console.log('  required files present; results, tests, dependencies and tarballs excluded');
