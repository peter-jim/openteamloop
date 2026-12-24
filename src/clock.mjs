import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readdir, rename, rm, rmdir, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

const dayMs = 86400000;

function localClock(timeZone) {
  const format = new Intl.DateTimeFormat('en-US', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  });
  return instant => {
    const parts = Object.fromEntries(format.formatToParts(instant).map(p => [p.type, p.value]));
    return { date: `${parts.year}-${parts.month}-${parts.day}`, time: `${parts.hour}:${parts.minute}` };
  };
}

// Find the first instant of a calendar date, including zones that skip midnight.
function dayStart(clock, date) {
  const utc = Date.parse(date);
  let lo = utc - dayMs;
  let hi = utc + dayMs;
  while (hi - lo > 1) {
    const mid = Math.floor((lo + hi) / 2);
    if (clock(mid).date < date) lo = mid;
    else hi = mid;
  }
  return new Date(hi);
}

export function windowFor(command, now = new Date(), timeZone = 'Asia/Shanghai') {
  const clock = localClock(timeZone);
  const today = clock(now).date;
  const daysAgo = n => new Date(Date.parse(today) - n * dayMs).toISOString().slice(0, 10);
  if (command === 'yesterday') {
    const date = daysAgo(1);
    return { since: dayStart(clock, date), until: dayStart(clock, today), label: `昨天 · ${date}` };
  }
  if (command === 'week') {
    const date = daysAgo(6);
    return { since: dayStart(clock, date), until: new Date(now), label: `近 7 天 · ${date} 至 ${today}` };
  }
  if (command !== 'today') throw new RangeError('Unknown report window.');
  return { since: dayStart(clock, today), until: new Date(now), label: `今天 · ${today}` };
}

export function dueDay(now, timeZone, dailyAt) {
  if (typeof dailyAt !== 'string' || !/^([01]\d|2[0-3]):[0-5]\d$/.test(dailyAt)) {
    throw new RangeError('Expected daily time in HH:MM format.');
  }
  const { date, time } = localClock(timeZone)(now);
  return time >= dailyAt ? date : null;
}

async function isActive(path, now) {
  try {
    const [marker] = await readdir(path);
    if (!marker) return false;
    const match = /^(\d+)-[a-f0-9-]{36}$/.exec(marker);
    if (!match || Number(match[1]) > now) return true;
    // A late cleaner can only remove the exact generation it inspected.
    await unlink(join(path, marker));
    await rmdir(path);
  } catch (error) {
    if (error.code === 'ENOTEMPTY' || error.code === 'EEXIST') return true;
    if (error.code !== 'ENOENT') throw error;
  }
  return false;
}

let lastSweep;
async function sweep(directory, now) {
  const day = Math.floor(now / dayMs);
  if (lastSweep?.directory === directory && lastSweep.day === day) return;
  lastSweep = { directory, day };
  for (const name of await readdir(directory)) {
    if (/^claim-[a-f0-9]{64}$/.test(name)) await isActive(join(directory, name), now);
  }
}

// A read before expensive work is advisory. Only claim() can authorize a send.
export async function isClaimed(directory, key, now) {
  return isActive(join(directory, 'claim-' + createHash('sha256').update(key).digest('hex')), now);
}

// On a local POSIX volume, rename cannot replace a nonempty directory.
// Publish a complete marker in one step so a crash cannot leave a held lock.
export async function claim(directory, key, { now = Date.now(), ttlMs = 8 * dayMs } = {}) {
  if (typeof key !== 'string' || !key || !key.isWellFormed()) throw new TypeError('Invalid claim key.');
  if (!Number.isSafeInteger(now) || now < 0 || !Number.isSafeInteger(ttlMs)
      || ttlMs <= 0 || !Number.isSafeInteger(now + ttlMs)) throw new RangeError('Invalid claim lifetime.');
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await sweep(directory, now);
  const path = join(directory, 'claim-' + createHash('sha256').update(key).digest('hex'));
  if (await isActive(path, now)) return false;
  const pending = await mkdtemp(join(directory, '.pending-'));
  try {
    await writeFile(join(pending, `${now + ttlMs}-${randomUUID()}`), '', { mode: 0o600 });
    await rename(pending, path);
    return true;
  } catch (error) {
    await rm(pending, { recursive: true, force: true });
    if (error.code === 'EEXIST' || error.code === 'ENOTEMPTY') return false;
    throw error;
  }
}
