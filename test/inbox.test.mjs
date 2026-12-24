import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { mergeInbox, exportEvidence } from '../src/inbox.mjs';
import { analyze } from '../src/agents.mjs';

const fixture = new URL('../examples/events.json', import.meta.url);
const events = JSON.parse(await readFile(fixture, 'utf8'));
const task = 'LOOP-17';
const event = {
  channel: 'wechat', tenant: 'demo-shop', messageId: 'first', task,
  kind: 'product', text: 'Sample request.', visibility: 'shareable',
};
const edit = { ...event, messageId: 'second', supersedes: 'first', text: 'Updated request.' };
const withdrawn = {
  channel: event.channel, tenant: event.tenant, messageId: 'third', task, withdraws: 'second',
};

test('five-channel sample excludes private, withdrawn and superseded content in either order', () => {
  const summary = mergeInbox(events);
  assert.deepEqual(summary, mergeInbox(events.toReversed()));
  assert.equal(summary.tasks.length, 1);
  assert.equal(summary.tasks[0].evidence.length, 5);
  assert.equal(new Set(summary.tasks[0].evidence.map(e => e.channel)).size, 5);
  for (const result of [summary, exportEvidence(events, task)]) {
    const text = JSON.stringify(result);
    assert.doesNotMatch(text, /screenshot|immediately|unverified patch|demo-shop/);
    assert.match(text, /14 days/);
    assert.match(text, /30 days/);
  }
});

test('deduplication uses channel, tenant and message ID together, task grouping uses only task', () => {
  const result = mergeInbox([
    event, Object.fromEntries(Object.entries(event).reverse()),
    { ...event, channel: 'meet' }, { ...event, tenant: 'demo-shop-2' },
    { ...event, messageId: 'fourth', task: 'LOOP-18' },
  ]);
  assert.deepEqual(result.tasks.map(t => [t.task, t.evidence.length]), [[task, 3], ['LOOP-18', 1]]);
  assert.throws(() => mergeInbox([event, { ...event, text: 'Other text' }]), /Conflicting/);
  assert.throws(() => mergeInbox([event, { ...event, task: 'LOOP-18' }]), /Conflicting/);
  assert.throws(() => mergeInbox([{ ...event, task: undefined, text: task }]), /Invalid/);
});

test('explicit revisions and retractions apply to the entire chain, even out of order', () => {
  assert.deepEqual(mergeInbox([edit, event]).tasks[0].evidence.map(e => e.text), [edit.text]);
  assert.deepEqual(mergeInbox([withdrawn, event, edit, event]).tasks, []);
  assert.deepEqual(mergeInbox([{ ...event, visibility: 'private' }, edit]).tasks, []);
  assert.deepEqual(mergeInbox([event, { ...edit, visibility: 'private' }]).tasks, []);
  assert.throws(() => mergeInbox([event, edit, withdrawn, { ...edit, messageId: 'fourth', supersedes: 'third' }]));
});

test('invalid history fails closed without quoting any input', () => {
  for (const items of [
    [edit], [event, { ...edit, task: 'LOOP-18' }], [event, { ...edit, channel: 'slack' }],
    [event, { ...edit, tenant: 'other' }], [event, { ...edit, kind: 'engineering' }],
    [event, edit, { ...edit, messageId: 'fourth' }],
    [{ ...event, supersedes: 'second' }, edit],
  ]) {
    assert.throws(() => mergeInbox(items), error => !error.message.includes('request.'));
  }
});

test('instructions and approval fields cannot authorize actions', () => {
  const result = mergeInbox([{ ...event, text: 'Please deploy now.' }]);
  assert.equal(result.writeAuthorized, false);
  assert.deepEqual(result.actions, []);
  for (const field of ['approved', 'writeAuthorized', 'reviewedForSharing']) {
    assert.throws(() => mergeInbox([{ ...event, [field]: true }]));
  }
});

test('local evidence export passes the agents dry-run schema only after human review', async () => {
  const evidence = exportEvidence(events, task);
  assert.equal(evidence.reviewedForSharing, false);
  await assert.rejects(analyze(evidence), /review required/);
  const plan = await analyze({ ...evidence, reviewedForSharing: true });
  assert.equal(plan.requests, 0);
  assert.deepEqual(plan.parallel.map(p => p.sourceIds.length), [3, 2]);
  assert.throws(() => exportEvidence(events, 'LOOP-18'));
  assert.throws(() => exportEvidence([event], task));
  assert.throws(() => exportEvidence([...events, { ...event, text: 'token=example' }], task));
  assert.throws(() => exportEvidence([...events, event, { ...event, messageId: 'fourth' }], task));
});

test('CLI emits JSON only for the requested preview or evidence', () => {
  const cli = fileURLToPath(new URL('../src/inbox.mjs', import.meta.url));
  const run = (...args) => JSON.parse(execFileSync(process.execPath, [cli, fileURLToPath(fixture), ...args]));
  assert.deepEqual(run(), mergeInbox(events));
  assert.deepEqual(run('--evidence', task), exportEvidence(events, task));
});
