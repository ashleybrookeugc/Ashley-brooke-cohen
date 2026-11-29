import {test} from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {createGitHubAdapter, createPolicyRoutingAdapter} from '../src/control/adapters.js';
import {createControlService, createMemoryStore} from '../src/control/service.js';
import {AUTOMATION_OBSERVATION_SCHEMA, appsFromServingVersion, createAutomationObservations} from '../src/control/automation-observations.js';
import {selectRegressions} from '../scripts/run-control-regressions.mjs';

const fixed = '2026-11-29T10:00:00Z';
function sqlite(t) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec(AUTOMATION_OBSERVATION_SCHEMA);
  return {
    prepare(sql) {
      const statement = db.prepare(sql);
      return {bind: (...args) => ({
        run: async () => statement.run(...args),
        first: async () => statement.get(...args),
        all: async () => ({results: statement.all(...args)})
      })};
    }
  };
}

test('a conditional GitHub read reuses the same blob, then replaces changed facts', async () => {
  let latest = 1;
  const requests = [];
  const github = createGitHubAdapter({tokenProvider: async () => 'fixture', fetchImpl: async (_url, options) => {
    requests.push(options.headers['if-none-match']);
    if (options.headers['if-none-match'] === '"v'+latest+'"') return new Response(null, {status:304});
    return Response.json({sha:'blob'+latest,content:btoa('## Project A\n\n**Next:** Work '+latest)},
      {headers:{etag:'"v'+latest+'"'}});
  }});
  const core = createControlService({github,store:createMemoryStore(),router:{}});
  assert.equal((await core.state()).source.sha,'blob1');
  assert.equal((await core.state()).context.status,'reused');
  latest = 2;
  assert.equal((await core.state()).source.sha,'blob2');
  assert.deepEqual(requests,[undefined,'"v1"','"v1"']);
  await assert.rejects(() => github.readFileIfChanged('other/owner','ACTIVE_WORK.md'), /not readable/);
});

test('usage and regression receipts dedupe by run, preserve unknown usage and omit private inputs', async t => {
  const store = createAutomationObservations(sqlite(t), () => fixed);
  const receipt = (id, status, stages) => ({raw_text:'private',user_view:{status},retrieval_trace:{request_id:id,stages}});
  const ok = receipt('one','answered',[{stage:'current_work',cache:'reused',elapsed_ms:8}]);
  const failed = receipt('two','failed',[
    {stage:'model_metrics',attempted:true,usage:{prompt_tokens:20,completion_tokens:5}},
    {stage:'failure',code:'read_only_route_violation',elapsed_ms:28}
  ]);
  const unmetered = receipt('three','approval_needed',[
    {stage:'model_metrics',attempted:true,usage:{}},{stage:'response',elapsed_ms:30}
  ]);
  await Promise.all([store.record(ok),store.record(failed),store.record(failed),store.record(unmetered)]);
  const digest = await store.recent();
  assert.equal(digest.metrics.requests,3);
  assert.equal(digest.metrics.context_reused,1);
  assert.equal(digest.metrics.model_calls,2);
  assert.equal(digest.metrics.observed_input_tokens,20);
  assert.equal(digest.metrics.unknown_input_requests,1);
  assert.equal(digest.metrics.unknown_cached_requests,2);
  assert.equal(digest.metrics.approvals_requested,1);
  assert.equal(digest.regressions[0].incidents,1);
  assert.equal(digest.subscription_usage,null);
  assert.equal(digest.billed_cost,null);
  assert.doesNotMatch(JSON.stringify(digest), /private/);
});

test('a failed model attempt is measured; local and unavailable attempts do not add calls', async () => {
  const observed = [];
  let calls = 0;
  const router = createPolicyRoutingAdapter({AI:{async run(){calls++;throw new Error('Workers AI 429');}}});
  const observation = {observeModel: event => observed.push(event)};
  await assert.rejects(() => router.route('local request',{triage:{max_model_calls:0}},observation), {code:'model_budget_exhausted'});
  await assert.rejects(() => router.route('broader request',{triage:{max_model_calls:1}},observation), {code:'model_provider_failed'});
  assert.equal(calls,1);
  assert.equal(observed.length,1);
  assert.equal(observed[0].attempted,true);
  assert.deepEqual(observed[0].usage,{});
  const result = await router.route('Remember this', {triage:{max_model_calls:0}}, observation);
  assert.match(result.plain_summary,/private context/);
  assert.equal(observed.length,1);
});

test('a declared file scope selects targeted tests and shared changes fall back to the full suite', () => {
  const ui = 'public/control/my-work/index.html';
  const known = selectRegressions([ui,ui]);
  assert.equal(known.selection,'targeted');
  assert.equal(known.files.length,3);
  assert.equal(selectRegressions([ui,'src/control/service.js']).selection,'full');
  assert.equal(selectRegressions([]).selection,'full');
});

test('the deployment directory exposes only allowlisted app links for the active Worker', () => {
  assert.equal(appsFromServingVersion(null).deployment,null);
  const serving = appsFromServingVersion({id:'version-one',timestamp:fixed,other:'fixture secret'});
  assert.equal(serving.deployment.id,'version-one');
  assert.ok(serving.apps.every(app => app.link.startsWith('/') && !app.link.startsWith('//')));
  assert.doesNotMatch(JSON.stringify(serving), /fixture secret/);
});
