#!/usr/bin/env node
// Native CLI boundary test, without a model service or the production profile.
// The scheduler argument and progress guards are covered by its Rust tests;
// this probe checks native num_turns and session identity beyond both old caps.
import { createServer } from 'node:http';
import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const cli = realpathSync(process.env.BLACKBOX_SMOKE_NATIVE_CLI || process.argv[2] || '');
const root = resolve(process.env.BLACKBOX_SMOKE_OUTPUT_DIR || process.argv[3] || '');
const toolTurns = Number(process.argv[4] || 721);
if (!cli || !root || !Number.isSafeInteger(toolTurns) || toolTurns <= 720 || toolTurns > 2000) {
  throw Error('Provide an explicit CLI, fresh output directory and 721–2000 tool turns');
}
if (existsSync(root)) throw Error('Refusing to reuse probe evidence');
mkdirSync(root, { recursive: true });
const config = join(root, 'claude-config');
const workspace = join(root, 'workspace');
mkdirSync(config); mkdirSync(workspace);
const save = (file, value) => writeFileSync(join(root, file), JSON.stringify(value, null, 2) + '\n', { mode: 0o600 });
const fixture = join(workspace, 'fixture.txt');
writeFileSync(fixture, 'LONG_RUN_FIXTURE\n');
save('mcp.json', { mcpServers: {} });
const session = randomUUID();
const requests = [];
let reads = 0;
function reply(res, request, content) {
  const stop = content.type === 'tool_use' ? 'tool_use' : 'end_turn';
  const usage = { input_tokens: 1000, output_tokens: 30, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 };
  const message = { id: randomUUID(), type: 'message', role: 'assistant', model: request.model, content: [], stop_reason: null, usage };
  if (!request.stream) {
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ ...message, content: [content], stop_reason: stop }));
    return;
  }
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  const event = (type, data) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
  event('message_start', { message });
  event('content_block_start', { index: 0, content_block: content.type === 'text' ? { type: 'text', text: '' } : { ...content, input: {} } });
  event('content_block_delta', { index: 0, delta: content.type === 'text' ? { type: 'text_delta', text: content.text } : { type: 'input_json_delta', partial_json: JSON.stringify(content.input) } });
  event('content_block_stop', { index: 0 });
  event('message_delta', { delta: { stop_reason: stop, stop_sequence: null }, usage: { output_tokens: 30 } });
  event('message_stop', {});
  res.end();
}
const server = createServer(async (req, res) => {
  try {
    let body = '';
    for await (const chunk of req) body += chunk;
    if (req.url.includes('count_tokens')) { res.end(JSON.stringify({ input_tokens: 1000 })); return; }
    if (!req.url.includes('/messages')) { res.writeHead(404).end(); return; }
    const request = JSON.parse(body);
    requests.push({ model: request.model, messages: request.messages?.length, tools: (request.tools || []).map(tool => tool.name) });
    if (reads < toolTurns) {
      reads++;
      reply(res, request, { type: 'tool_use', id: `read_${reads}`, name: 'Read', input: { file_path: fixture } });
      if (reads % 100 === 0) console.log(JSON.stringify({ reads }));
    } else reply(res, request, { type: 'text', text: 'LONG_RUN_COMPLETE' });
  } catch (error) { res.writeHead(500).end(String(error)); }
});
await new Promise(resolveReady => server.listen(0, '127.0.0.1', resolveReady));
const env = { ...process.env };
for (const key of Object.keys(env)) {
  if (/^(ANTHROPIC_|CLAUDE_|BLACKBOX_|AWS_|GOOGLE_|GOOGLE_CLOUD_|CLOUD_ML_|VERTEX_|AZURE_|OPENAI_)/.test(key)) delete env[key];
}
Object.assign(env, {
  ANTHROPIC_BASE_URL: `http://127.0.0.1:${server.address().port}`,
  ANTHROPIC_API_KEY: 'offline-fixture-only',
  CLAUDE_CONFIG_DIR: config,
  CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
  DISABLE_TELEMETRY: '1', DISABLE_ERROR_REPORTING: '1', DISABLE_AUTOUPDATER: '1',
});
const args = ['-p', 'Read fixture.txt and report LONG_RUN_COMPLETE when finished.',
  '--bare', '--setting-sources', '', '--tools', 'Read', '--allowedTools', 'Read',
  '--strict-mcp-config', '--mcp-config', join(root, 'mcp.json'), '--no-chrome',
  '--permission-mode', 'dontAsk', '--session-id', session, '--effort', 'low',
  '--model', 'claude-haiku-4-5-20251001', '--output-format', 'stream-json', '--verbose'];
save('arguments.json', args);
const started = Date.now();
let stdout = '', stderr = '', timedOut = false;
let outcome;
try {
  outcome = await new Promise((resolveRun, reject) => {
    const child = spawn(cli, args, { cwd: workspace, env, stdio: ['ignore', 'pipe', 'pipe'] });
    child.stdout.on('data', bytes => stdout += bytes);
    child.stderr.on('data', bytes => stderr += bytes);
    const timer = setTimeout(() => { timedOut = true; child.kill('SIGTERM'); }, 300000);
    child.on('error', error => { clearTimeout(timer); reject(error); });
    child.on('close', (code, signal) => { clearTimeout(timer); resolveRun({ code, signal }); });
  });
} finally {
  server.closeAllConnections(); server.close();
  writeFileSync(join(root, 'stream.jsonl'), stdout, { mode: 0o600 });
  writeFileSync(join(root, 'stderr.log'), stderr, { mode: 0o600 });
}
const events = stdout.split('\n').flatMap(line => { try { return [JSON.parse(line)]; } catch { return []; } });
const terminals = events.filter(event => event.type === 'result' && !event.parent_tool_use_id);
const terminal = terminals.at(-1);
const calls = events.flatMap(event => event.message?.content || []).filter(content => content.type === 'tool_use');
const toolResults = events.flatMap(event => event.message?.content || []).filter(content => content.type === 'tool_result');
const checks = {
  nativeExitSuccess: outcome?.code === 0 && !timedOut,
  oneRootTerminal: terminals.length === 1,
  sameSession: terminal?.session_id === session && events.filter(event => event.session_id).every(event => event.session_id === session),
  nativeTurnsBeyond720: terminal?.num_turns > 720,
  allReadsRequested: reads === toolTurns && calls.length === toolTurns,
  readsSucceeded: toolResults.length === toolTurns && toolResults.every(result => !result.is_error),
  completed: terminal?.subtype === 'success' && !terminal?.is_error && terminal?.result === 'LONG_RUN_COMPLETE',
  noTurnLimitArgument: !args.includes('--max-turns'),
  onlyReadTool: requests.every(request => request.tools.every(tool => tool === 'Read')),
};
const report = { scope: 'native CLI with deterministic loopback model; scheduler integration is separate',
  cliVersion: spawnSync(cli, ['--version'], { encoding: 'utf8', env }).stdout.trim(),
  cliSha256: createHash('sha256').update(readFileSync(cli)).digest('hex'),
  externalModelCalls: 0, cliInvocations: 1, durationMs: Date.now() - started, toolTurns,
  nativeNumTurns: terminal?.num_turns, outcome, checks, passed: Object.values(checks).every(Boolean), requests };
save('report.json', report);
console.log(JSON.stringify({ root, nativeNumTurns: terminal?.num_turns, checks, passed: report.passed }));
if (!report.passed) process.exitCode = 1;
