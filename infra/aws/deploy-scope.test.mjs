import assert from 'node:assert/strict';
import { test } from 'node:test';
import { lockedInputs } from './deploy-scope.mjs';
import { imageFingerprint, planImage } from './image-build-plan.mjs';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

const lock = () => ({
  lockfileVersion: '9.0',
  settings: { autoInstallPeers: true },
  importers: {
    '.': {},
    'apps/api': {
      dependencies: {
        core: { version: 'link:../../packages/core' },
        api: { version: '1.0.0(peer@1.0.0)' },
      },
    },
    'apps/web': { dependencies: { ui: { version: '1.0.0' } } },
    'packages/core': { devDependencies: { compiler: { version: '1.0.0' } } },
  },
  packages: {
    'api@1.0.0': { resolution: { integrity: 'api' } },
    'peer@1.0.0': { resolution: { integrity: 'peer' } },
    'ui@1.0.0': { resolution: { integrity: 'ui' } },
    'compiler@1.0.0': { resolution: { integrity: 'compiler' } },
  },
  snapshots: {
    'api@1.0.0(peer@1.0.0)': { dependencies: { peer: '1.0.0' } },
    'peer@1.0.0': {}, 'ui@1.0.0': {}, 'compiler@1.0.0': {},
  },
});
const backend = (data) => lockedInputs(data, ['.', 'apps/api']);

test('a UI-only dependency change leaves the AWS dependency graph unchanged', () => {
  const before = lock();
  const after = lock();
  after.importers['apps/web'].dependencies.ui.version = '2.0.0';
  delete after.packages['ui@1.0.0'];
  delete after.snapshots['ui@1.0.0'];
  after.packages['ui@2.0.0'] = { resolution: { integrity: 'new-ui' } };
  after.snapshots['ui@2.0.0'] = {};
  assert.deepEqual(backend(after), backend(before));
});

test('changes in linked workspaces, transitive integrity and registry settings require a build', () => {
  const old = backend(lock());
  for (const change of [
    (data) => { data.importers['packages/core'].devDependencies.compiler.specifier = '^1.0.0'; },
    (data) => { data.packages['peer@1.0.0'].resolution.integrity = 'new-peer'; },
    (data) => { data.settings.autoInstallPeers = false; },
  ]) {
    const next = lock();
    change(next);
    assert.notDeepEqual(backend(next), old);
  }
});

test('unrecognized lockfiles cannot silently suppress a deployment', () => {
  const next = lock();
  delete next.snapshots['peer@1.0.0'];
  assert.throws(() => backend(next), /Unrecognized dependency reference/);
  next.lockfileVersion = '10.0';
  assert.throws(() => backend(next), /Unsupported pnpm lockfile/);
});

test('API-only changes do not rebuild the agent or runner image', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'common-os-image-plan-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  function write(path, content) {
    const target = join(root, path);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, content);
  }
  write('apps/api/src/index.ts', 'baseline');
  write('apps/runner/src/index.ts', 'baseline');
  write('packages/daemon/src/daemon.ts', 'baseline');
  const baseline = {
    runner: imageFingerprint(root, 'runner'),
    agent: imageFingerprint(root, 'agent'),
  };
  write('apps/api/src/index.ts', 'updated');
  assert.equal(imageFingerprint(root, 'runner'), baseline.runner);
  assert.equal(imageFingerprint(root, 'agent'), baseline.agent);
  write('apps/runner/src/index.ts', 'updated');
  assert.notEqual(imageFingerprint(root, 'runner'), baseline.runner);
  assert.equal(imageFingerprint(root, 'agent'), baseline.agent);
  write('packages/daemon/src/daemon.ts', 'updated');
  assert.notEqual(imageFingerprint(root, 'agent'), baseline.agent);
});

test('reuse requires the currently deployed fingerprint and preserves the complete image URI', () => {
  const repository = 'registry.example/common-os/runner';
  const deployed = `${repository}:src-inputs-16`;
  const current = { repository, deployed, fingerprint: 'inputs', buildNumber: 17 };
  assert.deepEqual(planImage(current), { uri: deployed, build: false });
  assert.deepEqual(planImage({ ...current, fingerprint: 'changed' }), {
    uri: `${repository}:src-changed-17`, build: true,
  });
  assert.deepEqual(planImage({ ...current, force: true }), {
    uri: `${repository}:src-inputs-17`, build: true,
  });
  assert.equal(planImage({ ...current, deployed: `${repository}:manual-160` }).build, true);
});
