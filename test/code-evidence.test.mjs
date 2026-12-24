import test from 'node:test';
import assert from 'node:assert/strict';
import { collectPatches } from '../src/code-evidence.mjs';

const repo = 'demo-shop/catalog';
const sha = 'a'.repeat(40);
const item = { sha, author: 'local-name', title: 'Fallback title' };
const next = { sha: 'b'.repeat(40) };
const file = {
  filename: 'src/card.js', status: 'modified', additions: 1, deletions: 1,
  patch: '@@ -1,2 +1,2 @@\n context text\n-return 14;\n+return 30;',
};
const data = {
  sha, author: { login: 'writer' }, commit: { message: 'Update return display\nPrivate body' },
  html_url: 'https://invalid.example/other', files: [file],
};

test('fixed-origin GET, unique SHA, GitHub identity and only added/deleted lines', async () => {
  const calls = [];
  const report = await collectPatches(repo, [item, item, { sha: sha.toUpperCase() }], {
    token: 'mock-credential',
    fetchImpl: async (url, init) => { calls.push({ url, init }); return Response.json(data); },
  });
  assert.equal(calls.length, 1);
  const { url, init } = calls[0];
  assert.equal(url, 'https://api.github.com/repos/demo-shop/catalog/commits/' + sha);
  assert.equal(init.method, 'GET');
  assert.equal(init.redirect, 'error');
  assert.equal(init.headers.Authorization, 'Bearer mock-credential');
  assert.ok(init.signal instanceof AbortSignal);
  assert.deepEqual(report, { repo, gaps: [], changes: [{
    sha, author: 'writer', title: 'Update return display', url: 'https://github.com/demo-shop/catalog/commit/' + sha,
    files: [{ path: file.filename, status: 'modified', additions: 1, deletions: 1, patch: '-return 14;\n+return 30;' }],
  }] });
});

test('omit private paths, redact sensitive titles and do not expose content from unsafe or generated files', async () => {
  const token = 'fictional-credential';
  const unsafe = ['.env.local', '.ssh/id_rsa', 'config/secrets.js', '../bad.js', '/tmp/bad.js', 'pass.pem'];
  const metadataOnly = ['lib/icon.png', 'package-lock.json', 'dist/app.js', 'src/test.min.js', 'generated/app.ts'];
  const files = [
    ...unsafe.concat(metadataOnly).map(filename => ({ ...file, filename, patch: '+forbidden' })),
    ...['+Bearer forbidden', '+key = "ghp_forbidden"', '+other@example.invalid', '+password = "forbidden"',
      '+\x00forbidden', '+// generated DO NOT EDIT forbidden', '+' + token,
    ].map((patch, i) => ({ ...file, patch, filename: 'src/unsafe' + i + '.js' })),
    { ...file, filename: 'src/no-patch.js', patch: undefined },
    { ...file, filename: 'src/renamed.js', previous_filename: '.env', patch: '+forbidden' },
    file,
  ];
  const report = await collectPatches(repo, [item], { token, fetchImpl: async () => Response.json({
    ...data, author: null, commit: { message: 'owner@example.invalid', author: { name: 'private' } }, files,
  }) });
  const [row] = report.changes;
  assert.equal(row.author, item.author);
  assert.equal(row.title, '[redacted]');
  assert.deepEqual(row.files.filter(f => f.patch).map(f => f.path), [file.filename]);
  for (const name of metadataOnly) assert.equal(row.files.find(f => f.path === name).patch, '');
  for (const name of unsafe) assert.equal(row.files.some(f => f.path === name), false);
  assert.doesNotMatch(JSON.stringify(report), /forbidden|fictional-credential|@|private|renamed/);
  assert.match(report.gaps.join(' '), /omitted/);
});

test('limit requests, paths, changed lines and bytes with explicit truncation, ignoring Link targets', async () => {
  const commits = Array.from({ length: 7 }, (_, i) => ({ sha: String(i).repeat(40) }));
  const files = Array.from({ length: 110 }, (_, i) => ({
    ...file, filename: 'src/cards/checkout/components/example-product-' + i + '.js',
    patch: i === 0 ? '+a\n'.repeat(90) : ('+' + '好'.repeat(40) + '\n').repeat(60),
  }));
  const calls = [];
  const report = await collectPatches(repo, commits, { fetchImpl: async url => {
    calls.push(url);
    return Response.json({ ...data, files, sha: url.split('/').at(-1) },
      { headers: { link: '<https://invalid.example>; rel="next"' } });
  } });
  assert.equal(calls.length, 5);
  assert.equal(report.changes.length, 5);
  assert.ok(calls.every(u => u.startsWith('https://api.github.com/')));
  assert.ok(Buffer.byteLength(JSON.stringify(report)) <= 100000);
  const first = report.changes[0].files;
  assert.equal(first.length, 100);
  assert.equal(first[0].patch.split('\n').length, 70);
  assert.ok(first[1].patch.length && Buffer.byteLength(first[1].patch) <= 4096);
  assert.ok(first.every((file, i) => i < 10 || !file.patch));
  assert.match(report.gaps.join(' '), /Repository evidence truncated/);
  assert.match(report.gaps.join(' '), /file pages truncated/);
  assert.match(report.gaps.join(' '), /Commit list truncated/);
});

test('authentication, rate, server and network failures never echo upstream details or retry', async () => {
  for (const status of [401, 403, 429, 503, 0]) {
    let calls = 0;
    const report = await collectPatches(repo, [item, next], { fetchImpl: async () => {
      calls++;
      if (!status) throw new Error('untrusted-error');
      return new Response('untrusted-error', { status });
    } });
    assert.equal(calls, 1);
    assert.deepEqual(report.changes, []);
    assert.doesNotMatch(JSON.stringify(report), /untrusted-error/);
    assert.ok(report.gaps.join(' ').includes(status ? 'HTTP ' + status : 'network'));
  }
});

test('reject invalid slugs, bad SHAs, aborts, mismatched responses and oversized payloads', async () => {
  let calls = 0;
  const fetchImpl = async () => { calls++; return Response.json({ ...data, sha: next.sha }); };
  await assert.rejects(collectPatches('demo-shop/..', [item], { fetchImpl }));
  const invalid = await collectPatches(repo, [{ sha: '../other' }], { fetchImpl });
  assert.equal(invalid.changes.length, 0);
  const aborted = await collectPatches(repo, [item], { fetchImpl, signal: AbortSignal.abort() });
  assert.match(aborted.gaps.join(' '), /aborted/);
  assert.equal(calls, 0);
  const mismatched = await collectPatches(repo, [item], { fetchImpl });
  assert.match(mismatched.gaps.join(' '), /Invalid commit response/);
  const large = await collectPatches(repo, [item], {
    fetchImpl: async () => Response.json(data, { headers: { 'Content-Length': '5000000' } }),
  });
  assert.equal(large.changes.length, 0);
  assert.match(large.gaps.join(' '), /4 MiB/);
});

test('keeps safe edits around ordinary links, annotations, identifiers and email without sharing those lines', async () => {
  const patch = [
    '@@ -4 +4,10 @@', ' import { add } from "@demo/cart";',
    '-return 14;', '+return 30;', '+@decorator()', '+// feedback@example.invalid',
    '+// https://example.invalid/releases/catalog',
    '+// https://example.invalid/release-notes/catalog/automatic/return-policy/update-history/list',
    '+// www.example.invalid', '+// example.invalid/docs', '+//cdn.example.invalid/file',
    '+function calculateAutomaticCheckoutPolicyForReturningCustomers() {',
    '+return updatedCart;',
  ].join('\n');
  const report = await collectPatches(repo, [item], {
    fetchImpl: async () => Response.json({ ...data, files: [{ ...file, patch }] }),
  });
  assert.equal(report.changes[0].files[0].patch, '-return 14;\n+return 30;\n+return updatedCart;');
  assert.match(report.gaps.join(), /filtered/);
  assert.doesNotMatch(JSON.stringify(report), /@|example\.invalid|calculateAutomatic/);
});

test('keeps the whole-file block for credentials, even in context, binaries, generated files and configuration', async () => {
  const token = 'fixture-credential';
  const unsafe = ['-Authorization: Basic fixture', ' password = "fixture"', '+// https://user:pass@example.invalid',
    ' token: "fixture"', '+// https://example.invalid/?signature=fixture', '+' + token,
    ' -----BEGIN RSA PRIVATE KEY-----', ' \0binary', ' // auto-generated', '+const id = "' + 'abcdef01'.repeat(6) + '"'];
  const files = unsafe.map((value, i) => ({ ...file, filename: 'src/card-' + i + '.js', patch: '+blocked\n' + value + '\n+alsoBlocked' }));
  for (const filename of ['config/runtime.js', 'src/config.js', 'src/settings.ts', 'generated/README.md',
    'docs/internal-notes.md', 'src/build/README.md', 'docs/releases/config.md']) {
    files.push({ ...file, filename, patch: '+blocked' });
  }
  const report = await collectPatches(repo, [item], { token, fetchImpl: async () => Response.json({ ...data, files }) });
  assert.ok(report.changes[0].files.every(f => !f.patch));
  assert.doesNotMatch(JSON.stringify(report), /blocked|fixture|example.invalid/i);
});

test('preserves file order while sampling tests, UI, API, README and project release notes', async () => {
  const files = Array.from({ length: 14 }, (_, i) => ({ ...file, filename: 'frontend/ui-' + i + '.tsx' }));
  files.push({ ...file, filename: 'README.md', patch: '+Return policy is now 30 days.\n+[Guide](https://example.invalid)' },
    { ...file, filename: 'docs/releases/2026-01.md', patch: '+Orders show the new return deadline.' },
    { ...file, filename: 'docs/RELEASE_NOTES.md', patch: '+Added checkout validation.' },
    { ...file, filename: 'backend/api/cart.ts' }, { ...file, filename: 'frontend/cart.spec.tsx' });
  const report = await collectPatches(repo, [item], { fetchImpl: async () => Response.json({ ...data, files }) });
  const actual = report.changes[0].files;
  assert.deepEqual(actual.map(f => f.path), files.map(f => f.filename));
  assert.ok(actual[0].patch);
  assert.ok(actual.slice(14).every(f => f.patch));
  assert.equal(actual[14].patch, '+Return policy is now 30 days.');
  assert.equal(actual.filter(f => f.patch).length, 10);
  assert.match(report.gaps.join(), /10 files/);
});

test('samples both ends of large edits and shares the serialized byte budget across commits', async () => {
  const commits = Array.from({ length: 5 }, (_, i) => ({ sha: String(i).repeat(40) }));
  const patch = ['-firstEdit', '+' + '好'.repeat(5000), ...Array(95).fill('+' + '"好"'.repeat(18)), '+lastEdit'].join('\n');
  const files = Array.from({ length: 10 }, (_, i) => ({ ...file, filename: 'src/checkout-' + i + '.js', patch }));
  const report = await collectPatches(repo, commits, { fetchImpl: async url =>
    Response.json({ ...data, sha: url.split('/').at(-1), files }) });
  assert.ok(Buffer.byteLength(JSON.stringify(report)) <= 100000);
  for (const row of report.changes) for (const f of row.files) {
    assert.ok(f.patch.startsWith('-firstEdit\n'));
    assert.ok(f.patch.endsWith('\n+lastEdit'));
    assert.ok(f.patch.split('\n').length <= 70);
    assert.ok(Buffer.byteLength(f.patch) <= 4096);
  }
  assert.match(report.gaps.join(), /Repository evidence truncated/);
});
