// Normalize a complete local batch. No persistent state, transport, or execution.
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';

const maxBytes = 1024 * 1024;
const channels = ['wechat', 'lark', 'slack', 'meet', 'github'];
const roles = ['product', 'engineering'];
const validTask = value => typeof value === 'string' && /^LOOP-[1-9]\d{0,7}$/.test(value);
const validId = value => typeof value === 'string' && /^[A-Za-z0-9_.:-]{1,96}$/.test(value);

class InboxError extends Error {}
function check(ok, message = 'Invalid normalized event.') {
  if (!ok) throw new InboxError(message);
}

function parseEvent(event) {
  check(event && typeof event === 'object' && !Array.isArray(event));
  const { channel, tenant, messageId, task, kind, visibility, text } = event;
  check(channels.includes(channel) && validId(tenant) && validId(messageId) && validTask(task));
  const base = { channel, tenant, messageId, task };
  if (Object.hasOwn(event, 'withdraws')) {
    check(Object.keys(event).length === 5 && validId(event.withdraws));
    return { ...base, withdraws: event.withdraws };
  }
  check(roles.includes(kind) && ['private', 'shareable'].includes(visibility));
  check(typeof text === 'string' && text.trim() && text.length <= 500 && text.isWellFormed());
  const item = { ...base, kind, visibility, text };
  if (Object.hasOwn(event, 'supersedes')) {
    check(validId(event.supersedes));
    item.supersedes = event.supersedes;
  }
  check(Object.keys(event).length === Object.keys(item).length);
  return item;
}

const key = (item, id = item.messageId) => JSON.stringify([item.channel, item.tenant, id]);

export function mergeInbox(events) {
  check(Array.isArray(events) && events.length <= 2000, 'Expected an array of up to 2000 events.');
  const unique = new Map();
  for (const event of events) {
    const item = parseEvent(event);
    const id = key(item);
    // parseEvent rebuilds fields in canonical order before equality checks.
    check(!unique.has(id) || JSON.stringify(unique.get(id)) === JSON.stringify(item),
      'Conflicting payloads for one event ID.');
    unique.set(id, item);
  }

  // Link revisions only after deduplication so arrival order cannot resurrect old text.
  const next = new Map();
  const roots = [];
  for (const item of unique.values()) {
    const prior = item.supersedes ?? item.withdraws;
    if (!prior) {
      roots.push(item);
      continue;
    }
    const parent = unique.get(key(item, prior));
    check(parent && parent.task === item.task && !parent.withdraws
      && (item.withdraws || item.kind === parent.kind), 'Invalid revision target.');
    check(!next.has(parent), 'Ambiguous revision history.');
    next.set(parent, item);
  }

  const grouped = new Map();
  let visited = 0;
  for (const root of roots) {
    let item = root;
    let restricted = false;
    while (item) {
      visited++;
      restricted ||= item.visibility === 'private';
      if (!next.has(item)) break;
      item = next.get(item);
    }
    if (restricted || item.withdraws) continue;
    if (!grouped.has(item.task)) grouped.set(item.task, []);
    grouped.get(item.task).push(item);
  }
  check(visited === unique.size, 'Cyclic revision history.');

  const tasks = [...grouped.keys()].sort().map(task => {
    const counts = { product: 0, engineering: 0 };
    const active = grouped.get(task).sort((a, b) => key(a) < key(b) ? -1 : 1);
    const evidence = active.map(({ channel, kind, text }) => {
      const id = (kind === 'product' ? 'REQ-' : 'OBS-') + ++counts[kind];
      return { id, channel, kind, text };
    });
    return { task, evidence };
  });
  return { mode: 'preview', writeAuthorized: false, actions: [], tasks };
}

export function exportEvidence(events, task) {
  check(validTask(task), 'Expected a LOOP task ID.');
  const selected = mergeInbox(events).tasks.find(entry => entry.task === task);
  check(selected, 'No shareable evidence for this task.');
  const evidence = selected.evidence.map(({ id, kind, text }) => ({ id, kind, text }));
  for (const kind of roles) {
    const count = evidence.filter(item => item.kind === kind).length;
    check(count >= 1 && count <= 4, 'Export requires 1 to 4 entries of each kind.');
  }
  // Match the proposal CLI's input contract without importing or invoking it.
  for (const { text } of evidence) {
    check(!/[\x00-\x1f\x7f]|@|:\/\/|(?:api[_ -]?key|password|token)\s*[:=]|bearer\s+|\bsk-[\w-]{10,}|BEGIN .*PRIVATE KEY|\x60{3}/i.test(text),
      'Remove sensitive or unsupported content before export.');
  }
  return { task, reviewedForSharing: false, evidence };
}

async function readEvents(file) {
  const handle = await open(file, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const stat = await handle.stat();
    check(stat.isFile() && stat.size <= maxBytes, 'Expected a regular JSON file up to 1 MiB.');
    const buffer = Buffer.alloc(maxBytes + 1);
    let length = 0;
    while (length < buffer.length) {
      const { bytesRead } = await handle.read(buffer, length, buffer.length - length, null);
      if (!bytesRead) break;
      length += bytesRead;
    }
    check(length <= maxBytes, 'Input too large.');
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, length)));
  } finally {
    await handle.close();
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try {
    const args = process.argv.slice(2);
    check((args.length === 1 || (args.length === 3 && args[1] === '--evidence' && validTask(args[2])))
      && !args[0].startsWith('-'), 'Usage: node src/inbox.mjs FILE.json [--evidence LOOP-17]');
    const events = await readEvents(args[0]);
    const result = args.length === 1 ? mergeInbox(events) : exportEvidence(events, args[2]);
    console.log(JSON.stringify(result, null, 2));
  } catch (error) {
    console.error(error instanceof InboxError ? error.message : 'Cannot read valid UTF-8 JSON input.');
    process.exitCode = 1;
  }
}
