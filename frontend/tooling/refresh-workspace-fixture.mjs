import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';

const commit = process.argv[2];
const gitDir = process.env.RSIBOT_GIT_DIR;
if (!gitDir || !/^[0-9a-f]{40}$/.test(commit)) {
  throw new Error('Set RSIBOT_GIT_DIR and pass the full rsibot commit SHA.');
}

const trees = ['dashboard/condor-workspace/src', 'dashboard/hummingbot-reporting-next/app'];
const blobs = {};
for (const tree of trees) {
  const listing = execFileSync('git', [
    `--git-dir=${gitDir}`, 'ls-tree', '-rz', `${commit}^{commit}`, '--', tree,
  ], { encoding: 'utf8' });
  if (!listing) throw new Error(`Missing fixture tree: ${tree}`);
  for (const entry of listing.split('\0').slice(0, -1)) {
    const match = /^100(?:644|755) blob ([a-f0-9]{40})\t(.+)$/.exec(entry);
    if (!match) throw new Error(`Expected a regular fixture file: ${entry}`);
    blobs[match[2]] = match[1];
  }
}

const output = new URL('../test/fixtures/workspace-manifest.json', import.meta.url);
writeFileSync(output, `${JSON.stringify({ commit, blobs }, null, 2)}\n`);
