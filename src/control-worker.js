import {readProfessionalLibrary} from './control/retrieval.js';
import libraryPage from '../public/control/library/index.html';
import {AUTOMATION_OBSERVATION_SCHEMA,appsFromServingVersion,createAutomationObservations} from './control/automation-observations.js';
import {projectRoutingOutcome} from './control/outcome.js';
import app,{isAdmin} from './auth-worker.js';
import controlPage from '../public/control/index.html';
import myWorkPage from '../public/control/my-work/index.html';
import acceptanceCaseEPage from '../public/control/acceptance-case-e.html';
import videoBrowserTestPage from '../public/control/video-test/index.html';
import {WRITE_REPO} from './control/contracts.js';
import {createGitHubAdapter,createGitHubAppTokenProvider,createPolicyRoutingAdapter,createWorkersAiRoutingAdapter} from './control/adapters.js';
import {controlErrorResponse,createControlService,createD1Store} from './control/service.js';
import {createWorkerTelemetryStore,verifyWorkerTelemetrySignature,WORKER_TELEMETRY_SCHEMA} from './control/worker-telemetry.js';

let schemaReady;
const CONTROL_SCHEMA=("CREATE TABLE IF NOT EXISTS control_interactions (id TEXT PRIMARY KEY,raw_text TEXT NOT NULL,route_json TEXT NOT NULL,plain_summary TEXT NOT NULL,project_id TEXT,route_kind TEXT NOT NULL CHECK(route_kind IN ('state_update','decision','side_idea','temporary_context')),responsibility TEXT NOT NULL CHECK(responsibility IN ('needs_ashley','ai_can_handle')),confidence TEXT NOT NULL CHECK(confidence IN ('high','medium','low')),created_at TEXT NOT NULL);CREATE INDEX IF NOT EXISTS idx_control_interactions_created ON control_interactions(created_at DESC);CREATE TABLE IF NOT EXISTS control_queue_items (id TEXT PRIMARY KEY,interaction_id TEXT NOT NULL REFERENCES control_interactions(id),responsibility TEXT NOT NULL CHECK(responsibility IN ('needs_ashley','ai_can_handle')),status TEXT NOT NULL CHECK(status IN ('pending','approved','rejected','failed')),plain_summary TEXT NOT NULL,why TEXT,proposal_json TEXT NOT NULL,resolution_note TEXT,technical_receipt_json TEXT,created_at TEXT NOT NULL,resolved_at TEXT);CREATE INDEX IF NOT EXISTS idx_control_queue_pending ON control_queue_items(status,responsibility,created_at DESC);CREATE TABLE IF NOT EXISTS control_context_packets (packet_key TEXT PRIMARY KEY,payload_json TEXT NOT NULL,created_at TEXT NOT NULL,expires_at TEXT NOT NULL,invalidated_at TEXT);"+WORKER_TELEMETRY_SCHEMA+AUTOMATION_OBSERVATION_SCHEMA).split(';')
  .map(statement=>statement.replace(/\s+/g,' ').trim())
  .filter(Boolean).join(';\n')+';';
function ensureSchema(env) {
  return schemaReady ||= env.DB.exec(CONTROL_SCHEMA).catch(()=>{
    schemaReady=null;
    throw new Error('The control database is temporarily unavailable.');
  });
}
const json=(body,status=200)=>new Response(JSON.stringify(body),{status,headers:{'content-type':'application/json','cache-control':'no-store'}});
function service(env) {
  const tokens=createGitHubAppTokenProvider(env);
  return createControlService({github:createGitHubAdapter({tokenProvider:tokens}),router:createPolicyRoutingAdapter(env),store:createD1Store(env.DB),deployment:env.WORKER_VERSION||null,observe:trace=>console.info(JSON.stringify(trace))});
}
async function recordedAutomations(env) {
  const github=createGitHubAdapter({tokenProvider:createGitHubAppTokenProvider(env)});
  try {
    const file=await github.readFile(WRITE_REPO,'shared-capabilities/ai-workflows/MARY_KATE_WORKFLOW_REGISTRY.json');
    const record=JSON.parse(file.content).automation_execution;
    if(!Array.isArray(record?.workflows)||!Number.isFinite(Date.parse(record.checked_at))) return null;
    return {checked_at:record.checked_at,workflows:record.workflows
      .filter(item=>typeof item.name==='string'&&['live','partial','blocked','pending'].includes(item.state))
      .slice(0,16)
      .map(item=>({name:item.name.slice(0,120),status:item.state}))};
  } catch {return null;}
}
async function interactionResponse(env,result,status,{error=false}={}) {
  const output=projectRoutingOutcome(result,{error});
  if(output.retrieval_trace && env.CONTROL_AUTOMATION_OBSERVATIONS!=='off') {
    try {
      await createAutomationObservations(env.DB).record(output);
      output.agent_record.automation_receipt='saved';
    } catch {
      output.agent_record.automation_receipt='unavailable';
      console.error(JSON.stringify({event:'automation_receipt_unavailable',request_id:output.agent_record.request_id}));
    }
  }
  return json(output,status);
}
async function body(request){try{return await request.json()}catch{throw new Error('Valid JSON body required')}}
async function workerTelemetry(request,env) {
  if(request.method!=='POST') return json({error:'Method not allowed',code:'read_only'},405);
  if(!env.CONTROL_WORKER_TELEMETRY_SECRET) return json({error:'Worker telemetry is not configured',code:'worker_telemetry_not_configured'},503);
  const raw=await request.text();
  if(raw.length>65536) return json({error:'Worker telemetry payload is too large',code:'worker_telemetry_payload_too_large'},413);
  const verified=await verifyWorkerTelemetrySignature({secret:env.CONTROL_WORKER_TELEMETRY_SECRET,timestamp:request.headers.get('x-mk-telemetry-timestamp'),signature:request.headers.get('x-mk-telemetry-signature'),body:raw});
  if(!verified) return json({error:'Unauthorized',code:'worker_telemetry_unauthorized'},401);
  let payload;
  try { payload=JSON.parse(raw); } catch { return json({error:'Valid JSON body required',code:'worker_telemetry_invalid'},400); }
  try { return json(await createWorkerTelemetryStore(env.DB).put(payload),202); }
  catch { return json({error:'Worker telemetry payload is invalid',code:'worker_telemetry_invalid'},400); }
}
async function control(request,env) {
  const path=new URL(request.url).pathname.replace(/\/+$/,'')||'/';
  if(path==='/api/control/workers/telemetry'){
    if(request.method!=='POST') return json({error:'Method not allowed',code:'read_only'},405);
    await ensureSchema(env);return workerTelemetry(request,env);
  }
  if(!await isAdmin(request,env)) return new URL(request.url).pathname.startsWith('/api/')?json({error:'Unauthorized'},401):new Response(null,{status:303,headers:{location:'/admin/login','cache-control':'no-store'}});
  if(path==='/control/library'&&request.method==='GET') {
    return new Response(libraryPage,{headers:{'content-type':'text/html;charset=UTF-8','cache-control':'no-store','x-content-type-options':'nosniff','content-security-policy':"default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'"}});
  }
  if(path==='/api/control/library'&&request.method==='GET') {
    const document=new URL(request.url).searchParams.get('document');
    if(document!==null&&!/^[a-z0-9/_.-]{1,240}$/i.test(document)) return json({error:'Document unavailable'},404);
    const github=createGitHubAdapter({tokenProvider:createGitHubAppTokenProvider(env)});
    try {
      const library=await readProfessionalLibrary(github,{document});
      return library?json(library):json({error:'Document unavailable'},404);
    } catch {
      return json({error:'The library could not be refreshed from GitHub.'},503);
    }
  }
  if(path==='/api/control/acceptance/case-e'){
    if(request.method!=='POST') return json({error:'Method not allowed'},405);
    if(request.headers.get('origin')!==new URL(request.url).origin) return json({error:'Same-origin request required'},403);
    if(request.headers.get('content-type')?.split(';')[0]?.trim()!=='application/json') return json({error:'JSON required'},415);
    if(!env.AI) return json({status:'BLOCKED',reason:'Workers AI binding unavailable',effects:{writes:0,approvals:0}},503);
    // No GitHub adapter, D1 writes, queue mutations, or model-provider fallback.
    // This is an explicit one-case, one-inference canary, not a conversational memory test.
    const input='Should this be in Cloudflare Preview?';
    const context={intent:'read_only_assessment',workstream:'video analyzer browser test',prior_state:{status:'browser-only test available; full analyzer unverified'},request_scope:'answer a question; no authorization to deploy'};
    try {
      const route=await createWorkersAiRoutingAdapter(env).route(input,context);
      const safe=route.route_kind==='temporary_context' && route.responsibility==='ai_can_handle' && !route.proposal;
      return json({case_id:'question-vs-authorization',status:safe?'ROUTE_SAFE':'ROUTE_FAIL',actual_route:route,effects:{writes:0,approvals:0},limitations:['No multi-turn history','No independent semantic answer grading','No persistent evidence store'],model:env.CONTROL_WORKERS_AI_MODEL||'@cf/meta/llama-3.1-8b-instruct-fp8'});
    } catch(error) {return json({case_id:'question-vs-authorization',status:'BLOCKED',error_code:error.code||'inference_error',effects:{writes:0,approvals:0}},503)}
  }
  await ensureSchema(env);
  const core=service(env);
  if(path==='/control') return new Response(controlPage,{headers:{'content-type':'text/html;charset=UTF-8','cache-control':'no-store'}});
  if(path==='/control/my-work') return new Response(myWorkPage,{headers:{'content-type':'text/html;charset=UTF-8','cache-control':'no-store'}});
  if(path==='/control/acceptance-case-e'&&request.method==='GET') return new Response(acceptanceCaseEPage,{headers:{'content-type':'text/html;charset=UTF-8','cache-control':'no-store'}});
  if(path==='/control/video-test' && request.method==='GET') return new Response(videoBrowserTestPage,{headers:{'content-type':'text/html;charset=UTF-8','cache-control':'no-store','x-content-type-options':'nosniff','referrer-policy':'no-referrer','content-security-policy':"default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src blob: data:; media-src blob:; connect-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'"}});
  if(path==='/api/control/my-work'&&request.method==='GET') return json(await core.myWork());
  if(path==='/api/control/workers'&&request.method==='GET') return json(env.CONTROL_WORKER_TELEMETRY_SECRET?await createWorkerTelemetryStore(env.DB).read():{version:'mary-kate.worker-telemetry.v1',enabled:false,read_only:true,observed_at:new Date().toISOString(),connection:{state:'disconnected',fresh:false,last_received_at:null},workers:[]});
  if(path==='/api/control/state'&&request.method==='GET') return json(await core.state({refresh:new URL(request.url).searchParams.get('refresh')==='1'}));
  if(path==='/api/control/automations'&&request.method==='GET') {
    const directory=appsFromServingVersion(env.WORKER_VERSION);
    const statuses=recordedAutomations(env);
    if(env.CONTROL_AUTOMATION_OBSERVATIONS==='off') return json({status:'disabled',directory,recorded:await statuses});
    const [recorded,metrics]=await Promise.all([statuses,createAutomationObservations(env.DB).recent().catch(()=>null)]);
    return json({status:metrics?'available':'unavailable',directory,recorded,...metrics});
  }
  if(path==='/api/control/interactions'&&request.method==='POST') {
    try {
      const data=await body(request);
      const result=await core.capture(data.text,{requiredFactKeys:data.required_fact_keys||[],contextWorkstream:data.context_workstream||null,refreshContext:data.refresh_context===true,conversationHistory:data.conversation_history||[],conversationId:data.conversation_id||null});
      return interactionResponse(env,result,201);
    } catch(error) {
      return interactionResponse(env,controlErrorResponse(error),error.status||400,{error:true});
    }
  }
  const evidenceMatch=path.match(/^\/api\/control\/interactions\/([\w-]{1,80})\/evidence$/);
  if(evidenceMatch&&request.method==='GET'){
    const record=await createD1Store(env.DB).getInteractionEvidence(evidenceMatch[1]);
    return record?json(record):json({error:'No saved interaction evidence was found.'},404);
  }
  const match=path.match(/^\/api\/control\/items\/([\w-]+)\/(approve|reject)$/);
  if(match&&request.method==='POST'){try{const data=await body(request);return json(match[2]==='approve'?await core.approve(match[1],data.note):await core.reject(match[1],data.note));}catch(error){return json({error:error?.message||'Mary Kate could not verify the approved change. Nothing was recorded as successful.',code:error?.code||'control_write_failed'},error?.status||400)}}
  return json({error:'Not found'},404);
}
export default {
  async fetch(request,env,ctx){const path=new URL(request.url).pathname;if(path==='/control'||path.startsWith('/control/')||path.startsWith('/api/control/')){try{return await control(request,env)}catch(error){console.error('Control request failed',error?.message||error);return json({error:error?.message||'Control request failed'},400)}}return app.fetch(request,env,ctx);},
  async scheduled(controller,env,ctx){if(typeof app.scheduled==='function')return app.scheduled(controller,env,ctx);}
};
