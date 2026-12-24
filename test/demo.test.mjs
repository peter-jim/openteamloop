import test from 'node:test';
import assert from 'node:assert/strict';
import '../public/core.js';
import { plan } from '../src/paperclip.mjs';
import { demoServer } from '../src/server.mjs';
const { start, step, draft } = globalThis.TeamLoop;

test('simulated owner gate and independent review', () => {
  const s = step(start(), 'inspect');
  assert.throws(() => step(s, 'build'));
  assert.throws(() => step(s, 'confirm', 45));
  const patch = step(step(s, 'confirm', 30), 'build');
  assert.throws(() => step(patch, 'accept'));
  const done = step(step(patch, 'verify'), 'accept');
  assert.equal(done.phase,'accepted');
  assert.equal(done.cost, 350);
  assert.equal(done.days, 30);
  assert.throws(() => step(done,'build'));
});

test('withdrawing revokes permission, previous spending survives a pause', () => {
  const s = step(step(start(), 'inspect'), 'confirm', 14);
  const paused = step(s,'withdraw');
  assert.equal(paused.days,null);
  assert.throws(() => step(paused,'build'));
  const again = step(step(paused,'resume'),'confirm',30);
  assert.ok(again.revision > s.revision);
  const revoked = step(step(again,'build'),'withdraw');
  assert.throws(() => step(revoked,'verify'));
  assert.throws(() => step(step(step(revoked,'resume'),'confirm',30),'build'), /budget/);
});

test('browser exports only unapproved Paperclip drafts', () => {
  const result = draft({id:'LOOP-17', title:'Review', brief:'No private data', acceptance:'Check A\nCheck B', approved:true});
  assert.equal(result.approved,false);
  assert.equal(result.acceptance.length,2);
  assert.equal(plan(result).status,'backlog');
  assert.throws(() => draft({...result,acceptance:' '}));
});

test('demo serves only public files on loopback', async t => {
  const server = demoServer();
  await new Promise((resolve,reject) => server.once('error',reject).listen(0,'127.0.0.1',resolve));
  t.after(() => server.close());
  const base = 'http://127.0.0.1:' + server.address().port;
  for (const p of ['/','/app.js','/style.css','/core.js']) assert.equal((await fetch(base+p)).status,200);
  for (const p of ['/src/server.mjs','/.env','/../package.json']) assert.equal((await fetch(base+p)).status,404);
  assert.equal((await fetch(base+'/',{method:'POST'})).status,405);
});
