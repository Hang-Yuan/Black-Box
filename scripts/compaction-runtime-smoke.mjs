#!/usr/bin/env node
// Offline native CLI exercise. Uses only a loopback fake provider, a fresh
// profile and synthetic fixtures; retains evidence and never touches live tasks.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdirSync, readFileSync, writeFileSync, realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';

const output = resolve(process.env.BLACKBOX_COMPACTION_SMOKE_OUTPUT);
const cli = realpathSync(process.env.BLACKBOX_COMPACTION_SMOKE_CLI);
const binary = realpathSync(process.env.BLACKBOX_COMPACTION_SMOKE_BINARY);
const control = process.env.BLACKBOX_COMPACTION_SMOKE_CONTROL === '1';
const profile = join(output, 'profile');
const workspace = join(output, 'workspace');
for (const directory of [profile, workspace, join(profile, '.claude'), join(profile, '.blackbox')]) {
  mkdirSync(directory, { recursive: true });
}
writeFileSync(join(profile, '.blackbox-dev-isolated-profile'), 'blackbox-dev-isolated-profile-v1\n');
writeFileSync(join(workspace, 'fixture.txt'), 'SYNTHETIC_PENDING_ITEM_42\n');
const calls = [];
let complete = false;
let compactSeen = false;
let compactBudgetSeen = false;
const server = createServer(async (request, response) => {
  let body = '';
  for await (const chunk of request) body += chunk;
  if (request.url?.includes('count_tokens')) {
    response.setHeader('content-type', 'application/json');
    response.end(JSON.stringify({ input_tokens: 1000 }));
    return;
  }
  if (!request.url?.includes('/messages')) { response.writeHead(404).end(); return; }
  const payload = JSON.parse(body);
  const messages = payload.messages || [];
  const last = messages.at(-1)?.content;
  const lastText = typeof last === 'string' ? last : (last || []).filter(x => x.type === 'text').map(x => x.text).join('\n');
  const isCompact = lastText.includes('Black Box automatic compaction budget:');
  const isSummary = isCompact || /summari[sz]e|summary of.*conversation|detailed summary/i.test(lastText);
  const requestsAnalysis = /wrap your analysis|<analysis>|<thinking>/i.test(lastText);
  calls.push({ isCompact, isSummary, requestsAnalysis, maxTokens: payload.max_tokens, messageCount: messages.length });
  let content;
  let stop = 'end_turn';
  let inputTokens = 1000;
  if (isSummary) {
    compactSeen = true;
    compactBudgetSeen ||= isCompact && lastText.includes('1000 tokens in total.');
    content = { type: 'text', text: '<summary>Task: read fixture.txt, then report SYNTHETIC_PENDING_ITEM_42. The file was read. Only reporting remains. No business task is authorized.</summary>' };
    // Reproduce the incident when the native summary has no bounded guidance.
    if (!isCompact) stop = 'max_tokens';
  } else if (!complete && !compactSeen && calls.filter(x => !x.isSummary).length === 1) {
    content = { type: 'tool_use', id: 'read_fixture', name: 'Read', input: { file_path: join(workspace, 'fixture.txt') } };
    inputTokens = 180000;
    stop = 'tool_use';
  } else {
    complete = true;
    content = { type: 'text', text: 'SMOKE_COMPLETE SYNTHETIC_PENDING_ITEM_42' };
  }
  calls.at(-1).responseStopReason = stop;
  const id = `msg_${calls.length}`;
  const usage = { input_tokens: inputTokens, output_tokens: 50, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 };
  if (!payload.stream) {
    response.setHeader('content-type', 'application/json');
    response.end(JSON.stringify({ id, type: 'message', role: 'assistant', model: payload.model, content: [content], stop_reason: stop, usage }));
    return;
  }
  response.writeHead(200, { 'content-type': 'text/event-stream' });
  const event = (type, value) => response.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...value })}\n\n`);
  event('message_start', { message: { id, type: 'message', role: 'assistant', model: payload.model, content: [], stop_reason: null, usage } });
  event('content_block_start', { index: 0, content_block: content.type === 'text' ? { type: 'text', text: '' } : { ...content, input: {} } });
  event('content_block_delta', { index: 0, delta: content.type === 'text' ? { type: 'text_delta', text: content.text } : { type: 'input_json_delta', partial_json: JSON.stringify(content.input) } });
  event('content_block_stop', { index: 0 });
  event('message_delta', { delta: { stop_reason: stop, stop_sequence: null }, usage: { output_tokens: 50 } });
  event('message_stop', {});
  response.end();
});
await new Promise(done => server.listen(0, '127.0.0.1', done));
const env = {
  PATH: process.env.PATH, TMPDIR: process.env.TMPDIR || '/tmp', LANG: 'en_US.UTF-8',
  HOME: profile, CFFIXED_USER_HOME: profile,
  BLACKBOX_DEV_PROFILE_ROOT: profile, BLACKBOX_DEV_ISOLATION_ROOT: workspace,
  CLAUDE_CONFIG_DIR: join(profile, '.claude'), BLACKBOX_CLAUDE_CONFIG_DIR: join(profile, '.claude'),
  ANTHROPIC_API_KEY: 'offline-fixture-key', ANTHROPIC_BASE_URL: `http://127.0.0.1:${server.address().port}`,
  DISABLE_TELEMETRY: '1', DISABLE_ERROR_REPORTING: '1', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
  CLAUDE_CODE_AUTO_COMPACT_WINDOW: '100000', BLACKBOX_COMPACT_SUMMARY_TOKENS: '1000',
  CLAUDE_CODE_MAX_OUTPUT_TOKENS: '32000',
  ...(control ? {} : { CLAUDE_CODE_CURRIED_TRINKET: readFileSync(new URL('../src-tauri/resources/compaction-summary.txt', import.meta.url), 'utf8').replace('{{budget}}', '1000') }),
};
const settings = { hooks: { PreCompact: control ? [] : [{ matcher: 'auto', hooks: [{ type: 'command', command: binary, args: ['--compaction-hook'], timeout: 5 }] }] } };
const args = ['-p', 'Read fixture.txt, then report its marker. This is a synthetic offline test.', '--model', 'claude-sonnet-4-6',
  '--output-format', 'stream-json', '--verbose', '--max-turns', '5', '--tools', 'Read', '--allowedTools', 'Read',
  '--permission-mode', 'dontAsk', '--setting-sources', '', '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}',
  '--settings', JSON.stringify(settings), '--session-id', randomUUID()];
const child = spawn(cli, args, { cwd: workspace, env, stdio: ['ignore', 'pipe', 'pipe'] });
let stdout = '', stderr = '';
child.stdout.on('data', chunk => { stdout += chunk; });
child.stderr.on('data', chunk => { stderr += chunk; });
const timeout = setTimeout(() => child.kill('SIGTERM'), 90000);
try {
  const code = await new Promise((done, reject) => { child.on('error', reject); child.on('close', done); });
  writeFileSync(join(output, 'stream.jsonl'), stdout);
  writeFileSync(join(output, 'stderr.log'), stderr);
  const events = stdout.split('\n').filter(Boolean).map(line => { try { return JSON.parse(line); } catch { return {}; } });
  const result = events.findLast(event => event.type === 'result');
  const report = { code, cli, control, calls, compactSeen, compactBudgetSeen,
    boundarySeen: events.some(event => event.type === 'system' && event.subtype === 'compact_boundary'),
    resultSucceeded: result?.is_error === false && result?.result?.includes('SMOKE_COMPLETE'),
    firstToolCallCount: events.filter(event => event.type === 'assistant').flatMap(event => event.message?.content || []).filter(block => block.type === 'tool_use').length,
    productionTaskRuns: 0, externalModelCalls: 0 };
  writeFileSync(join(output, 'report.json'), JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));
  if (control) {
    assert.equal(compactSeen, true);
    assert.equal(compactBudgetSeen, false);
    assert(calls.some(call => call.responseStopReason === 'max_tokens'));
    // Newer native CLIs may recover the injected overflow themselves. The
    // control records that behavior rather than requiring the older failure.
  } else {
    assert.equal(code, 0);
    assert.equal(compactBudgetSeen, true, 'Native compactor must receive the hook instructions');
    assert.equal(report.boundarySeen, true, 'Native compaction must complete');
    assert.equal(report.resultSucceeded, true, 'Original task must continue after compaction');
    assert.equal(report.firstToolCallCount, 1, 'Completed work must not be replayed');
    assert(calls.filter(call => call.isSummary).every(call => !call.requestsAnalysis), 'Summary must request work facts only');
    assert(!calls.some(call => call.responseStopReason === 'max_tokens'));
  }
} finally {
  clearTimeout(timeout);
  server.closeAllConnections();
  server.close();
}
