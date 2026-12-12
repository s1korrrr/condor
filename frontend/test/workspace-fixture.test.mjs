import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { frontendModules, workspaceSource } from './helpers/frontend-module.mjs';

const capital = 'dashboard/condor-workspace/src/features/overview/CapitalPage.tsx';
const reporting = 'dashboard/hummingbot-reporting-next/app/utils/monitoring-workspace.ts';
const stats = workspaceSource('features/overview/capital-stats.ts');
const loadStats = () => frontendModules().load(stats);

test('the pinned workspace loads real Capital exports', () => {
  assert.equal(typeof loadStats().statStrip, 'function');
});

for (const spelling of ['/./', '/../', 'repo symlink']) {
  test(`rejects modified capital-stats.ts through ${spelling}`, context => {
    const root = workspaceSource('../../..');
    const relative = path.relative(root, stats);
    let alias = spelling === '/./' ? `${root}/./${relative}` : `${root}/../${path.basename(root)}/${relative}`;
    if (spelling === 'repo symlink') {
      alias = path.join(import.meta.dirname, `stats-${randomUUID()}.ts`);
      fs.symlinkSync(stats, alias);
      context.after(() => fs.unlinkSync(alias));
    }
    const target = fs.realpathSync(stats);
    assert.equal(fs.realpathSync(alias), target);
    const read = fs.readFileSync;
    context.mock.method(fs, 'readFileSync', (filename, ...options) => {
      const source = read(filename, ...options);
      if (typeof filename !== 'string' || fs.realpathSync(filename) !== target) return source;
      return Buffer.isBuffer(source) ? Buffer.concat([source, Buffer.from('\n')]) : `${source}\n`;
    });
    assert.throws(() => frontendModules().load(alias), error => error.message.includes('blob mismatch') && error.message.includes(relative));
  });
}

for (const relative of [capital, reporting]) {
  test(`rejects a different revision of ${relative} before executing even an unrelated module`, context => {
    const read = fs.readFileSync;
    context.mock.method(fs, 'readFileSync', (filename, ...options) => {
      const source = read(filename, ...options);
      if (!String(filename).endsWith(relative)) return source;
      return Buffer.isBuffer(source) ? Buffer.concat([source, Buffer.from('\n')]) : `${source}\n`;
    });
    assert.throws(loadStats, error => error.message.includes('blob mismatch') && error.message.includes(relative));
  });
}

test('an otherwise identical source resolved outside the fixture is refused', context => {
  const resolve = fs.realpathSync;
  context.mock.method(fs, 'realpathSync', (filename, ...options) => {
    if (String(filename).endsWith(capital)) return path.resolve('outside', capital);
    return resolve(filename, ...options);
  });
  assert.throws(loadStats, error => error.message.includes('outside fixture') && error.message.includes(capital));
});

test('a missing fixture file is named before module execution', context => {
  const exists = fs.existsSync;
  context.mock.method(fs, 'existsSync', filename => !String(filename).endsWith(reporting) && exists(filename));
  assert.throws(loadStats, error => error.message.includes('Missing workspace fixture file') && error.message.includes(reporting));
});

test('a file absent from the pinned tree cannot shadow module resolution', context => {
  const list = fs.readdirSync;
  context.mock.method(fs, 'readdirSync', (directory, ...options) => {
    const entries = list(directory, ...options);
    return directory.endsWith(path.dirname(capital)) ? [...entries, 'capital-stats'] : entries;
  });
  assert.throws(loadStats, /Unexpected workspace fixture file: dashboard\/condor-workspace\/src\/features\/overview\/capital-stats$/);
});
