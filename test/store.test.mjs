import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { defaultDataDir, createStore } from '../server/store.mjs';

const there = (p) => stat(p).then(() => true, () => false);
const home = async (t) => { const dir = await mkdtemp(join(tmpdir(), 'sutdol-home-')); t.after(() => rm(dir, { recursive: true, force: true })); return dir; };
const oldData = async (h) => {
  await mkdir(join(h, '.code-dojo', 'problems'), { recursive: true });
  await writeFile(join(h, '.code-dojo', 'problems', 'abc123.json'), JSON.stringify({ id: 'abc123', title: '예전 문제' }));
};

test('data kept under the earlier name is moved to the new folder, and its problems are still there', async (t) => {
  const h = await home(t);
  await oldData(h);
  const said = [];
  const dir = await defaultDataDir({ home: h, env: {}, log: (m) => said.push(m) });
  assert.equal(dir, join(h, '.sutdol'));
  assert.equal(await there(join(h, '.code-dojo')), false);
  assert.equal((await createStore(dir).get('abc123')).title, '예전 문제');
  assert.match(said[0], /옮겼습니다/);
  // the second start finds the new folder and touches nothing
  assert.equal(await defaultDataDir({ home: h, env: {}, log: (m) => said.push(m) }), dir);
  assert.equal(said.length, 1);
});

test('if the old folder cannot be moved it is used where it is', async (t) => {
  const h = await home(t);
  await oldData(h);
  const said = [];
  const dir = await defaultDataDir({ home: h, env: {}, log: (m) => said.push(m), move: async () => { throw Object.assign(new Error('busy'), { code: 'EBUSY' }); } });
  assert.equal(dir, join(h, '.code-dojo'));
  assert.equal(JSON.parse(await readFile(join(dir, 'problems', 'abc123.json'), 'utf8')).title, '예전 문제');
  assert.match(said[0], /옮기지 못해.*EBUSY/);
});

test('a new folder that already exists is never replaced by the old one; SUTDOL_DATA wins over both', async (t) => {
  const h = await home(t);
  await oldData(h);
  await mkdir(join(h, '.sutdol'));
  assert.equal(await defaultDataDir({ home: h, env: {}, log: () => assert.fail('nothing to report') }), join(h, '.sutdol'));
  assert.equal(await there(join(h, '.code-dojo', 'problems', 'abc123.json')), true);
  assert.equal(await defaultDataDir({ home: h, env: { SUTDOL_DATA: '/somewhere/else' } }), '/somewhere/else');
  // nothing at all yet: the new name
  const fresh = await home(t);
  assert.equal(await defaultDataDir({ home: fresh, env: {} }), join(fresh, '.sutdol'));
});
