import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

const git = (...args) => execFileSync('git', args, { encoding: 'utf8' }).trim();
const commit = git('rev-parse', 'HEAD');
const blob = git('rev-parse', 'HEAD:README.md');

function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'plan-test-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  mkdirSync(join(directory, 'packets'));
  const packet = join(directory, 'packets/u001.md');
  const plan = {
    version: 1, commit, file_source: 'git', scope: [], baseline: null, packets: 1,
    units: [{ id: 'u001', packet: 'packets/u001.md', files: ['README.md'] }],
    files: { 'README.md': { blob, unit: 'u001' } },
  };
  function run(json = JSON.stringify(plan)) {
    writeFileSync(join(directory, 'plan.json'), json);
    return spawnSync(process.execPath, ['scripts/check-codex-audit-plan.mjs', commit, directory],
      { encoding: 'utf8' });
  }
  return { plan, packet, run };
}

test('returns a private inventory of omissions without reading packet contents', (t) => {
  const { packet, run } = fixture(t);
  writeFileSync(packet, 'private text');
  const result = run();
  assert.equal(result.status, 0, result.stderr);
  const inventory = JSON.parse(result.stdout);
  assert.equal(inventory.planned, 1);
  assert.equal(inventory.units, 1);
  assert.equal(inventory.tracked, inventory.unplanned.length + 1);
  assert.ok(!inventory.unplanned.includes('README.md'));
  assert.ok(inventory.unplanned.includes('package.json'));
  assert.doesNotMatch(result.stdout, /private text/);
});

test('rejects stale, partial, duplicate or inconsistent metadata', (t) => {
  const { packet, plan, run } = fixture(t);
  writeFileSync(packet, 'sample');
  for (const change of [
    { commit: '0'.repeat(40) }, { file_source: 'walk' }, { baseline: {} }, { scope: ['main'] },
    { units: [], packets: 0 }, { packets: 2 }, { files: {} },
    { files: { 'README.md': { unit: 'u001', blob: '0'.repeat(40) } } },
    { units: [{ ...plan.units[0], files: ['README.md', 'README.md'] }] },
    { units: [{ ...plan.units[0], packet: '../README.md' }] },
  ]) {
    const result = run(JSON.stringify({ ...plan, ...change }));
    assert.equal(result.status, 1, JSON.stringify(change));
    assert.equal(result.stdout, '');
  }
  const malformed = run('{"private text"');
  assert.equal(malformed.status, 1);
  assert.doesNotMatch(malformed.stderr, /private text/);
});

test('rejects missing, linked and empty packets', (t) => {
  const { packet, run } = fixture(t);
  assert.equal(run().status, 1);
  symlinkSync('../plan.json', packet);
  assert.equal(run().status, 1);
  rmSync(packet);
  writeFileSync(packet, '');
  assert.equal(run().status, 1);
});
