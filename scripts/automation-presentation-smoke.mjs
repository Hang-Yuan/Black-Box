#!/usr/bin/env node
// Real native scheduler/Claude boundary with a deterministic loopback model.
// No production profile, external model request, or business task is used.
import { createServer } from 'node:http';
import { spawn, execFileSync } from 'node:child_process';
import { randomUUID, createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync, readdirSync, symlinkSync } from 'node:fs';
import { join, resolve } from 'node:path';
import assert from 'node:assert/strict';

const [binary, cli, root] = process.argv.slice(2).map(p => resolve(p));
if (!binary || !cli || !root || existsSync(root)) throw Error('Provide native app, Claude CLI, and a fresh evidence directory');
const home = join(root, 'home'), data = join(home, '.blackbox'), workspace = join(root, 'workspace');
for (const path of [home, data, workspace, join(home, '.claude')]) mkdirSync(path, { recursive: true });
const save = (path, value) => writeFileSync(path, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 });
mkdirSync(join(home, '.claude/local'));
symlinkSync(cli, join(home, '.claude/local/claude'));
save(join(data, 'cli-pin.json'), { path: join(home, '.claude/local/claude') });
let malformed = false, chosenGroup = null;
const requests = [], checks = {};
const server = createServer(async (req, res) => {
  let body = ''; for await (const chunk of req) body += chunk;
  if (req.url.includes('count_tokens')) { res.end('{"input_tokens":1000}'); return; }
  if (!req.url.includes('/messages')) { res.writeHead(404).end(); return; }
  try {
    const request = JSON.parse(body), system = JSON.stringify(request.system), messages = JSON.stringify(request.messages);
    let text = 'AUTOMATION_PRESENTATION_OK\n::inbox-item{title="Smoke complete" summary="AUTOMATION_PRESENTATION_OK"}';
    let kind = 'task';
    if (system.includes('You organize scheduled tasks')) {
      kind = 'presentation';
      const persistent = messages.includes('persistent_conversation\\\":true');
      text = malformed ? 'invalid metadata' : JSON.stringify({ name: '每日整理', title: persistent ? '持续整理' : '每日整理 · 2026-11-29', group_id: chosenGroup, new_group_label: chosenGroup ? null : '整理记录' });
    } else if (messages.includes('Black Box completion review.')) {
      kind = 'review';
      const userText = request.messages.flatMap(m => typeof m.content === 'string' ? [m.content] : m.content.map(c => c.text || '')).join('\n');
      const id = userText.match(/"run_id":"([^"]+)"/)[1];
      const hash = userText.match(/"report_sha256":"([^"]+)"/)[1];
      text = JSON.stringify({ run_id: id, report_sha256: hash, complete: true, missing: [] });
    }
    requests.push({ kind, model: request.model, tools: (request.tools || []).map(t => t.name), messages: request.messages.length });
    const usage = { input_tokens: 1000, output_tokens: 80, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
    const message = { id: randomUUID(), type: 'message', role: 'assistant', model: request.model, content: [], stop_reason: null, usage };
    if (!request.stream) { res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ ...message, content: [{ type: 'text', text }], stop_reason: 'end_turn' })); return; }
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const event = (type, value) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...value })}\n\n`);
    event('message_start', { message });
    event('content_block_start', { index: 0, content_block: { type: 'text', text: '' } });
    event('content_block_delta', { index: 0, delta: { type: 'text_delta', text } });
    event('content_block_stop', { index: 0 });
    event('message_delta', { delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 80 } });
    event('message_stop', {}); res.end();
  } catch (error) { res.writeHead(500).end(String(error)); }
});
await new Promise(done => server.listen(0, '127.0.0.1', done));
save(join(data, 'providers.json'), { version: 4, defaultApi: 'fixture', defaultMainModel: 'haiku', defaultAuxiliaryModel: 'haiku', activeProviderId: 'fixture', providers: [{
  id: 'fixture', name: 'Loopback fixture', baseUrl: `http://127.0.0.1:${server.address().port}`, apiFormat: 'anthropic', apiKey: 'fixture-only', credentialState: 'configured',
  modelMappings: [{ tier: 'haiku', providerModel: 'claude-haiku-4-5-20251001' }], extraEnv: { CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1' }, createdAt: 0, updatedAt: 0,
}] });
const env = { ...process.env };
for (const key of Object.keys(env)) if (/^(ANTHROPIC_|CLAUDE_|BLACKBOX_|OPENAI_|AWS_|GOOGLE_|AZURE_)/.test(key)) delete env[key];
Object.assign(env, { HOME: home, CFFIXED_USER_HOME: home, XDG_CONFIG_HOME: join(home, '.config'), XDG_CACHE_HOME: join(home, '.cache'), XDG_DATA_HOME: join(home, '.local/share'),
  BLACKBOX_CLAUDE_CONFIG_DIR: join(home, '.claude'), CLAUDE_CONFIG_DIR: join(home, '.claude'), BLACKBOX_AUTOMATION_HOME: data,
  BLACKBOX_DEV_ISOLATION_ROOT: workspace, BLACKBOX_DEV_PROFILE_ROOT: home, BLACKBOX_EXTERNAL_EXECUTION_ROOT: root, BLACKBOX_AUTOMATION_TIMEOUT_SECS: '60',
  BLACKBOX_DEV_CREDENTIAL_STORE_FILE: join(data, 'credentials-fixture.json'), DISABLE_TELEMETRY: '1', DISABLE_ERROR_REPORTING: '1', DISABLE_AUTOUPDATER: '1', });
writeFileSync(join(home, '.blackbox-dev-isolated-profile'), 'blackbox-dev-isolated-profile-v1\n');
let invocation = 0;
async function command(...args) {
  const index = ++invocation;
  const result = await new Promise((done, fail) => {
    const child = spawn(binary, ['--automation-tool', ...args], { cwd: workspace, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '', stderr = '';
    child.stdout.on('data', b => stdout += b); child.stderr.on('data', b => stderr += b);
    const timer = setTimeout(() => child.kill('SIGTERM'), 90000);
    child.on('error', fail); child.on('close', code => { clearTimeout(timer); done({ code, stdout, stderr }); });
  });
  save(join(root, `command-${index}.json`), { args, ...result });
  assert.equal(result.code, 0, result.stderr);
  return JSON.parse(result.stdout);
}
const definition = { version: 1, id: 'organization-smoke', kind: 'cron', name: '初始任务', prompt: 'Return AUTOMATION_PRESENTATION_OK.', status: 'PAUSED',
  rrule: 'FREQ=DAILY;BYHOUR=5;BYMINUTE=0;BYSECOND=0', execution_environment: 'local', target: { type: 'project', projectId: workspace }, cwds: [workspace],
  presentation: { name_mode: 'auto', title_mode: 'auto', title_template: '{name} · {date}', group_mode: 'auto', group_id: null, allow_group_creation: true, conversation_mode: 'reuse' } };
async function upsert() { save(join(root, 'definition.json'), definition); return command('upsert', join(root, 'definition.json')); }
async function run(id = definition.id) {
  await command('run', id);
  let rows = await command('runs', id), result = rows[0];
  if (result.status === 'REVIEW_PENDING') result = await command('recheck', result.runId);
  assert.equal(result.status, 'SUCCEEDED', JSON.stringify(result));
  return result;
}
const metadata = () => JSON.parse(readFileSync(join(data, 'session_metadata.json')));
try {
  await upsert();
  const preview = await command('presentation', definition.id);
  assert.equal(preview.used_model, true, JSON.stringify(preview));
  assert.equal(preview.name, '每日整理');
  checks.modelPreview = true;
  const first = await run();
  chosenGroup = metadata().groups[0].id;
  const second = await run(); // separate native app process exercises restart binding
  assert.equal(first.sessionId, second.sessionId);
  assert.notEqual(first.runId, second.runId);
  assert.equal(metadata().groups.length, 1);
  assert.deepEqual(metadata().groups[0].sessionIds, [first.sessionId]);
  checks.reuseAcrossProcesses = true; checks.groupDeduplication = true;
  const projectFiles = readdirSync(join(home, '.claude/projects'), { recursive: true }).filter(p => p.endsWith(first.sessionId + '.jsonl'));
  assert.equal(projectFiles.length, 1);
  const lines = readFileSync(join(home, '.claude/projects', projectFiles[0]), 'utf8');
  assert.ok((lines.match(/AUTOMATION_PRESENTATION_OK/g) || []).length >= 4);
  checks.appendedTranscript = true;
  for (const r of [first, second]) assert.ok(existsSync(join(data, 'run-contracts', `${r.runId}.json`)));
  checks.separateRunContracts = true;
  definition.presentation.conversation_mode = 'new';
  definition.presentation.name_mode = 'fixed'; definition.name = '固定排程';
  definition.presentation.title_mode = 'fixed'; definition.presentation.title_template = '我固定的标题';
  definition.presentation.group_mode = 'fixed'; definition.presentation.group_id = chosenGroup;
  await upsert(); const third = await run();
  assert.notEqual(third.sessionId, first.sessionId);
  assert.equal(metadata().customPreviews[third.sessionId], '我固定的标题');
  checks.fixedNamesAndGroup = true; checks.newConversation = true;
  definition.presentation.conversation_mode = 'reuse'; definition.target_thread_id = third.sessionId;
  await upsert(); const fourth = await run();
  assert.equal(fourth.sessionId, third.sessionId); checks.selectExistingConversation = true;
  malformed = true; definition.presentation.title_mode = 'auto';
  await upsert(); const fallback = await command('presentation', definition.id);
  assert.equal(fallback.used_model, false); assert.ok(fallback.warning); assert.equal(fallback.title, '固定排程');
  const fifth = await run(); assert.equal(fifth.sessionId, third.sessionId);
  checks.modelFailureFallback = true;
  assert.ok(requests.filter(r => r.kind === 'presentation').every(r => r.tools.length === 0));
  checks.namingHasNoTools = true;
  definition.status = 'ACTIVE';
  definition.rrule = 'FREQ=MINUTELY;INTERVAL=1';
  await upsert();
  execFileSync('sqlite3', [join(data, 'automations.sqlite'), "UPDATE automations SET next_run_at=42 WHERE id='organization-smoke'"]);
  definition.name = '改名保留排程';
  assert.equal((await upsert()).nextRunAt, 42);
  checks.renamePreservesDueTime = true;
  if (process.argv.includes('--scheduler')) {
    malformed = false;
    // The GUI's own scheduler claims the overdue trigger and resumes the same UUID.
    const app = spawn(binary, [], { cwd: workspace, env, stdio: ['ignore', 'ignore', 'pipe'] });
    let log = ''; app.stderr.on('data', b => log += b);
    try {
      const deadline = Date.now() + 80000;
      let automatic;
      while (Date.now() < deadline && app.exitCode === null) {
        await new Promise(done => setTimeout(done, 1000));
        automatic = (await command('runs', definition.id)).find(r => r.scheduledAt === 42 && r.status === 'SUCCEEDED');
        if (automatic) break;
      }
      assert.ok(automatic, 'Native scheduler did not complete the overdue run');
      assert.equal(automatic.sessionId, third.sessionId);
      checks.nativeScheduledTrigger = true;
    } finally {
      if (app.exitCode === null) { app.kill('SIGTERM'); await new Promise(done => app.once('close', done)); }
      writeFileSync(join(root, 'scheduler-app.log'), log);
    }
  }
  save(join(root, 'report.json'), { passed: true, checks, requests, binary, binarySha256: createHash('sha256').update(readFileSync(binary)).digest('hex'), externalModelCalls: 0 });
  console.log(JSON.stringify({ root, checks, passed: true }));
} finally { server.closeAllConnections(); server.close(); }
