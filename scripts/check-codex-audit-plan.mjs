// Validate the local inventory only. Never interpret packet text as commands.
import { execFileSync } from 'node:child_process';
import { lstatSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

class PlanError extends Error {}

function requireValid(condition, message) {
  if (!condition) throw new PlanError(message);
}

function checkPlan(commit, directory) {
  requireValid(/^[a-f0-9]{40}$/.test(commit) && directory,
    'Expected a full commit SHA and a private plan directory.');
  const git = (...args) => execFileSync('git', ['--no-replace-objects', ...args], {
    encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
  });
  requireValid(git('cat-file', '-t', commit).trim() === 'commit', 'Expected a Git commit.');
  const tracked = new Map();
  for (const entry of git('ls-tree', '-rz', '--full-tree', commit).split('\0').filter(Boolean)) {
    const tab = entry.indexOf('\t');
    const [mode, , blob] = entry.slice(0, tab).split(' ');
    requireValid(['100644', '100755'].includes(mode), 'Review links or submodules separately.');
    tracked.set(entry.slice(tab + 1), blob);
  }

  const manifest = join(directory, 'plan.json');
  const packets = join(directory, 'packets');
  requireValid(lstatSync(directory).isDirectory() && lstatSync(manifest).isFile()
    && lstatSync(packets).isDirectory(), 'Expected ordinary plan files and directories.');
  const plan = JSON.parse(readFileSync(manifest, 'utf8'));
  requireValid(plan.version === 1 && plan.commit === commit && plan.file_source === 'git'
    && plan.baseline === null && Array.isArray(plan.scope) && plan.scope.length === 0,
    'Expected a fresh full Git plan for the requested commit.');
  requireValid(Array.isArray(plan.units) && plan.units.length > 0
    && plan.packets === plan.units.length && readdirSync(packets).length === plan.packets,
    'Missing or unexpected review packets.');

  const units = new Set();
  const remaining = new Map(tracked);
  for (const unit of plan.units) {
    requireValid(typeof unit.id === 'string' && /^u[0-9]+$/.test(unit.id) && !units.has(unit.id)
      && Array.isArray(unit.files) && unit.files.length > 0, 'Invalid or duplicate review unit.');
    units.add(unit.id);
    const name = unit.id + '.md';
    const packet = lstatSync(join(packets, name));
    requireValid(unit.packet === 'packets/' + name && packet.isFile() && packet.size > 0,
      'Invalid review packet.');
    for (const file of unit.files) {
      requireValid(remaining.has(file) && plan.files[file]?.unit === unit.id
        && plan.files[file].blob === remaining.get(file), 'File, unit or Git blob mismatch.');
      remaining.delete(file);
    }
  }
  const planned = tracked.size - remaining.size;
  requireValid(Object.keys(plan.files).length === planned, 'Unassigned files in the plan.');
  return { commit, units: units.size, planned, tracked: tracked.size, unplanned: [...remaining.keys()] };
}

try {
  console.log(JSON.stringify(checkPlan(process.argv[2], process.argv[3]), null, 2));
} catch (error) {
  // Parser and filesystem errors can contain private data.
  console.error(error instanceof PlanError ? error.message : 'Unable to read the plan, packets or Git tree.');
  process.exitCode = 1;
}
