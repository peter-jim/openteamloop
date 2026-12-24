import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { analyze } from '../src/agents.mjs';

const input = JSON.parse(readFileSync(new URL('../examples/evidence.json', import.meta.url)));
const env = {
  TEAMLOOP_ENDPOINT: 'https://model.invalid/v1/chat/completions',
  TEAMLOOP_MODEL: 'mock',
  TEAMLOOP_API_KEY: 'fixture-credential',
};
const final = {
  proposal: { text: 'Ask the owner to confirm the return window.', refs: ['REQ-1', 'OBS-1', 'OBS-2'] },
  conflicts: [{ text: '30 days on the list vs 14 days on details.', refs: ['OBS-1', 'OBS-2'] }],
  blockers: [{ text: 'No approved policy duration.', refs: ['REQ-1'] }],
};
function answer(content, finish_reason = 'stop') {
  return Response.json({ choices: [{ finish_reason, message: { content: JSON.stringify(content) } }] });
}
function mock(data) {
  if (data.role === 'reviewer') return structuredClone(final);
  return { findings: data.sources.map(s => ({ id: s.id, quote: s.text, claim: s.text })) };
}
function unpack(options) {
  return JSON.parse(JSON.parse(options.body).messages[1].content);
}
function simulate(reply, settings = env) {
  return analyze(input, { run: true, env: settings, request: async (_, options) => reply(unpack(options)) });
}

test('CLI preview is offline and does not print source text', () => {
  const cwd = fileURLToPath(new URL('../', import.meta.url));
  const result = spawnSync(process.execPath, ['src/agents.mjs', 'examples/evidence.json'], { cwd, env: {}, encoding: 'utf8' });
  assert.equal(result.status, 0);
  const plan = JSON.parse(result.stdout);
  assert.equal(plan.mode, 'dry-run');
  assert.equal(plan.requests, 0);
  assert.equal(plan.task, 'LOOP-17');
  assert.equal(plan.limits.totalRequestedOutputTokens, 1800);
  assert.ok(!result.stdout.includes('MOCK-42'));
  const bad = spawnSync(process.execPath, ['src/agents.mjs', 'examples/evidence.json', '--send'], { cwd, env: {}, encoding: 'utf8' });
  assert.notEqual(bad.status, 0);
});

test('runs two isolated extractions concurrently, then a single read-only review', async () => {
  const pending = [];
  const calls = [];
  const request = async (url, options) => {
    assert.equal(url.href, env.TEAMLOOP_ENDPOINT);
    assert.equal(options.redirect, 'error');
    assert.equal(options.headers.Authorization, 'Bearer ' + env.TEAMLOOP_API_KEY);
    assert.ok(options.signal instanceof AbortSignal);
    const body = JSON.parse(options.body);
    assert.equal(body.max_tokens, 600);
    assert.ok(!body.tools);
    assert.ok(!options.body.includes(env.TEAMLOOP_API_KEY));
    const data = unpack(options);
    calls.push(data.role);
    if (data.role === 'reviewer') {
      assert.deepEqual(data.facts.map(f => f.id), ['REQ-1', 'OBS-1', 'OBS-2']);
      return answer(mock(data));
    }
    assert.deepEqual(data.sources, input.evidence.filter(e => e.kind === data.role));
    return new Promise(resolve => pending.push(() => resolve(answer(mock(data)))));
  };
  const work = analyze(input, { run: true, env, request });
  assert.deepEqual(calls, ['product', 'engineering']);
  pending[1]();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls.length, 2);
  pending[0]();
  const result = await work;
  assert.deepEqual(calls, ['product', 'engineering', 'reviewer']);
  assert.deepEqual(result.proposal, final.proposal);
  assert.deepEqual(result.conflicts, final.conflicts);
  assert.deepEqual(result.blockers, final.blockers);
  assert.equal(result.requests, 3);
  assert.equal(result.humanReviewRequired, true);
  assert.deepEqual(result.actions, []);
});

test('rejects unreviewed, unscoped, duplicate and sensitive inputs before network access', async () => {
  let calls = 0;
  for (const mutate of [
    x => x.reviewedForSharing = false,
    x => x.extra = true,
    x => x.evidence[0].url = 'hidden',
    x => x.evidence[0].text = 'token=do-not-log',
    x => x.evidence[0].text = 'a'.repeat(501),
    x => x.evidence[1].id = 'REQ-1',
    x => x.evidence[0].kind = 'engineering',
    x => x.evidence[0].text = env.TEAMLOOP_API_KEY,
  ]) {
    const copy = structuredClone(input);
    mutate(copy);
    await assert.rejects(analyze(copy, { run: true, env, request: () => ++calls }));
  }
  assert.equal(calls, 0);
});

test('requires explicit configuration, blocks insecure endpoints, and allows local HTTP', async () => {
  let calls = 0;
  for (const bad of [
    {}, { ...env, TEAMLOOP_API_KEY: '' }, { ...env, TEAMLOOP_MODEL: '' },
    ...['http://model.invalid/v1/chat/completions', 'https://user@model.invalid/chat/completions',
      'https://model.invalid/chat/completions?key=xyz', 'https://model.invalid/chat',
      'http://localhost.example/chat/completions'].map(endpoint => ({ ...env, TEAMLOOP_ENDPOINT: endpoint })),
  ]) {
    await assert.rejects(simulate(() => ++calls, bad));
  }
  assert.equal(calls, 0);
  const local = { TEAMLOOP_ENDPOINT: 'http://127.0.0.1:8080/v1/chat/completions', TEAMLOOP_MODEL: 'mock' };
  assert.equal((await simulate(data => answer(mock(data)), local)).requests, 3);
});

test('failed extraction prevents review and does not expose provider text or credentials', async () => {
  for (const fail of [
    () => { throw new Error(env.TEAMLOOP_API_KEY); },
    () => new Response('private provider details', { status: 500 }),
    () => new Response(null, { status: 302 }),
    () => new Response('a'.repeat(32769)),
    () => answer({}, 'length'),
    () => answer({ findings: [] }),
    () => answer({ findings: [{ id: 'REQ-1', quote: 'forged', claim: 'unknown' }] }),
  ]) {
    const calls = [];
    await assert.rejects(simulate(data => {
      calls.push(data.role);
      return data.role === 'product' ? fail() : answer(mock(data));
    }), { message: 'Extraction failed. No review started.' });
    assert.deepEqual(calls, ['product', 'engineering']);
  }
});

test('reviewer cannot approve, cite nonexistent evidence, or leak a credential', async () => {
  for (const mutate of [
    x => x.approved = true,
    x => x.proposal.refs = ['OBS-1', 'OBS-2'],
    x => x.conflicts[0].refs = ['OBS-1', 'OBS-1'],
    x => x.blockers[0].refs = ['MISSING'],
    x => x.proposal.text = env.TEAMLOOP_API_KEY,
  ]) {
    await assert.rejects(simulate(data => {
      const proposal = mock(data);
      if (data.role === 'reviewer') mutate(proposal);
      return answer(proposal);
    }), error => !error.message.includes(env.TEAMLOOP_API_KEY));
  }
});
