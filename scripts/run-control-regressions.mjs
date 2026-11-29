import {execFileSync, spawnSync} from 'node:child_process';
import {appendFileSync, existsSync, readFileSync} from 'node:fs';
import {pathToFileURL} from 'node:url';

const suites = {
  'public/control/my-work/index.html': ['test/my-work-ui.test.js', 'test/my-work-projection.test.js', 'test/command-center-v1.test.js'],
  'src/control/automation-observations.js': ['test/automation-observations.test.js', 'test/control-retrieval-trace.test.js', 'test/my-work-ui.test.js']
};

export function selectRegressions(paths) {
  if (!paths.length) return {selection: 'full', files: []};
  const files = new Set();
  for (const path of paths) {
    if (Object.hasOwn(suites, path)) suites[path].forEach(file => files.add(file));
    else if (/^tests?\/[a-zA-Z0-9_-]+\.test\.js$/.test(path) && existsSync(path)) files.add(path);
    else return {selection: 'full', files: []};
  }
  return {selection: 'targeted', files: [...files].sort()};
}

function changedPaths(event, kind, head) {
  const base = kind === 'pull_request' ? event.pull_request?.base?.sha : event.before;
  if (![base, head].every(sha => typeof sha === 'string' && /^[0-9a-f]{40}$/.test(sha))) return [];
  try {
    return execFileSync('git', ['diff', '--name-only', '-z', base, head], {encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore']})
      .split('\0').filter(Boolean);
  } catch {
    // Missing ancestry, force-push, and shallow history keep the full safety net.
    return [];
  }
}

function main() {
  const event = process.env.GITHUB_EVENT_PATH ? JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, 'utf8')) : {};
  const head = process.env.GITHUB_SHA;
  const {selection, files} = selectRegressions(changedPaths(event, process.env.GITHUB_EVENT_NAME, head));
  const started = performance.now();
  const child = spawnSync(process.execPath, ['--test', ...files], {stdio: 'inherit'});
  const receipt = {revision: head || null, selection, files, outcome: child.status === 0 ? 'passed' : 'failed',
    elapsed_ms: Math.round(performance.now() - started), model_calls: 0, subscription_usage: null};
  const serialized = JSON.stringify(receipt);
  console.log(serialized);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, serialized + '\n');
  process.exitCode = child.status ?? 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
