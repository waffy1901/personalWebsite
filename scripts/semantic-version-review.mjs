import { execFileSync } from 'node:child_process';
import { appendFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import {
  compareCoreVersions,
  CORE_VERSION_PATTERN,
  parseCoreVersion,
  readAuthoritativeVersion,
} from '../main/scripts/release-version.mjs';

const BUMPS = ['major', 'minor', 'patch'];
const SHA = /^[0-9a-f]{40}$/;

export function selectPublishedVersion(releases) {
  const versions = releases
    .filter((release) => release.draft === false && release.prerelease === false && release.published_at)
    .map((release) => /^v(.+)$/.exec(release.tag_name)?.[1])
    .filter((version) => version && CORE_VERSION_PATTERN.test(version));
  const latest = versions.sort(compareCoreVersions).at(-1);
  if (!latest) {
    throw new Error('No published semantic release is available as a baseline.');
  }
  return latest;
}

function versionAssessment(body, expectedRange) {
  const sections = (body ?? '').split(/^ {0,3}#{1,2}[ \t]+/m).slice(1)
    .filter((section) => /^Semantic Version Assessment[ \t]*#*[ \t]*\r?$/im.test(section.split('\n', 1)[0]));
  if (sections.length !== 1) {
    return { decision: null, reason: 'Expected one Semantic Version Assessment section.' };
  }

  const section = sections[0];
  const decisionLines = [...section.matchAll(/^[ \t]*(?:[-*][ \t]+)?Decision\b[ \t]*:?[ \t]*(.*)$/gim)];
  const decision = decisionLines.length === 1
    ? /^(`?)(none|patch|minor|major|release-carrier)\1[ \t]*(?:\.(?:[ \t]+.*)?)?$/i
      .exec(decisionLines[0][1])?.[2].toLowerCase()
    : null;
  if (!decision) {
    return { decision: null, reason: 'Expected one explicit decision in the assessment.' };
  }

  const ranges = new Set(section.match(/\b[0-9a-f]{40}\.\.\.[0-9a-f]{40}\b/g) ?? []);
  if (ranges.size !== 1 || !ranges.has(expectedRange)) {
    return { decision: null, reason: 'The assessment does not identify the exact merged base and head.' };
  }
  return { decision };
}

export function assessMerge(repository, merge, associatedPulls) {
  const matches = associatedPulls.filter((pr) =>
    Number.isSafeInteger(pr.number) && pr.number > 0
    && pr.merged_at && pr.merge_commit_sha === merge.sha
    && pr.base?.ref === 'main' && pr.base?.repo?.full_name?.toLowerCase() === repository.toLowerCase());
  if (matches.length !== 1) {
    return { sha: merge.sha, decision: null, reason: 'No unique merged pull request for this commit.' };
  }

  const pr = matches[0];
  const reference = { sha: merge.sha, number: pr.number };
  if (merge.parents.length !== 2 || merge.parents[1] !== pr.head?.sha) {
    return { ...reference, decision: null, reason: 'Could not verify the reviewed head against the merge parents.' };
  }

  return { ...reference, ...versionAssessment(pr.body, merge.parents.join('...')) };
}

export function recommendVersion(publishedVersion, assessments) {
  const parts = parseCoreVersion(publishedVersion);
  const decisions = new Set(assessments.map(({ decision }) => decision));
  if (parts[0] === 0 && decisions.delete('major')) {
    decisions.add('minor');
  }

  const index = BUMPS.findIndex((bump) => decisions.has(bump));
  const needsReview = decisions.has(null);
  if (index < 0) {
    return { decision: 'none', needsReview };
  }

  parts[index] += 1;
  parts.fill(0, index + 1);
  return { decision: BUMPS[index], proposedVersion: parts.join('.'), needsReview };
}

function run(command, args) {
  try {
    return execFileSync(command, args, {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 60_000,
      maxBuffer: 16 * 1024 * 1024,
    }).trim();
  } catch (error) {
    throw new Error(`${command} ${args.join(' ')} failed (${error.code ?? `exit ${error.status}`}).`);
  }
}

function githubList(repository, endpoint) {
  const pages = JSON.parse(run('gh', [
    'api', '--hostname', 'github.com', '--method', 'GET', '--paginate', '--slurp',
    `repos/${repository}/${endpoint}?per_page=100`,
  ]));
  if (!Array.isArray(pages) || !pages.every(Array.isArray)) {
    throw new Error(`GitHub returned an unexpected response for ${endpoint}.`);
  }
  return pages.flat();
}

function firstParentRange(base, head) {
  if (base === head) return [];
  const log = run('git', ['log', '--first-parent', '--reverse', '--format=%H %P', `${base}..${head}`]);
  const merges = log.split('\n').filter(Boolean).map((line) => {
    const [sha, ...parents] = line.split(' ');
    return { sha, parents };
  });
  if (merges[0]?.parents[0] !== base) {
    throw new Error('The published semantic tag is outside the reviewed first-parent history.');
  }
  return merges;
}

export function formatReport({ repository, publishedVersion, packageVersion, base, head, assessments }) {
  const repoUrl = `https://github.com/${repository}`;
  const { decision, proposedVersion, needsReview } = recommendVersion(publishedVersion, assessments);
  const recommendation = proposedVersion ? `\`${decision}\` to \`${proposedVersion}\`` : 'No bump';
  const bumpAlreadyRecorded = proposedVersion && compareCoreVersions(packageVersion, proposedVersion) >= 0;
  const lines = ['# Semantic version review', ''];
  if (needsReview) {
    lines.push('**Needs review**');
  } else if (bumpAlreadyRecorded) {
    lines.push(`**Version bump already recorded** The package version covers the proposed \`${proposedVersion}\`.`);
  } else {
    lines.push(`**Recommendation** ${recommendation}`);
  }
  if (needsReview && proposedVersion) {
    lines.push(`Highest bump supported by the available assessments is ${recommendation}.`);
  }
  lines.push(
    '',
    `- Published version [\`v${publishedVersion}\`](${repoUrl}/releases/tag/v${publishedVersion})`,
    `- Package version on \`main\` is \`${packageVersion}\``,
    `- Reviewed [\`${base.slice(0, 12)}...${head.slice(0, 12)}\`](${repoUrl}/compare/${base}...${head})`,
  );
  if (compareCoreVersions(packageVersion, publishedVersion) > 0) {
    lines.push('', 'The package version on `main` is already ahead of the published release.');
  }
  if (assessments.length === 0) {
    lines.push('', 'The reviewed commit is the published semantic release.');
  } else {
    lines.push('', '| Merge commit | Pull request | Assessment |', '| --- | --- | --- |');
    for (const { sha, number, decision: recorded, reason } of assessments) {
      const commit = `[\`${sha.slice(0, 12)}\`](${repoUrl}/commit/${sha})`;
      const pr = number ? `[#${number}](${repoUrl}/pull/${number})` : 'Unavailable';
      const assessment = recorded ? `\`${recorded}\`` : `Needs review. ${reason}`;
      lines.push(`| ${commit} | ${pr} | ${assessment} |`);
    }
  }
  return `${lines.join('\n')}\n`;
}

export async function writeReport(report, summaryPath, stdout = process.stdout) {
  stdout.write(report);
  if (summaryPath) {
    await appendFile(summaryPath, report);
  }
}

async function main() {
  const { GITHUB_REPOSITORY: repository, GITHUB_SHA, GITHUB_STEP_SUMMARY } = process.env;
  if (!repository || !/^[\w.-]+\/[\w.-]+$/.test(repository)) {
    throw new Error('Set GITHUB_REPOSITORY to the GitHub owner and repository name.');
  }
  const head = run('git', ['rev-parse', 'HEAD']);
  if (!SHA.test(head) || (GITHUB_SHA && GITHUB_SHA !== head)) {
    throw new Error('The checked-out commit does not match the reviewed SHA.');
  }
  const publishedVersion = selectPublishedVersion(githubList(repository, 'releases'));
  const base = run('git', ['rev-parse', '--verify', `refs/tags/v${publishedVersion}^{commit}`]);
  const packageVersion = await readAuthoritativeVersion();
  if (compareCoreVersions(packageVersion, publishedVersion) < 0) {
    throw new Error('The checked-out package version is behind the published semantic release.');
  }
  const assessments = firstParentRange(base, head).map((merge) =>
    assessMerge(repository, merge, githubList(repository, `commits/${merge.sha}/pulls`)));
  const report = formatReport({ repository, publishedVersion, packageVersion, base, head, assessments });
  await writeReport(report, GITHUB_STEP_SUMMARY);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(`Semantic version review failed. ${error.message}`);
    process.exitCode = 1;
  });
}
