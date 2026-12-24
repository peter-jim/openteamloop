import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { handoff, plan } from '../src/paperclip.mjs';

const task = {
  id: 'LOOP-17', revision: 1, title: 'Check labels', brief: 'Compare the two views.',
  acceptance: ['List the differences.'], approved: true,
};
const env = {
  PAPERCLIP_BASE_URL: 'https://paperclip.example.invalid',
  PAPERCLIP_COMPANY_ID: '11111111-1111-4111-8111-111111111111',
  PAPERCLIP_API_KEY: 'fake-test-value',
};
const issueId = '22222222-2222-4222-8222-222222222222';

async function setup(t) {
  const directory = await mkdtemp(join(tmpdir(), 'openteamloop-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const request = t.mock.fn(async () => Response.json({ id: issueId }, { status: 201 }));
  return { directory, env, request };
}

test('dry-run needs no credentials, performs no I/O and previews the exact payload', async t => {
  const options = await setup(t);
  const preview = await handoff(task, { ...options, env: {} });
  assert.equal(preview.mode, 'dry-run');
  assert.deepEqual(preview.issue, {
    title: '[LOOP-17] Check labels',
    description: 'OpenTeamLoop LOOP-17 revision 1\n\nCompare the two views.\n\nAcceptance criteria\n- List the differences.',
    status: 'backlog',
  });
  assert.equal((await handoff({ ...task, approved: false }, options)).approved, false);
  assert.equal(options.request.mock.callCount(), 0);
  assert.deepEqual(await readdir(options.directory), []);
});

test('rejects unknown fields, malformed tasks and unapproved writes before reserving', async t => {
  const options = await setup(t);
  for (const change of [
    { extra: false }, { assigneeAgentId: issueId }, { url: env.PAPERCLIP_BASE_URL },
    { id: '../17' }, { revision: 0 }, { approved: 'yes' }, { title: 'a\nb' },
    { brief: ' ' }, { acceptance: [false] }, { acceptance: [] },
  ]) assert.throws(() => plan({ ...task, ...change }), /Invalid handoff/);
  await assert.rejects(handoff({ ...task, approved: false }, { ...options, apply: true }), /Approval/);
  assert.equal(options.request.mock.callCount(), 0);
  assert.deepEqual(await readdir(options.directory), []);
});

test('apply only accepts a trusted origin, company UUID and clean bearer token', async t => {
  const options = await setup(t);
  for (const config of [
    {}, { ...env, PAPERCLIP_COMPANY_ID: '../other' }, { ...env, PAPERCLIP_API_KEY: 'a\nb' },
    ...['http://example.invalid', 'https://x:y@example.invalid', 'https://example.invalid/a',
      'https://example.invalid?query', 'https://example.invalid#fragment']
      .map(PAPERCLIP_BASE_URL => ({ ...env, PAPERCLIP_BASE_URL })),
  ]) {
    await assert.rejects(handoff(task, { ...options, env: config, apply: true }), /configuration/);
  }
  assert.equal(options.request.mock.callCount(), 0);
  assert.deepEqual(await readdir(options.directory), []);
});

test('exclusive reservation blocks races and later revisions, no key or brief in receipt', async t => {
  const options = { ...await setup(t), apply: true };
  const results = await Promise.allSettled([handoff(task, options), handoff(task, options)]);
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
  const created = results.find(r => r.status === 'fulfilled').value;
  assert.equal(created.issueId, issueId);
  const [url, init] = options.request.mock.calls[0].arguments;
  assert.equal(url, `${env.PAPERCLIP_BASE_URL}/api/companies/${env.PAPERCLIP_COMPANY_ID}/issues`);
  assert.equal(init.method, 'POST');
  assert.equal(init.redirect, 'error');
  assert.equal(init.headers.Authorization, 'Bearer ' + env.PAPERCLIP_API_KEY);
  assert.deepEqual(JSON.parse(init.body), plan(task));
  const content = await readFile(join(options.directory, created.receipt), 'utf8');
  assert.deepEqual(content.trim().split('\n').map(line => JSON.parse(line).state), ['reserved', 'created']);
  for (const secret of [env.PAPERCLIP_API_KEY, task.brief]) assert.ok(!content.includes(secret));
  await assert.rejects(handoff({ ...task, revision: 2 }, options), /Already reserved/);
  assert.equal(options.request.mock.callCount(), 1);
});

test('transport, HTTP and invalid success responses leave a reservation and redact errors', async t => {
  for (const mock of [
    async () => { throw new Error(env.PAPERCLIP_API_KEY); },
    async () => new Response(env.PAPERCLIP_API_KEY, { status: 502 }),
    async () => Response.redirect('https://other.example.invalid'),
    async () => Response.json({ id: env.PAPERCLIP_API_KEY }),
  ]) {
    const options = { ...await setup(t), apply: true, request: t.mock.fn(mock) };
    await assert.rejects(handoff(task, options), error =>
      /Outcome uncertain/.test(error.message) && !error.message.includes(env.PAPERCLIP_API_KEY));
    await assert.rejects(handoff(task, options), /Already reserved/);
    assert.equal(options.request.mock.callCount(), 1);
  }
});
