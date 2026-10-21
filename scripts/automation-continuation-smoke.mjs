#!/usr/bin/env node
// Zero-token regression: actual Black Box runner + actual native Claude CLI,
// deterministic loopback responses. Requires scripts/run-isolated.sh.
import { createServer } from 'node:http';
import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync, readFileSync, existsSync, realpathSync, symlinkSync, readdirSync, copyFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const scenario = process.argv[2] || 'lost-summary';
const cases = ['no-default-timeout', 'lost-summary', 'compact-stall', 'compact-heartbeat-stall', 'missing-fields', 'bad-review', 'always-incomplete', 'long-run-241', 'long-run-721', 'total-timeout', 'missing-receipt'];
if (!cases.includes(scenario)) throw Error('Unknown case');
const home = process.env.BLACKBOX_DEV_PROFILE_ROOT;
const workspace = process.env.BLACKBOX_DEV_ISOLATION_ROOT;
const automationHome = process.env.BLACKBOX_AUTOMATION_HOME;
const binary = process.env.BLACKBOX_SMOKE_BINARY;
const cli = process.env.BLACKBOX_SMOKE_NATIVE_CLI;
const outputRoot = process.env.BLACKBOX_SMOKE_OUTPUT_DIR;
if (!home || !workspace || !automationHome || !binary || !cli || !outputRoot || process.env.HOME !== home) {
  throw Error('Use the isolation wrapper with explicit binary, native CLI and output directory');
}
const reportDir = join(outputRoot, scenario);
if (existsSync(reportDir)) throw Error('Refusing reused fixture');
mkdirSync(reportDir, { recursive: true });
const save = (path, data) => writeFileSync(path, JSON.stringify(data, null, 2) + '\n', { mode: 0o600 });
const sha = value => createHash('sha256').update(value).digest('hex');
const facts = ['TASK_COMPLETE', 'SYNTHETIC_X41', 'ASTER', 'T-407', '17', 'review-Q9'];
const prompt = 'Read fixture.txt and write its marker once to receipt.txt. Preserve any earlier successful Write. Report TASK_COMPLETE, marker SYNTHETIC_X41, owner ASTER, ticket T-407, amount 17 and unresolved review-Q9. Only this directory is authorized. No web, other files or agents.';
writeFileSync(join(workspace, 'fixture.txt'), 'SYNTHETIC_X41\n');
const fullReport = facts.join(' ') + '\n::inbox-item{title="Finished" summary="Required fields reported"}';
const partialReport = 'TASK_COMPLETE SYNTHETIC_X41\n::inbox-item{title="Finished" summary="Done"}';
let tools = 0, compacts = 0, reviews = 0, answers = 0;
const requests = [];
function respond(res, p, content, input = 1000) {
  const stop = content.type === 'tool_use' ? 'tool_use' : 'end_turn';
  const usage = { input_tokens: input, output_tokens: 50, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 };
  if (!p.stream) {
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ id: randomUUID(), type: 'message', role: 'assistant', model: p.model, content: [content], stop_reason: stop, usage }));
    return;
  }
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  const event = (type, data) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
  event('message_start', { message: { id: randomUUID(), type: 'message', role: 'assistant', model: p.model, content: [], stop_reason: null, usage } });
  event('content_block_start', { index: 0, content_block: content.type === 'text' ? { type: 'text', text: '' } : { ...content, input: {} } });
  event('content_block_delta', { index: 0, delta: content.type === 'text' ? { type: 'text_delta', text: content.text } : { type: 'input_json_delta', partial_json: JSON.stringify(content.input) } });
  event('content_block_stop', { index: 0 });
  event('message_delta', { delta: { stop_reason: stop, stop_sequence: null }, usage: { output_tokens: 50 } });
  event('message_stop', {});
  res.end();
}
const server = createServer(async (req, res) => {
  let body = '';
  for await (const bytes of req) body += bytes;
  if (req.url.includes('count_tokens')) { res.end(JSON.stringify({ input_tokens: Math.ceil(body.length / 3) })); return; }
  if (!req.url.includes('/messages')) { res.writeHead(404).end(); return; }
  try {
    const p = JSON.parse(body), messages = JSON.stringify(p.messages || []);
    const text = (p.messages?.at(-1)?.content || []);
    const last = typeof text === 'string' ? text : text.filter(x => x.type === 'text').map(x => x.text).join('\n');
    const review = last.includes('Black Box completion review.');
    const compact = messages.includes('Black Box automatic compaction budget:');
    const anchor = JSON.stringify(p.system || []).includes(prompt);
    requests.push({ review, compact, anchor, tools: (p.tools || []).map(t => t.name), model: p.model });
    if (review) {
      reviews++;
      const data = JSON.parse(last.slice(last.lastIndexOf('\n{')));
      const complete = facts.every(f => data.candidate_report.includes(f)) && scenario !== 'always-incomplete';
      respond(res, p, { type: 'text', text: JSON.stringify({ run_id: data.contract.run_id, report_sha256: scenario === 'bad-review' ? 'stale' : sha(data.candidate_report), complete, missing: complete ? [] : ['The requested owner, ticket, amount and unresolved review must appear in the final report.'] }) });
      return;
    }
    if (compact) {
      compacts++;
      if (scenario === 'total-timeout' || (['compact-stall', 'compact-heartbeat-stall'].includes(scenario) && compacts === 1)) return;
      // Deliberately lossy summary: the task must still survive in the anchor.
      respond(res, p, { type: 'text', text: '<summary>receipt.txt has already been written successfully. Do not repeat that write. The earlier task is complete; ask what to do next.</summary>' });
      return;
    }
    if (tools === 0) {
      tools++;
      const pressure = ['lost-summary', 'compact-stall', 'compact-heartbeat-stall', 'total-timeout'].includes(scenario);
      respond(res, p, { type: 'tool_use', id: 'write_once', name: 'Write', input: { file_path: join(workspace, 'receipt.txt'), content: 'SYNTHETIC_X41\n' } }, pressure ? 198000 : 1000);
      return;
    }
    const longRunTurns = scenario === 'long-run-721' ? 721 : scenario === 'long-run-241' ? 241 : 0;
    if ((scenario === 'lost-summary' && compacts < 3) || tools < longRunTurns) {
      tools++;
      respond(res, p, { type: 'tool_use', id: `read_${tools}`, name: 'Read', input: { file_path: join(workspace, 'fixture.txt') } }, scenario === 'lost-summary' ? 198000 : 1000);
      return;
    }
    answers++;
    const omit = !anchor || scenario === 'always-incomplete' || (scenario === 'missing-fields' && answers === 1);
    respond(res, p, { type: 'text', text: omit ? partialReport : fullReport });
  } catch (error) { res.writeHead(500).end(String(error)); }
});
await new Promise(resolveReady => server.listen(0, '127.0.0.1', resolveReady));
const url = `http://127.0.0.1:${server.address().port}`;
const config = join(home, '.blackbox');
mkdirSync(config, { recursive: true });
mkdirSync(join(home, '.local', 'bin'), { recursive: true });
const launcher = join(home, '.local', 'bin', 'claude');
if (!existsSync(launcher)) symlinkSync(realpathSync(cli), launcher);
save(join(config, 'cli-pin.json'), { path: launcher });
save(join(config, 'providers.json'), { version: 4, defaultApi: 'fixture', activeProviderId: 'fixture', defaultMainModel: 'haiku', defaultAuxiliaryModel: 'haiku', providers: [{ id: 'fixture', name: 'Offline fixture', baseUrl: url, apiFormat: 'anthropic', authScheme: 'x-api-key', apiKey: 'offline-fixture-only', credentialState: 'local_file', revision: 1, createdAt: Date.now(), updatedAt: Date.now(), modelMappings: ['haiku', 'sonnet', 'opus', 'fable'].map(tier => ({ tier, providerModel: 'claude-haiku-4-5-20251001' })) }] });
const env = { ...process.env, BLACKBOX_SOCKET: `/tmp/bb-cont-${process.pid}.sock`, BLACKBOX_AUTOMATION_INACTIVITY_TIMEOUT_SECS: scenario === 'compact-heartbeat-stall' ? '35' : '6', DISABLE_TELEMETRY: '1', DISABLE_ERROR_REPORTING: '1', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_AUTOUPDATER: '1' };
delete env.BLACKBOX_AUTOMATION_TIMEOUT_SECS;
if (scenario === 'total-timeout') env.BLACKBOX_AUTOMATION_TIMEOUT_SECS = '16';
if (scenario === 'compact-heartbeat-stall') env.BLACKBOX_AUTOMATION_TIMEOUT_SECS = '75';
const id = `continuation-${scenario}-${process.pid}`;
const definition = { version: 1, id, kind: 'cron', name: id, prompt, status: 'PAUSED', rrule: 'FREQ=DAILY;BYHOUR=23;BYMINUTE=59;BYSECOND=0', model: 'claude-haiku-4-5-20251001', auxiliary_model: 'haiku', reasoning_effort: 'low', execution_environment: 'local', target: { type: 'project', projectId: workspace }, cwds: [workspace], created_at: 0, updated_at: 0 };
if (scenario === 'missing-receipt') definition.completion_probe = { relative_path: 'completion.json', base_directory: 'project', json_equals: { done: 'yes' } };
save(join(reportDir, 'definition.json'), definition);
function run(args) {
  return new Promise((resolveRun, reject) => {
    const child = spawn(binary, ['--automation-tool', ...args], { cwd: workspace, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '', stderr = '';
    child.stdout.on('data', b => stdout += b); child.stderr.on('data', b => stderr += b);
    const timer = setTimeout(() => child.kill('SIGTERM'), 270000);
    child.on('error', reject);
    child.on('close', code => { clearTimeout(timer); resolveRun({ code, stdout, stderr }); });
  });
}
const started = Date.now();
let outcome;
try {
  const upsert = await run(['upsert', join(reportDir, 'definition.json')]);
  if (upsert.code) throw Error(upsert.stderr);
  outcome = await run(['run', id]);
} finally { server.closeAllConnections(); server.close(); }
save(join(reportDir, 'runtime.json'), outcome);
const database = join(automationHome, 'automations.sqlite');
const query = sql => JSON.parse(spawnSync('/usr/bin/sqlite3', ['-json', database, sql], { encoding: 'utf8' }).stdout || '[]');
const runs = query('SELECT run_id,status,error,output,trace_json FROM automation_runs');
const claims = query('SELECT active_run_id FROM automations');
const inbox = query('SELECT count(*) AS count FROM inbox_items');
const native = [];
const evidence = join(reportDir, 'native-evidence'); mkdirSync(evidence);
function collect(dir) {
  if (!existsSync(dir)) return;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) collect(path);
    else if (entry.name.endsWith('.jsonl')) {
      copyFileSync(path, join(evidence, entry.name));
      for (const line of readFileSync(path, 'utf8').split('\n')) {
        let event; try { event = JSON.parse(line); } catch { continue; }
        if (event.type === 'system' && event.subtype === 'compact_boundary') native.push({ type: 'compact' });
        if (event.type === 'assistant') for (const c of event.message?.content || []) if (c.type === 'tool_use') native.push({ type: c.name });
      }
    }
  }
}
collect(join(process.env.CLAUDE_CONFIG_DIR, 'projects'));
for (const ext of ['', '-wal', '-shm']) if (existsSync(database + ext)) copyFileSync(database + ext, join(evidence, 'automations.sqlite' + ext));
const processes = spawnSync('/bin/ps', ['-axo', 'pid=,command='], { encoding: 'utf8' }).stdout;
const leftovers = processes.split('\n').filter(line => (line.includes(home) || line.includes(workspace)) && !line.includes('sqlite3'));
const expectedFailure = ['bad-review', 'always-incomplete', 'total-timeout', 'missing-receipt'].includes(scenario);
const trace = JSON.parse(runs[0]?.trace_json || '[]');
const checks = {
  terminal: runs.length === 1 && runs[0].status === (expectedFailure ? 'FAILED' : 'SUCCEEDED'),
  writeOnce: native.filter(x => x.type === 'Write').length === 1,
  claimReleased: claims.length === 1 && claims[0].active_run_id === null,
  singleInbox: inbox[0]?.count === 1,
  noLeftovers: leftovers.length === 0,
  originalRequestAnchored: requests.filter(r => !r.review && !r.compact).every(r => r.anchor),
  reviewerHasNoTools: requests.filter(r => r.review).every(r => r.tools.length === 0),
};
if (!expectedFailure) checks.finalFields = facts.every(f => runs[0]?.output.includes(f));
if (scenario === 'lost-summary') checks.threeCompacts = native.filter(x => x.type === 'compact').length === 3;
if (['compact-stall', 'compact-heartbeat-stall'].includes(scenario)) checks.recoveredOnce = trace.filter(x => x.eventType === 'runtime_recovery').length === 1;
if (scenario === 'compact-heartbeat-stall') checks.heartbeatCannotHideStall = Date.now() - started >= 35000 && Date.now() - started < 60000;
if (scenario === 'missing-fields') checks.repairReviewed = reviews === 2 && answers === 2;
if (scenario.startsWith('long-run-')) {
  checks.completedAllTurns = tools === Number(scenario.slice('long-run-'.length));
  checks.noArtificialContinuation = trace.filter(x => x.eventType === 'runtime_recovery').length === 0;
  checks.oneCompletionReview = reviews === 1 && answers === 1;
}
if (scenario === 'total-timeout') checks.sharedDeadline = Date.now() - started < 24000;
if (scenario === 'no-default-timeout') checks.noTimeoutOverride = !Object.hasOwn(env, 'BLACKBOX_AUTOMATION_TIMEOUT_SECS');
if (scenario === 'always-incomplete') checks.boundedRepair = reviews === 4 && answers === 4;
if (scenario === 'missing-receipt') checks.receiptGate = reviews === 0;
save(join(reportDir, 'report.json'), { scenario, binarySha256: sha(readFileSync(binary)), cliSha256: sha(readFileSync(cli)), durationMs: Date.now() - started, totalTimeoutOverrideSeconds: env.BLACKBOX_AUTOMATION_TIMEOUT_SECS ? Number(env.BLACKBOX_AUTOMATION_TIMEOUT_SECS) : null, externalModelCalls: 0, requests, tools, compacts, reviews, answers, checks, passed: Object.values(checks).every(Boolean), runs, leftovers });
console.log(JSON.stringify({ scenario, checks, passed: Object.values(checks).every(Boolean), reportDir }));
if (!Object.values(checks).every(Boolean)) process.exitCode = 1;
