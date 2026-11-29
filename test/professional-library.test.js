import assert from 'node:assert/strict';
import {test} from 'node:test';
import {readFile} from 'node:fs/promises';
import {Script} from 'node:vm';
import {readProfessionalLibrary} from '../src/control/retrieval.js';

const revision = 'a'.repeat(40);
const hub = 'research/filmmaking-ugc-ux/2026-11-28-professional-performance-knowledge.md';
const leaf = 'research/filmmaking-ugc-ux/2026-11-28-source-hagen-approach.md';

test('the owner catalog and documents use GitHub paths from one pinned revision', async () => {
  const calls = [];
  const github = {
    async readMainRevision(repo) {
      assert.equal(repo,'ashleybrookeugc/research-vault');
      return revision;
    },
    async readFile(repo,path,ref) {
      assert.equal(repo,'ashleybrookeugc/research-vault');
      assert.equal(ref,revision);
      calls.push(path);
      const contents = {'PROJECT_INDEX.md':hub, [hub]:'[Hagen](2026-11-28-source-hagen-approach.md)\n[Private](../../ACTIVE_WORK.md)', [leaf]:'- canonical_url: https://example.org/original'};
      return {content:contents[path],sha:'b'.repeat(40)};
    }
  };
  const catalog = await readProfessionalLibrary(github);
  assert.equal(catalog.revision,revision);
  assert.deepEqual(catalog.entries.map(entry=>entry.path),[hub,leaf]);
  assert.deepEqual(calls,['PROJECT_INDEX.md',hub]);
  assert.equal(await readProfessionalLibrary(github,{document:'ACTIVE_WORK.md'}),null);
  assert.ok(!calls.includes('ACTIVE_WORK.md'));
  const entry = await readProfessionalLibrary(github,{document:leaf});
  assert.equal(entry.revision,revision);
  assert.equal(entry.original_url,'https://example.org/original');
  assert.equal(calls.at(-1),leaf);
});

test('library UI parses and both library endpoints are behind admin authentication', async () => {
  const worker = await readFile(new URL('../src/control-worker.js',import.meta.url),'utf8');
  const admin = worker.indexOf('if(!await isAdmin(request,env))');
  assert.ok(admin>=0);
  for(const route of ['/control/library','/api/control/library']) assert.ok(worker.indexOf(`path==='${route}'`)>admin);
  const page = await readFile(new URL('../public/control/library/index.html',import.meta.url),'utf8');
  const script=page.match(/<script>([\s\S]+)<\/script>/)[1];
  assert.doesNotThrow(()=>new Script(script));
  assert.doesNotMatch(script,/innerHTML/);
});
