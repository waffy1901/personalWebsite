import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { runInNewContext } from 'node:vm';

const workflow = readFileSync(new URL('../.github/workflows/netlify-token-rotation-reminder.yml', import.meta.url), 'utf8');
const scriptBlock = workflow.match(/^ {10}script: \|\r?\n((?: {12}[^\n]*\n|\r?\n)+)/m);
assert.ok(scriptBlock, 'Expected the reminder workflow to contain a literal github-script block');
const script = scriptBlock[1].replace(/^ {12}/gm, '');
const marker = '<!-- netlify-auth-token-rotation-reminder -->';
const repository = { owner: 'fixture-owner', repo: 'fixture-repo' };
const outsideWindow = { NETLIFY_AUTH_TOKEN_EXPIRES_AT: '2026-06-26' };

class FixtureDate extends Date {
  constructor(...args) {
    super(...(args.length ? args : ['2026-01-01T00:00:00Z']));
  }
}

function trustedIssue(number, fields = {}) {
  return {
    number,
    body: marker + '\nReminder',
    user: { id: 41898282, login: 'github-actions[bot]', type: 'Bot' },
    state: 'open',
    ...fields,
  };
}

function harness(issues, env = {}) {
  const writes = [];
  function listForRepo() {
    assert.fail('Issue discovery must use pagination');
  }
  const github = {
    async paginate(endpoint, options) {
      assert.equal(endpoint, listForRepo);
      assert.deepEqual(structuredClone(options), { ...repository, state: 'all', per_page: 100 });
      return issues;
    },
    rest: {
      issues: {
        listForRepo,
        async create(args) {
          writes.push({ method: 'create', ...structuredClone(args) });
          return { data: { number: 99 } };
        },
        async update(args) {
          writes.push({ method: 'update', ...structuredClone(args) });
        },
      },
    },
  };
  const inputs = {
    github,
    context: { repo: repository, serverUrl: 'https://example.test', runId: 42 },
    core: { info: () => {} },
    process: { env: { NETLIFY_AUTH_TOKEN_EXPIRES_AT: '2026-01-15', ...env } },
    Date: FixtureDate,
  };
  return {
    writes,
    run: () => runInNewContext('(async () => {\n' + script + '\n})()', inputs),
  };
}

test('updates only the issue with the exact marker on its first line and the Actions bot identity', async () => {
  const bot = trustedIssue(1).user;
  const trusted = trustedIssue(31, { body: marker + '\r\nReminder' });
  const { run, writes } = harness([
    trustedIssue(11, { user: { id: 123, login: 'fixture-user', type: 'User' } }),
    trustedIssue(12, { user: { ...bot, id: 123 } }),
    trustedIssue(13, { user: { ...bot, login: 'another-bot[bot]' } }),
    trustedIssue(14, { user: { ...bot, type: 'User' } }),
    trustedIssue(15, { user: { id: bot.id, login: bot.login } }),
    trustedIssue(16, { user: null }),
    trustedIssue(17, { user: undefined }),
    trustedIssue(18, { user: { ...bot, id: String(bot.id) } }),
    trustedIssue(19, { pull_request: {} }),
    trustedIssue(20, { body: 'Description ' + marker }),
    trustedIssue(21, { body: marker + ' extra text' }),
    trustedIssue(22, { body: null }),
    trustedIssue(23, { body: [marker] }),
    trustedIssue('24'),
    trustedIssue(25, { body: 'Documentation example\r\n' + marker + '\r\nMore details' }),
    trusted,
  ]);

  await run();

  assert.equal(writes.length, 1);
  const { body, ...write } = writes[0];
  assert.deepEqual(write, {
    method: 'update', ...repository, issue_number: trusted.number,
    title: 'Rotate Netlify auth token by 2026-01-15', state: 'open',
  });
  assert.equal(body.split('\n')[0], marker);
});

test('reports all conflicting trusted issues and makes zero writes', async () => {
  const issues = [trustedIssue(43), trustedIssue(27, { state: 'closed' }), trustedIssue(32)];
  for (const env of [{}, outsideWindow, { NETLIFY_AUTH_TOKEN_EXPIRES_AT: '' }]) {
    const { run, writes } = harness(issues, env);
    await assert.rejects(run, /Conflicting trusted Netlify token reminder issues: #27, #32, #43\. Keep the reminder marker/);
    assert.deepEqual(writes, []);
  }
});

test('creates a reminder in the warning window when there is no trusted issue', async () => {
  const { run, writes } = harness([
    trustedIssue(41, { user: { id: 123, login: 'fixture-user', type: 'User' } }),
  ]);

  await run();

  assert.equal(writes.length, 1);
  const { body, ...write } = writes[0];
  assert.deepEqual(write, {
    method: 'create', ...repository, title: 'Rotate Netlify auth token by 2026-01-15',
  });
  assert.equal(body.split('\n')[0], marker);
});

test('reopens the same trusted issue when a reminder is due', async () => {
  const { run, writes } = harness([trustedIssue(31, { state: 'closed' })]);

  await run();

  assert.equal(writes.length, 1);
  assert.equal(writes[0].method, 'update');
  assert.equal(writes[0].issue_number, 31);
  assert.equal(writes[0].state, 'open');
  assert.equal(Object.hasOwn(writes[0], 'state_reason'), false);
});

test('closes the trusted issue outside the warning window', async () => {
  const { run, writes } = harness([trustedIssue(31)], outsideWindow);

  await run();

  assert.equal(writes.length, 1);
  const { body, ...write } = writes[0];
  assert.deepEqual(write, {
    method: 'update', ...repository, issue_number: 31,
    title: 'Netlify auth token rotation is current', state: 'closed', state_reason: 'completed',
  });
  assert.equal(body.split('\n')[0], marker);
});

test('makes no writes outside the warning window without a trusted issue', async () => {
  const { run, writes } = harness([
    trustedIssue(41, { user: { id: 123, login: 'fixture-user', type: 'User' } }),
  ], outsideWindow);

  await run();

  assert.deepEqual(writes, []);
});

test('manual date and force inputs still open a reminder outside the warning window', async () => {
  const { run, writes } = harness([], { EXPIRATION_OVERRIDE: '2026-06-26', FORCE_ISSUE: 'true' });

  await run();

  assert.equal(writes.length, 1);
  assert.equal(writes[0].method, 'create');
  assert.equal(writes[0].title, 'Rotate Netlify auth token by 2026-06-26');
});

test('configuration warnings still reuse the trusted reminder issue', async () => {
  for (const [env, title, problem] of [
    [{ WARNING_DAYS: 'invalid,-1' }, 'Configure Netlify token reminder thresholds', /WARNING_DAYS/],
    [
      { NETLIFY_AUTH_TOKEN_EXPIRES_AT: '' },
      'Configure Netlify auth token expiration reminder',
      /missing or is not a valid/,
    ],
  ]) {
    const { run, writes } = harness([trustedIssue(31, { state: 'closed' })], env);

    await run();

    assert.equal(writes.length, 1);
    const { body, ...write } = writes[0];
    assert.deepEqual(write, {
      method: 'update', ...repository, issue_number: 31, title, state: 'open',
    });
    assert.equal(body.split('\n')[0], marker);
    assert.match(body, problem);
  }
});
