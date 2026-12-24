import { createHash } from 'node:crypto';
import { mkdir, open, readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const fields = ['id', 'revision', 'title', 'brief', 'acceptance', 'approved'];
const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
const digest = value => createHash('sha256').update(value).digest('hex');
class HandoffError extends Error {}

function validText(value, limit, multiline = false) {
  if (typeof value !== 'string' || !value.trim() || value.length > limit) return false;
  if (!multiline && /[\n\r\u2028\u2029]/u.test(value)) return false;
  return !/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/u.test(value);
}

// Always construct the wire payload here. Chat metadata, credentials and routing
// configuration must never flow from an input object into the request options.
export function plan(task) {
  if (!task || typeof task !== 'object' || Array.isArray(task) ||
      Object.keys(task).length !== fields.length || !fields.every(k => Object.hasOwn(task, k)) ||
      typeof task.id !== 'string' || !/^[A-Z][A-Z0-9]{0,15}-[1-9][0-9]{0,11}$/.test(task.id) ||
      !Number.isSafeInteger(task.revision) || task.revision < 1 ||
      !validText(task.title, 160) || !validText(task.brief, 4000, true) ||
      !Array.isArray(task.acceptance) || task.acceptance.length < 1 ||
      task.acceptance.length > 12 || !task.acceptance.every(s => validText(s, 500)) ||
      typeof task.approved !== 'boolean') {
    throw new HandoffError('Invalid handoff. Check the six required fields in docs/paperclip.md.');
  }
  return {
    title: `[${task.id}] ${task.title}`,
    description: [
      `OpenTeamLoop ${task.id} revision ${task.revision}`,
      task.brief,
      'Acceptance criteria\n' + task.acceptance.map(s => '- ' + s).join('\n'),
    ].join('\n\n'),
    status: 'backlog',
  };
}

function configuration(env) {
  const { PAPERCLIP_BASE_URL: base, PAPERCLIP_COMPANY_ID: company, PAPERCLIP_API_KEY: token } = env;
  let endpoint;
  try { endpoint = new URL(base); } catch { /* Use a fixed error. Invalid URLs may contain secrets. */ }
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(endpoint?.hostname);
  if (!endpoint || (base !== endpoint.origin && base !== endpoint.origin + '/') ||
      !(endpoint.protocol === 'https:' || (endpoint.protocol === 'http:' && loopback)) ||
      typeof company !== 'string' || !uuid.test(company) ||
      typeof token !== 'string' || !/^[\x21-\x7e]{1,4096}$/.test(token)) {
    throw new HandoffError('Invalid Paperclip configuration. Check the trusted origin, company UUID and API key.');
  }
  return {
    url: `${endpoint.origin}/api/companies/${company.toLowerCase()}/issues`,
    token,
  };
}

// One durable reservation per destination and logical task, across revisions.
// A crash between writing and sending requires manual reconciliation too.
async function reserve(directory, name) {
  try {
    await mkdir(directory, { recursive: true, mode: 0o700 });
    return await open(join(directory, name), 'wx', 0o600);
  } catch (error) {
    if (error.code === 'EEXIST') {
      throw new HandoffError(`Already reserved. Reconcile ${name} with Paperclip before taking any further action.`);
    }
    throw new HandoffError('Cannot reserve a local receipt. No request sent.');
  }
}

async function record(file, event) {
  await file.writeFile(JSON.stringify({ at: new Date().toISOString(), ...event }) + '\n');
  await file.sync();
}

export async function handoff(task, {
  apply = false,
  env = process.env,
  directory = join(homedir(), '.openteamloop', 'paperclip'),
  request = globalThis.fetch,
} = {}) {
  const issue = plan(task);
  if (apply !== true) return { mode: 'dry-run', approved: task.approved, issue };
  if (!task.approved) throw new HandoffError('Approval required. No request sent.');
  const { url, token } = configuration(env);
  const body = JSON.stringify(issue);
  const receipt = digest(url + '\n' + task.id) + '.jsonl';
  const file = await reserve(directory, receipt);
  try {
    await record(file, { state: 'reserved', id: task.id, revision: task.revision, bodyHash: digest(body) });
    const response = await request(url, {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(15_000),
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body,
    });
    if (!response.ok) throw new Error();
    const result = await response.json();
    if (typeof result?.id !== 'string' || !uuid.test(result.id)) throw new Error();
    await record(file, { state: 'created', issueId: result.id });
    return { mode: 'applied', issueId: result.id, receipt };
  } catch {
    // Never echo an API response, raw transport error, request headers or token.
    throw new HandoffError(`Outcome uncertain. Reconcile ${receipt} with Paperclip manually. Do not retry.`);
  } finally {
    await file.close();
  }
}

async function main(args) {
  const files = args.filter(arg => !arg.startsWith('-'));
  const apply = args.includes('--apply');
  if (files.length !== 1 || args.length !== (apply ? 2 : 1)) {
    throw new HandoffError('Usage: node src/paperclip.mjs FILE.json [--apply]');
  }
  let task;
  try {
    const bytes = await readFile(files[0]);
    if (bytes.length > 65536) throw new Error();
    task = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch {
    throw new HandoffError('Expected a readable UTF-8 JSON file of at most 64 KiB.');
  }
  const output = JSON.stringify(await handoff(task, { apply }), null, 2);
  const key = process.env.PAPERCLIP_API_KEY;
  if (key && output.includes(key)) throw new HandoffError('Output suppressed. Check the input for secrets.');
  console.log(output);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch(error => {
    console.error(error instanceof HandoffError ? error.message : 'Handoff failed. Check local receipts before retrying.');
    process.exitCode = 1;
  });
}
