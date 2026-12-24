import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { claim, dueDay, windowFor } from '../src/clock.mjs';

test('today and week use the team calendar across a year boundary', () => {
  const now = new Date('2024-12-31T16:02:03.456Z');
  const today = windowFor('today', now);
  assert.equal(today.since.toISOString(), '2024-12-31T16:00:00.000Z');
  assert.deepEqual(today.until, now);
  assert.match(today.label, /2025-01-01/);
  const week = windowFor('week', now);
  assert.equal(week.since.toISOString(), '2024-12-25T16:00:00.000Z');
  assert.deepEqual(week.until, now);
  assert.match(week.label, /2024-12-26.*2025-01-01/);
  assert.throws(() => windowFor('unknown', now), RangeError);
  assert.throws(() => windowFor('today', now, 'Invalid/Zone'), RangeError);
});

test('yesterday spans the entire local day even when DST changes', () => {
  const zone = 'America/New_York';
  const spring = windowFor('yesterday', new Date('2025-03-10T16:00Z'), zone);
  assert.equal(spring.since.toISOString(), '2025-03-09T05:00:00.000Z');
  assert.equal(spring.until.toISOString(), '2025-03-10T04:00:00.000Z');
  assert.match(spring.label, /2025-03-09/);
  const fall = windowFor('yesterday', new Date('2025-11-03T16:00Z'), zone);
  assert.equal(fall.until - fall.since, 25 * 3600000);
  const skippedMidnight = windowFor('today', new Date('2018-11-04T12:00Z'), 'America/Sao_Paulo');
  assert.equal(skippedMidnight.since.toISOString(), '2018-11-04T03:00:00.000Z');
});

test('schedule catches up after downtime, stays on one key through a repeated hour and resets at midnight', () => {
  const due = now => dueDay(new Date(now), 'Asia/Shanghai', '09:30');
  assert.equal(due('2024-02-29T01:29:59Z'), null);
  assert.equal(due('2024-02-29T01:30:00Z'), '2024-02-29');
  assert.equal(due('2024-02-29T15:59:59Z'), '2024-02-29');
  assert.equal(due('2024-02-29T16:00:00Z'), null);
  assert.equal(dueDay(new Date('2024-02-29T16:00Z'), 'Asia/Shanghai', '00:00'), '2024-03-01');
  for (const hour of ['05', '06']) {
    assert.equal(dueDay(new Date(`2025-11-02T${hour}:30Z`), 'America/New_York', '01:30'), '2025-11-02');
  }
  for (const invalid of ['9:01', '24:00', '12:60', '', null]) {
    assert.throws(() => dueDay(new Date(), 'UTC', invalid), RangeError);
  }
});

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'otl-clock-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

test('concurrent claims and renewals admit exactly one winner and keep keys private', async t => {
  const directory = await fixture(t);
  const key = '../中文/🚀/private-message-id';
  const race = async now => {
    const results = await Promise.all(Array.from({ length: 32 }, () => claim(directory, key, { now, ttlMs: 50 })));
    return results.filter(Boolean).length;
  };
  assert.equal(await race(100), 1);
  assert.equal(await race(149), 0);
  assert.equal(await race(150), 1);
  assert.equal(await claim(directory, key + '2', { now: 151 }), true);
  const names = await readdir(directory);
  assert.equal(names.length, 2);
  for (const name of names) assert.match(name, /^claim-[a-f0-9]{64}$/);
});

test('claims survive process restarts and daily cleanup only removes expired records', async t => {
  const directory = await fixture(t);
  const moduleUrl = new URL('../src/clock.mjs', import.meta.url);
  const source = `import { claim } from ${JSON.stringify(moduleUrl)};
    console.log(await claim(process.argv[1], 'daily', { now: 100 }));`;
  const run = async () => (await promisify(execFile)(process.execPath,
    ['--input-type=module', '-e', source, directory])).stdout.trim();
  assert.deepEqual((await Promise.all([run(), run(), run()])).sort(), ['false', 'false', 'true']);
  assert.equal(await run(), 'false');
  await writeFile(join(directory, 'unrelated'), '');
  await claim(directory, 'short', { now: 100, ttlMs: 5 });
  assert.equal(await claim(directory, 'daily', { now: 86400000 }), false);
  const remaining = await readdir(directory);
  assert.equal(remaining.length, 2);
  assert.ok(remaining.includes('unrelated'));
  assert.equal(await claim(directory, 'daily', { now: 100 + 8 * 86400000 }), true);
  await assert.rejects(claim(directory, '', { now: 10 }), TypeError);
  await assert.rejects(claim(directory, 'bad', { ttlMs: 0 }), RangeError);
});
