import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { assessMerge, formatReport, recommendVersion, selectPublishedVersion, writeReport } from './semantic-version-review.mjs';

const repository = 'waffy1901/personalWebsite';
const base = 'b'.repeat(40);
const head = 'a'.repeat(40);
const merge = { sha: 'c'.repeat(40), parents: [base, head] };
const pull = {
  number: 368,
  merge_commit_sha: merge.sha,
  merged_at: '2026-12-02T02:29:54Z',
  base: { ref: 'main', repo: { full_name: repository } },
  head: { sha: head },
};

function assessment(decision, range = `${base}...${head}`) {
  return `## Semantic Version Assessment\n\n${decision}\n- Basis: exact \`${range}\` diff.\n\n## Notes\n`;
}

test('uses the highest published core version as the baseline', () => {
  const release = (tag_name, fields = {}) => ({
    tag_name, draft: false, prerelease: false, published_at: '2026-12-01T00:00:00Z', ...fields,
  });
  assert.equal(selectPublishedVersion([
    release('deploy-20261202T000000Z-ccccccc'),
    release('v0.9.4'),
    release('v0.10.0'),
    release('v0.10.1', { draft: true }),
    release('v1.0.0', { prerelease: true }),
    release('v1.0.0-rc.1'),
    release('v2.0.0', { published_at: null }),
  ]), '0.10.0');
  assert.throws(() => selectPublishedVersion([release('deploy-20261202T000000Z-ccccccc')]), /No published semantic release/);
});

test('reads explicit decisions in both the PR template and existing prose', () => {
  for (const [line, expected] of [
    ['- Decision: `release-carrier`', 'release-carrier'],
    ['- Decision: `minor`', 'minor'],
    ['- Decision `none`. This patch updates development tooling.', 'none'],
  ]) {
    const result = assessMerge(repository, merge, [{ ...pull, body: assessment(line) }]);
    assert.deepEqual(result, { sha: merge.sha, number: pull.number, decision: expected });
  }
});

test('flags missing, ambiguous, and stale assessments for review', () => {
  const examples = [
    '## Summary\n\nfix(deps): patch development tooling',
    assessment('- Decision: `patch` or `minor`'),
    assessment('- Decision: `patch`\n- Decision: `minor`'),
    assessment('- Decision: `patch`', 'old-range'),
    assessment('- Decision: `patch`', `${base}...${'0'.repeat(40)}`),
    assessment('- Decision: `patch`', `${'0'.repeat(40)}...${head}`),
  ];
  for (const body of examples) {
    assert.equal(assessMerge(repository, merge, [{ ...pull, body }]).decision, null, body);
  }
});

test('binds a decision to the merge commit, main, and the actual merged head', () => {
  const reviewed = { ...pull, body: assessment('- Decision: patch') };
  assert.equal(assessMerge(repository, merge, [reviewed, { ...reviewed, merge_commit_sha: head }]).decision, 'patch');
  assert.equal(assessMerge(repository, merge, []).decision, null);
  assert.equal(assessMerge(repository, merge, [reviewed, { ...reviewed, number: 369 }]).decision, null);
  assert.equal(assessMerge(repository, merge, [{ ...reviewed, base: { ...reviewed.base, ref: 'dev' } }]).decision, null);
  assert.equal(assessMerge(repository, merge, [{ ...reviewed, head: { sha: base } }]).decision, null);
});

test('uses the highest required bump and applies the repository 0.x policy', () => {
  const assessments = (...decisions) => decisions.map((decision) => ({ decision }));
  assert.deepEqual(recommendVersion('0.5.0', assessments('none', 'release-carrier')), {
    decision: 'none', needsReview: false,
  });
  assert.deepEqual(recommendVersion('0.5.0', assessments('patch', null)), {
    decision: 'patch', proposedVersion: '0.5.1', needsReview: true,
  });
  assert.deepEqual(recommendVersion('0.5.4', assessments('patch', 'major')), {
    decision: 'minor', proposedVersion: '0.6.0', needsReview: false,
  });
  assert.deepEqual(recommendVersion('1.4.3', assessments('minor', 'major', 'patch')), {
    decision: 'major', proposedVersion: '2.0.0', needsReview: false,
  });
  assert.deepEqual(recommendVersion('1.4.3', assessments(null)), {
    decision: 'none', needsReview: true,
  });
});

test('recognizes a pending release carrier for an already recorded bump', () => {
  const report = formatReport({
    repository, publishedVersion: '0.5.0', packageVersion: '0.5.1', base, head,
    assessments: [
      { sha: merge.sha, number: 368, decision: 'patch' },
      { sha: head, number: 369, decision: 'release-carrier' },
    ],
  });
  assert.match(report, /Version bump already recorded/);
  assert.match(report, /ahead of the published release/);
});

test('prints the report once with or without an Actions summary and preserves existing summary text', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'semantic-version-review-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const summary = join(dir, 'summary.md');
  await writeFile(summary, 'Existing summary\n');
  const report = formatReport({
    repository, publishedVersion: '0.5.1', packageVersion: '0.5.1', base, head,
    assessments: [{ sha: head, number: 430, decision: 'none' }],
  });

  for (const path of [summary, undefined]) {
    const output = [];
    await writeReport(report, path, { write: (text) => output.push(text) });
    assert.deepEqual(output, [report]);
  }
  assert.match(report, /\*\*Recommendation\*\* No bump/);
  assert.equal(await readFile(summary, 'utf8'), `Existing summary\n${report}`);
});
