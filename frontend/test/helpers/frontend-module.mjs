import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const require = createRequire(import.meta.url);
const sourceRoot = fileURLToPath(new URL('../../src/', import.meta.url));
const fixtureRoot = process.env.V5_WORKSPACE_ROOT ?? fileURLToPath(new URL('../fixtures/workspace/', import.meta.url));
const fixtureDashboard = path.resolve(fixtureRoot, 'dashboard') + path.sep;
const fixtureCondor = path.resolve(fixtureRoot, 'condor/frontend/src') + path.sep;

export function workspaceSource(relative) {
  return path.join(fixtureDashboard, 'condor-workspace/src', relative);
}

function verifiedFixture() {
  if (!fs.existsSync(fixtureRoot)) throw new Error('Missing workspace fixture. See test/fixtures/README.md for the offline setup.');
  const { commit, blobs } = JSON.parse(fs.readFileSync(new URL('../fixtures/workspace-manifest.json', import.meta.url), 'utf8'));
  const root = fs.realpathSync(fixtureRoot);
  const sources = new Map();
  const directories = new Set();
  for (const [relative, expected] of Object.entries(blobs)) {
    const filename = path.resolve(fixtureRoot, relative);
    if (!fs.existsSync(filename)) throw new Error(`Missing workspace fixture file: ${relative}`);
    const resolved = fs.realpathSync(filename);
    if (!resolved.startsWith(root + path.sep)) throw new Error(`Workspace path outside fixture: ${relative}`);
    if (!fs.statSync(resolved).isFile()) throw new Error(`Not a workspace fixture file: ${relative}`);
    const bytes = fs.readFileSync(resolved);
    const actual = createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
    if (actual !== expected) {
      throw new Error(`Workspace blob mismatch: ${relative} (commit ${commit}, expected ${expected}, got ${actual})`);
    }
    sources.set(filename, bytes.toString('utf8'));
    const tree = relative.split('/').slice(0, 3).join('/');
    for (let parent = path.dirname(relative); parent === tree || parent.startsWith(`${tree}/`); parent = path.dirname(parent)) {
      directories.add(parent);
    }
  }
  for (const directory of directories) {
    const resolved = fs.realpathSync(path.resolve(fixtureRoot, directory));
    if (!resolved.startsWith(root + path.sep)) throw new Error(`Workspace path outside fixture: ${directory}`);
    for (const name of fs.readdirSync(resolved)) {
      const relative = `${directory}/${name}`;
      if (!directories.has(relative) && !Object.hasOwn(blobs, relative)) throw new Error(`Unexpected workspace fixture file: ${relative}`);
    }
  }
  return sources;
}

// Fresh module graph per scenario. Actual TS/TSX and dependencies run unchanged;
// callers replace only browser I/O or a component's external context boundary.
export function frontendModules(overrides = {}, privateExports = {}, transform = (_filename, source) => source) {
  const modules = new Map();
  let fixture;
  function load(relative) {
    const base = path.isAbsolute(relative) ? relative : path.join(sourceRoot, relative);
    const fromFixture = base.startsWith(fixtureDashboard);
    if (fromFixture) fixture ??= verifiedFixture();
    const filename = [base, `${base}.ts`, `${base}.tsx`, `${base}.js`, `${base}.mjs`].find(candidate =>
      fromFixture ? fixture.has(candidate) : fs.existsSync(candidate));
    if (!filename) throw new Error(`Cannot resolve ${relative}`);
    if (modules.has(filename)) return modules.get(filename).exports;
    const module = { exports: {} };
    modules.set(filename, module);
    const source = fromFixture ? fixture.get(filename) : fs.readFileSync(filename, 'utf8');
    const code = ts.transpileModule(transform(filename, source), {
      // This synchronous harness executes every source module as CommonJS.
      // TypeScript otherwise preserves ESM for .mjs despite ModuleKind.CommonJS.
      fileName: filename.replace(/\.mjs$/, '.js'),
      compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
    }).outputText;
    const expose = (privateExports[path.relative(sourceRoot, filename)] ?? []).map(name => `module.exports.${name} = ${name};`).join('\n');
    new Function('require', 'module', 'exports', `${code}\n${expose}`)(id => {
      if (Object.hasOwn(overrides, id)) return overrides[id];
      if (id.endsWith('.css')) return {};
      if (id === '@workspace-monitoring') return load(workspaceSource('index.ts'));
      if (id.startsWith('@reporting/')) return load(path.resolve(fixtureRoot, 'dashboard/hummingbot-reporting-next/app', id.slice('@reporting/'.length)));
      if (id.startsWith('@/')) return load(id.slice(2));
      if (id.startsWith('.')) {
        const target = path.resolve(path.dirname(filename), id);
        return load(target.startsWith(fixtureCondor) ? target.slice(fixtureCondor.length) : target);
      }
      return require(id);
    }, module, module.exports);
    return module.exports;
  }
  return { load };
}

export function memoryStorage(initial = {}) {
  const values = new Map(Object.entries(initial));
  return {
    getItem: key => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, String(value)),
    removeItem: key => values.delete(key),
    clear: () => values.clear(),
  };
}
