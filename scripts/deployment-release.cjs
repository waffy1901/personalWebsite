// Loaded by the two github-script steps on either side of the Netlify guard.
const { setTimeout: sleep } = require('node:timers/promises');

const shaPattern = /^[0-9a-f]{40}$/;
const deployTag = /^deploy-(\d{8}T\d{6}Z)-([0-9a-f]{7})$/;
const waits = [1000, 2000, 4000];

function requireState(condition, message) {
  if (!condition) throw new Error(message);
}

function validTimestamp(value) {
  return typeof value === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d{1,9})?Z$/.test(value)
    && Number.isFinite(Date.parse(value))
    && new Date(value).toISOString().slice(0, 19) === value.slice(0, 19);
}

function validTag(tag, short) {
  const match = deployTag.exec(tag);
  if (!match || match[2] !== short) return false;
  return validTimestamp(match[1].replace(/(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)Z/, '$1-$2-$3T$4:$5:$6Z'));
}

function candidate(context) {
  const { NETLIFY_DEPLOY_ID: id, NETLIFY_DEPLOY_URL: url, NETLIFY_CREATED_AT: created } = process.env;
  const { sha, ref, runId, serverUrl, repo } = context;
  const immutable = /^https:\/\/([a-z0-9]+)--[a-z0-9]+(?:-[a-z0-9]+)*\.netlify\.app$/.exec(url);
  requireState(shaPattern.test(sha) && /^refs\/heads\/\S+$/.test(ref) && Number.isSafeInteger(runId)
    && runId > 0 && immutable && immutable[1] === id && new URL(url).hostname.split('.')[0].length <= 63,
    'Invalid deployment identity.');
  requireState(validTimestamp(created), 'Missing or invalid deployment creation time.');

  const timestamp = created.slice(0, 19).replace(/[-:]/g, '') + 'Z';
  const short = sha.slice(0, 7);
  const base = `${serverUrl}/${repo.owner}/${repo.repo}`;
  const fields = [
    ['Automated release for deployment commit ', `${sha}.`],
    ['- Branch: ', ref.slice('refs/heads/'.length)],
    ['- Workflow run: ', `${base}/actions/runs/${runId}`],
    ['- Site: ', 'https://waffy.dev'],
    ['- Netlify deploy: ', url],
    ['- Netlify deploy ID: ', id],
  ];
  const lines = fields.map(([prefix, value]) => prefix + value);
  lines.splice(1, 0, '');
  const payload = {
    tag_name: `deploy-${timestamp}-${short}`, target_commitish: sha,
    name: `Deployment ${timestamp} (${short})`, body: lines.join('\n'),
    draft: false, prerelease: false, make_latest: 'false', generate_release_notes: true,
  };
  return { fields, base, short, sha, payload, id, url };
}

class RetryableRead extends Error {}

function statusOf(error) {
  return Number.isInteger(error.status) ? `HTTP ${error.status}` : 'transport error';
}

function transient(error) {
  if (error.status === 401 || error.status === 403) return false;
  return [0, 408, 429, 500, 502, 503, 504].includes(error.status)
    || [error, error.cause].some((cause) => ['AbortError', 'TimeoutError'].includes(cause?.name)
      || ['ETIMEDOUT', 'ECONNRESET', 'EAI_AGAIN', 'UND_ERR_CONNECT_TIMEOUT'].includes(cause?.code));
}

async function retryReads(read, core) {
  for (let i = 0; ; i++) {
    try {
      return await read();
    } catch (error) {
      if (!(error instanceof RetryableRead) || i === waits.length) throw error;
      core.info(`${error.message} Rechecking in ${waits[i] / 1000}s.`);
      await sleep(waits[i]);
    }
  }
}

function inventory({ github, context }, target) {
  const { repos, git } = github.rest;
  const { sha, short, fields, base, payload } = target;

  async function read(endpoint, params, allowMissing = false) {
    try {
      const response = await endpoint({ ...context.repo, ...params, request: { signal: AbortSignal.timeout(15000) } });
      requireState(response.data != null, 'Missing GitHub data.');
      return response;
    } catch (error) {
      if (allowMissing && error.status === 404) return null;
      if (transient(error)) throw new RetryableRead(`Transient GitHub inventory failure (${statusOf(error)}).`);
      throw new Error(`Could not verify GitHub inventory (${statusOf(error)}).`);
    }
  }

  async function pages(endpoint) {
    const result = [];
    for (let page = 1; page <= 100; page++) {
      const { data: items, headers } = await read(endpoint, { page, per_page: 100 });
      requireState(Array.isArray(items), 'Malformed GitHub inventory.');
      result.push(...items);
      if (items.length < 100 && !headers?.link?.includes('rel="next"')) return result;
    }
    throw new Error('GitHub inventory exceeds the pagination limit.');
  }

  async function lookup(tag) {
    const [release, ref] = await Promise.all([
      read(repos.getReleaseByTag, { tag }, true),
      read(git.getRef, { ref: `tags/${tag}` }, true),
    ]);
    if (ref) await verifyRef(ref.data, tag);
    if (release) verifyRelease(release.data, tag);
    return { release: release?.data, ref: ref?.data };
  }

  async function verifyRef(ref, tag) {
    requireState(ref.ref === `refs/tags/${tag}`, 'Unexpected deployment ref.');
    let object = ref.object;
    for (let depth = 0; depth < 10; depth++) {
      requireState(shaPattern.test(object?.sha), 'Malformed tag target.');
      if (object.type === 'commit') {
        requireState(object.sha === sha, 'Deployment tag targets another commit.');
        return;
      }
      requireState(object.type === 'tag', 'Invalid tag target type.');
      const { data: annotated } = await read(git.getTag, { tag_sha: object.sha });
      requireState(annotated.sha === object.sha, 'Annotated tag identity changed.');
      object = annotated.object;
    }
    throw new Error('Deployment tag nesting exceeded the limit.');
  }

  function verifyRelease(release, tag) {
    const lines = typeof release.body === 'string' ? release.body.split(/\r?\n/) : [];
    requireState(release.tag_name === tag && release.target_commitish === sha
      && Number.isSafeInteger(release.id) && release.id > 0
      && release.html_url === `${base}/releases/tag/${tag}`
      && release.draft === false && release.prerelease === false
      && validTimestamp(release.published_at)
      && fields.every(([prefix, value]) => {
        const matches = lines.filter((line) => line.startsWith(prefix));
        return matches.length === 1 && matches[0] === prefix + value;
      }), 'Conflicting or unpublished deployment release.');
  }

  async function inspect(reconciling = false) {
    const releases = (await pages(repos.listReleases)).filter((release) => {
      const { tag_name: tag, target_commitish: commit, body } = release;
      requireState(typeof tag === 'string', 'Malformed release inventory.');
      return (tag.startsWith('deploy-') && (tag.endsWith(`-${short}`) || commit === sha))
        || (typeof body === 'string' && body.split(/\r?\n/).some((line) =>
          line === `Automated release for deployment commit ${sha}.`
          || line === `- Netlify deploy ID: ${target.id}` || line === `- Netlify deploy: ${target.url}`));
    });
    const tags = (await pages(repos.listTags)).filter(({ name, commit }) => {
      requireState(typeof name === 'string' && shaPattern.test(commit?.sha), 'Malformed tag inventory.');
      return name.startsWith('deploy-') && (name.endsWith(`-${short}`) || commit.sha === sha);
    });
    requireState(releases.length <= 1 && tags.length <= 1, 'Ambiguous deployment release inventory.');
    const tag = releases[0]?.tag_name ?? tags[0]?.name ?? payload.tag_name;
    requireState(validTag(tag, short) && (!tags.length || tags[0].name === tag),
      'Conflicting deployment tags.');
    if (releases.length) verifyRelease(releases[0], tag);
    if (tags.length) requireState(tags[0].commit.sha === sha, 'Wrong deployment tag commit.');

    const { ref, release } = await lookup(tag);
    if (!ref && !release && !tags.length && !releases.length) return 'create';
    if (!ref || !release || !tags.length || !releases.length) {
      if (!reconciling) throw new Error('Incomplete deployment tag or release. Inspect before rerunning.');
      throw new RetryableRead('Incomplete deployment tag or release.');
    }
    requireState(release.id === releases[0].id, 'Deployment release identity changed.');
    return `${tag}:${release.id}`;
  }

  return { inspect, lookup };
}

exports.prepare = async function prepare(options) {
  const { inspect } = inventory(options, candidate(options.context));
  return retryReads(inspect, options.core);
};

exports.publish = async function publish(options) {
  const { github, context, core } = options;
  const target = candidate(context);
  const { inspect, lookup } = inventory(options, target);
  const plan = process.env.RELEASE_PLAN;
  const tag = target.payload.tag_name;
  const [existingTag, id] = (plan ?? '').split(':');
  requireState(plan === 'create' || (validTag(existingTag, target.short) && /^\d+$/.test(id)),
    'Invalid inventory result.');

  // Keep all paginated preflight reads and retry sleeps before the Netlify guard.
  // GitHub ignores target_commitish if a tag already exists. Check again without
  // retrying or writing through a collision, then reconcile even a successful POST.
  if (plan === 'create') {
    const { ref, release } = await lookup(tag);
    if (!ref && !release) {
      try {
        await github.rest.repos.createRelease({
          ...context.repo, ...target.payload, request: { signal: AbortSignal.timeout(15000) },
        });
      } catch (error) {
        if (!transient(error) && ![409, 422].includes(error.status) && !(error.status >= 500 && error.status < 600)) {
          throw new Error(`GitHub rejected deployment release creation (${statusOf(error)}).`);
        }
        core.info(`Uncertain deployment release write (${statusOf(error)}). Verifying without repeating the POST.`);
      }
    }
  }

  const expected = plan === 'create' ? tag : existingTag;
  await retryReads(async () => {
    const actual = await inspect(true);
    if (actual === 'create') throw new RetryableRead('Deployment release not visible.');
    requireState(plan === 'create' ? actual.startsWith(`${expected}:`) : actual === plan,
      'Deployment release changed during publication.');
  }, core);
  core.info(`Verified deployment release ${expected}.`);
};
