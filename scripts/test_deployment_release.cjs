// Exercise the actual github-script entry points with an in-memory GitHub API.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const input = JSON.parse(fs.readFileSync(0, 'utf8'));
const delays = [];
require('node:timers/promises').setTimeout = async (delay) => delays.push(delay);
const context = { sha: process.env.EXPECTED_COMMIT, ref: 'refs/heads/main', runId: 42,
  serverUrl: 'https://github.com', repo: { owner: 'waffy1901', repo: 'personalWebsite' } };
const other = 'b'.repeat(40);
const notFound = () => { throw failure(404); };
const failure = (status) => Object.assign(new Error('private-response-marker'), { status });
const found = (data) => data ? { data } : notFound();

function fixture() {
  delays.length = 0;
  const state = { releases: [], tags: [], writes: [], logs: [] };
  const pageOf = (items, { page, per_page }) => ({ data: items.slice((page - 1) * per_page, page * per_page) });
  state.add = (payload) => {
    const tag = payload.tag_name;
    state.tags.push({ name: tag, commit: { sha: context.sha } });
    state.releases.push({ ...payload, id: state.releases.length + 1,
      published_at: '2026-10-10T00:00:00Z',
      html_url: `https://github.com/waffy1901/personalWebsite/releases/tag/${tag}`,
      body: payload.body.replaceAll('\n', '\r\n') + '\r\n\r\n## Generated release notes' });
  };
  state.repos = {
    listReleases: (params) => pageOf(state.releases, params),
    listTags: (params) => pageOf(state.tags, params),
    getReleaseByTag: ({ tag }) => found(state.releases.find((r) => r.tag_name === tag)),
    createRelease: ({ request, ...payload }) => {
      state.writes.push(payload);
      if (state.onPost) return state.onPost(payload);
      state.add(payload);
      return found(state.releases.at(-1));
    },
  };
  state.git = {
    getRef: ({ ref }) => {
      const tag = state.tags.find(({ name }) => ref === `tags/${name}`);
      return tag ? found({ ref: `refs/${ref}`, object: { type: 'commit', sha: tag.commit.sha } }) : notFound();
    },
  };
  const github = { rest: { repos: state.repos, git: state.git } };
  const core = { info: (message) => state.logs.push(message) };
  const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor;
  const execute = (script) => new AsyncFunction('require', 'github', 'context', 'core', script)(
    (file) => require(path.resolve(file)), github, context, core);
  state.run = async (afterInventory) => {
    process.env.RELEASE_PLAN = await execute(input.inventory);
    if (afterInventory) afterInventory();
    await execute(input.release);
  };
  return state;
}

async function blocked(state, afterInventory, writes = 0) {
  await assert.rejects(state.run(afterInventory), (error) => {
    assert.doesNotMatch(error.message, /private-response-marker/);
    return true;
  });
  assert.equal(state.writes.length, writes);
  assert.doesNotMatch(state.logs.join('\n'), /private-response-marker/);
}

async function scenarios(initial, payload) {
  await initial.run();
  assert.equal(initial.writes.length, 1, 'rerun must reuse the exact release');
  const legacy = { ...payload, tag_name: 'deploy-20261010T000001Z-aaaaaaa',
    name: 'Deployment 20261010T000001Z (aaaaaaa)' };
  const paginated = fixture();
  for (let i = 0; i < 100; i++) {
    paginated.tags.push({ name: `v0.0.${i}`, commit: { sha: context.sha } });
    paginated.releases.push({ tag_name: `v0.0.${i}`, target_commitish: context.sha });
  }
  paginated.add(legacy);
  paginated.git.getRef = ({ ref }) => found({ ref: `refs/${ref}`, object: { type: 'tag', sha: other } });
  paginated.git.getTag = ({ tag_sha }) => found({ sha: tag_sha, object: { type: 'commit', sha: context.sha } });
  await paginated.run();
  assert.equal(paginated.writes.length, 0);
  paginated.git.getTag = () => found({ sha: other, object: { type: 'commit', sha: other } });
  await blocked(paginated);

  for (const patch of [
    { target_commitish: other }, { draft: true }, { prerelease: true }, { published_at: null },
    { html_url: 'https://other.example' }, { body: null }, { tag_name: 'deploy-invalid-aaaaaaa' },
    { body: payload.body.replace(context.sha, other) }, { body: payload.body.replace('/runs/42', '/runs/43') },
    { body: payload.body.replace('Branch: main', 'Branch: fork') }, { body: payload.body.replace('waffy.dev', 'other.dev') },
    { body: payload.body.replace(process.env.NETLIFY_DEPLOY_URL, 'https://other.example') },
    { body: payload.body.replace('deploy ID: ', 'deploy ID: changed') },
    { body: payload.body + '\n- Netlify deploy ID: duplicate' },
  ]) {
    const state = fixture();
    state.add(payload);
    Object.assign(state.releases[0], patch);
    await blocked(state);
  }
  for (const change of [
    (state) => state.releases.pop(), (state) => state.tags.pop(),
    (state) => state.add(legacy), (state) => state.tags.push(state.tags[0]),
    (state) => { state.tags[0].commit.sha = other; },
    (state) => { state.git.getRef = ({ ref }) => found({ ref: `refs/${ref}`, object: { type: 'commit', sha: other } }); },
  ]) {
    const state = fixture();
    state.add(payload);
    change(state);
    await blocked(state);
  }
  const loneLegacy = fixture();
  loneLegacy.add(legacy);
  loneLegacy.releases.pop();
  await blocked(loneLegacy);
  const changed = fixture();
  changed.add(payload);
  await blocked(changed, () => { changed.tags[0].commit.sha = other; });
  const replaced = fixture();
  replaced.add(payload);
  await blocked(replaced, () => { replaced.releases[0].id++; });
  const invalidTag = fixture();
  invalidTag.add({ ...payload, tag_name: 'deploy-20260230T000000Z-aaaaaaa' });
  await blocked(invalidTag);
  const conflict = fixture();
  await blocked(conflict, () => { conflict.add(payload); conflict.tags[0].commit.sha = other; });
  const concurrent = fixture();
  await concurrent.run(() => concurrent.add(payload));
  assert.equal(concurrent.writes.length, 0);
  const interrupted = fixture();
  await blocked(interrupted, () => {
    interrupted.git.getRef = () => { throw failure(503); };
  });
  assert.deepEqual(delays, [], 'do not wait and retry a write without checking Netlify again');

  for (const status of [500, 507, 409, 422, 408, 0, 'timeout', 'reset']) {
    const state = fixture();
    state.onPost = (candidate) => {
      state.add(candidate);
      if (status === 'timeout') throw Object.assign(failure(), { cause: { name: 'TimeoutError' } });
      if (status === 'reset') throw Object.assign(failure(), { cause: { code: 'ECONNRESET' } });
      throw failure(status);
    };
    await state.run();
    assert.deepEqual(state.writes, [payload]);
  }
  for (const status of [500, 422, 403]) {
    const state = fixture();
    state.onPost = () => { throw failure(status); };
    await blocked(state, undefined, 1);
    assert.deepEqual(delays, status === 403 ? [] : [1000, 2000, 4000]);
  }
  const partial = fixture();
  partial.onPost = (candidate) => { partial.add(candidate); partial.releases.pop(); throw failure(500); };
  await blocked(partial, undefined, 1);
  assert.deepEqual(delays, [1000, 2000, 4000]);
  const badTarget = fixture();
  badTarget.onPost = (candidate) => {
    badTarget.add(candidate);
    badTarget.tags[0].commit.sha = other;
    throw failure(422);
  };
  await blocked(badTarget, undefined, 1);
  const stale = fixture();
  stale.onPost = (candidate) => {
    stale.add(candidate);
    let reads = 0;
    stale.repos.listReleases = () => ({ data: ++reads < 3 ? [] : stale.releases });
    throw failure(500);
  };
  await stale.run();
  assert.deepEqual(delays, [1000, 2000]);
  assert.deepEqual(stale.writes, [payload]);

  for (const status of [401, 503]) {
    const state = fixture();
    state.repos.listTags = () => { throw failure(status); };
    await blocked(state);
    assert.deepEqual(delays, status === 401 ? [] : [1000, 2000, 4000]);
  }
  const retry = fixture();
  let calls = 0;
  retry.repos.listTags = () => {
    if (!calls++) throw failure(502);
    return { data: retry.tags };
  };
  await retry.run();
  assert.deepEqual(delays, [1000]);
  assert.deepEqual(retry.writes, [payload]);
  const invalid = fixture();
  await blocked(invalid, () => { process.env.RELEASE_PLAN = ''; });
  for (const [key, value] of [['NETLIFY_CREATED_AT', ''], ['NETLIFY_DEPLOY_URL', 'https://main--portfolio.netlify.app'],
    ['NETLIFY_DEPLOY_ID', 'anotherdeployment']]) {
    const saved = process.env[key];
    process.env[key] = value;
    await blocked(fixture());
    process.env[key] = saved;
  }
}

(async () => {
  const state = fixture();
  await state.run();
  assert.equal(state.writes.length, 1);
  const [payload] = state.writes;
  if (input.scenarios) await scenarios(state, payload);
  process.stdout.write(JSON.stringify(payload));
})().catch((error) => { console.error(error); process.exitCode = 1; });
