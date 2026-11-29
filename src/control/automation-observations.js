export const AUTOMATION_OBSERVATION_SCHEMA = `
CREATE TABLE IF NOT EXISTS control_automation_observations (
  run_id TEXT PRIMARY KEY,
  recorded_at TEXT NOT NULL,
  build_id TEXT,
  outcome TEXT NOT NULL,
  regression_key TEXT,
  elapsed_ms INTEGER NOT NULL,
  model_calls INTEGER NOT NULL,
  input_tokens INTEGER,
  output_tokens INTEGER,
  cached_tokens INTEGER,
  intervention INTEGER NOT NULL,
  context_reused INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_control_automation_observed
  ON control_automation_observations(recorded_at);
`;

const regressionSuites = Object.freeze({
  model_provider_failed: 'Model availability',
  inference_unavailable: 'Model availability',
  routing_contract_invalid: 'Routing contract',
  read_only_route_violation: 'Read-only routing',
  read_only_tool_call_rejected: 'Read-only routing',
  read_only_answer_missing: 'Routing contract',
  prior_state_conflict: 'Conflicting saved information',
  github_request_failed: 'GitHub retrieval'
});

const count = value => Number.isSafeInteger(value) && value >= 0 ? value : null;
const fieldTotal = (calls, name) => calls.some(call => count(call.usage?.[name]) === null)
  ? null
  : calls.reduce((sum, call) => sum + call.usage[name], 0);

export function summarizeExecution(result) {
  const trace = result.retrieval_trace;
  const calls = trace.stages.filter(step => step.stage === 'model_metrics' && step.attempted === true);
  const failed = trace.stages.find(step => step.stage === 'failure');
  const regression = Object.hasOwn(regressionSuites, failed?.code) ? failed.code : null;
  return {
    run_id: trace.request_id,
    build_id: typeof trace.deployment?.id === 'string' ? trace.deployment.id : null,
    outcome: result.user_view.status,
    regression_key: regression,
    elapsed_ms: count(trace.stages.at(-1)?.elapsed_ms) ?? 0,
    model_calls: calls.length,
    input_tokens: fieldTotal(calls, 'prompt_tokens'),
    output_tokens: fieldTotal(calls, 'completion_tokens'),
    cached_tokens: fieldTotal(calls, 'cached_tokens'),
    intervention: result.user_view.status === 'approval_needed' ? 1 : 0,
    context_reused: trace.stages.some(step => step.stage === 'current_work' && step.cache === 'reused') ? 1 : 0,
  };
}

export function createAutomationObservations(db, now = () => new Date().toISOString()) {
  return {
    async record(result) {
      if (!result.retrieval_trace) return false;
      const row = summarizeExecution(result);
      await db.prepare(`INSERT INTO control_automation_observations
        (run_id, recorded_at, build_id, outcome, regression_key, elapsed_ms, model_calls,
         input_tokens, output_tokens, cached_tokens, intervention, context_reused)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(run_id) DO NOTHING`)
        .bind(row.run_id, now(), row.build_id, row.outcome, row.regression_key, row.elapsed_ms,
          row.model_calls, row.input_tokens, row.output_tokens, row.cached_tokens, row.intervention, row.context_reused).run();
      return true;
    },
    async recent() {
      const since = new Date(Date.parse(now()) - 7 * 86400000).toISOString();
      const [metrics, {results}] = await Promise.all([
        db.prepare(`SELECT COUNT(*) AS requests, MAX(recorded_at) AS last_observed_at,
          SUM(outcome = 'answered') AS answered, SUM(outcome = 'failed') AS failed,
          ROUND(AVG(elapsed_ms)) AS mean_latency_ms, SUM(model_calls) AS model_calls,
          SUM(CASE WHEN model_calls > 0 AND input_tokens IS NULL THEN 1 ELSE 0 END) AS unknown_input_requests,
          SUM(CASE WHEN model_calls > 0 AND output_tokens IS NULL THEN 1 ELSE 0 END) AS unknown_output_requests,
          SUM(CASE WHEN model_calls > 0 AND cached_tokens IS NULL THEN 1 ELSE 0 END) AS unknown_cached_requests,
          SUM(input_tokens) AS observed_input_tokens, SUM(output_tokens) AS observed_output_tokens,
          SUM(cached_tokens) AS observed_cached_tokens, SUM(intervention) AS approvals_requested,
          SUM(context_reused) AS context_reused
          FROM control_automation_observations WHERE recorded_at >= ?`).bind(since).first(),
        db.prepare(`SELECT regression_key, COUNT(*) AS incidents, MAX(recorded_at) AS last_observed_at
          FROM control_automation_observations WHERE recorded_at >= ? AND regression_key IS NOT NULL
          GROUP BY regression_key ORDER BY last_observed_at DESC LIMIT 10`).bind(since).all(),
      ]);
      return {since, metrics, subscription_usage: null, billed_cost: null,
        regressions: results.map(row => ({...row, suite: regressionSuites[row.regression_key]}))};
    }
  };
}

// The active Worker supplies this directory with its own serving version. A
// preview build never updates the directory served on the production domain.
export function appsFromServingVersion(version) {
  const deployment = typeof version?.id === 'string' && Number.isFinite(Date.parse(version.timestamp))
    ? {id: version.id, version_created_at: version.timestamp}
    : null;
  return {deployment, apps: [
    {name: 'Mary Kate Command Center', link: '/control/my-work/', access: 'Private'},
    {name: 'Knowledge Library', link: '/control/library/', access: 'Private'},
    {name: 'NYC Pop-Up Radar', link: '/nyfw-pop-ups/', access: 'Public'},
  ]};
}
