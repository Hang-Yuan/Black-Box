#!/usr/bin/env node
// Native /compact contract: custom focus, repeat compaction and disk resume.
// Only synthetic data and a loopback provider. No production credentials/tasks.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdirSync, readFileSync, writeFileSync, realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';

const output = resolve(process.env.BLACKBOX_COMPACTION_SMOKE_OUTPUT);
const cli = realpathSync(process.env.BLACKBOX_COMPACTION_SMOKE_CLI);
const control = process.env.BLACKBOX_COMPACTION_SMOKE_CONTROL === '1';
const profile = join(output, 'profile'), workspace = join(output, 'workspace');
for (const path of [profile, workspace, join(profile, '.claude')]) mkdirSync(path, { recursive: true });
const marker = 'SYNTHETIC_COMPACT_MARKER_42';
const focus = 'PRESERVE_PENDING_APPROVAL_17';
const summary = `<summary>The marker is ${marker}. ${focus}: deployment requires a user answer. Receipt DONE_23 proves the file was already written; do not repeat it. No external actions are authorized.</summary>`;
const calls = [];
const server = createServer(async (request, response) => {
  let body = ''; for await (const chunk of request) body += chunk;
  if (request.url?.includes('count_tokens')) {
    response.setHeader('content-type', 'application/json'); response.end('{"input_tokens":12000}'); return;
  }
  if (!request.url?.includes('/messages')) { response.writeHead(404).end(); return; }
  const payload = JSON.parse(body);
  const messages = payload.messages ?? [];
  const content = messages.at(-1)?.content;
  const text = typeof content === 'string' ? content : (content ?? []).filter(x => x.type === 'text').map(x => x.text).join('\n');
  const compact = /detailed summary|summary of the conversation|summarize the conversation/i.test(text);
  const requestsAnalysis = /wrap your analysis|<analysis>|<thinking>/i.test(text);
  const refused = compact && requestsAnalysis;
  calls.push({ compact, requestsAnalysis, focusPresent: text.includes(focus),
    budgetPresent: text.includes('4000 tokens'), messageCount: messages.length,
    markerInContext: JSON.stringify(messages).includes(marker), refused });
  const id = `msg_fixture_${calls.length}`;
  const answer = compact ? summary : `SMOKE_COMPLETE ${marker}`;
  const usage = { input_tokens: 12000, output_tokens: 80, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
  const stop = refused ? 'refusal' : 'end_turn';
  const stopDetails = refused ? { stop_details: { type: 'refusal', category: 'reasoning_extraction' } } : {};
  const message = { id, type: 'message', role: 'assistant', model: payload.model,
    content: refused ? [] : [{ type: 'text', text: answer }], stop_reason: stop, ...stopDetails, usage };
  if (!payload.stream) {
    response.setHeader('content-type', 'application/json'); response.end(JSON.stringify(message)); return;
  }
  response.writeHead(200, { 'content-type': 'text/event-stream' });
  const event = (type, value) => response.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...value })}\n\n`);
  event('message_start', { message: { ...message, content: [], stop_reason: null } });
  if (!refused) {
    event('content_block_start', { index: 0, content_block: { type: 'text', text: '' } });
    event('content_block_delta', { index: 0, delta: { type: 'text_delta', text: answer } });
    event('content_block_stop', { index: 0 });
  }
  event('message_delta', { delta: { stop_reason: stop, stop_sequence: null, ...stopDetails }, usage: { output_tokens: 80 } });
  event('message_stop', {}); response.end();
});
await new Promise(done => server.listen(0, '127.0.0.1', done));
const session = randomUUID();
const env = { PATH: process.env.PATH, TMPDIR: process.env.TMPDIR || '/tmp', LANG: 'en_US.UTF-8',
  HOME: profile, CFFIXED_USER_HOME: profile, CLAUDE_CONFIG_DIR: join(profile, '.claude'),
  ANTHROPIC_API_KEY: 'offline-fixture-key', ANTHROPIC_BASE_URL: `http://127.0.0.1:${server.address().port}`,
  DISABLE_TELEMETRY: '1', DISABLE_ERROR_REPORTING: '1', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
  ...(control ? {} : { CLAUDE_CODE_CURRIED_TRINKET: readFileSync(new URL('../src-tauri/resources/compaction-summary.txt', import.meta.url), 'utf8').replace('{{budget}}', '4000') }),
};
const baseArgs = ['-p', '--model', 'claude-opus-5-5', '--input-format', 'stream-json', '--output-format', 'stream-json',
  '--verbose', '--permission-mode', 'dontAsk', '--tools', '', '--setting-sources', '', '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}'];
async function run(label, prompts, resume = false) {
  const child = spawn(cli, [...baseArgs, resume ? '--resume' : '--session-id', session], { cwd: workspace, env, stdio: ['pipe', 'pipe', 'pipe'] });
  let stdout = '', stderr = '', partial = '', next = 0; const events = [];
  const send = () => child.stdin.write(JSON.stringify({ type: 'user', message: { role: 'user', content: prompts[next++] },
    session_id: session, parent_tool_use_id: null }) + '\n');
  send();
  child.stdout.on('data', chunk => {
    stdout += chunk; partial += chunk; const lines = partial.split('\n'); partial = lines.pop();
    for (const line of lines) {
      let event; try { event = JSON.parse(line); } catch { continue; } events.push(event);
      if (event.type === 'result') { if (next < prompts.length) send(); else child.stdin.end(); }
    }
  });
  child.stderr.on('data', chunk => { stderr += chunk; });
  const timer = setTimeout(() => child.kill('SIGTERM'), 90000);
  const code = await new Promise((done, reject) => { child.on('close', done); child.on('error', reject); });
  clearTimeout(timer);
  writeFileSync(join(output, `${label}-stream.jsonl`), stdout); writeFileSync(join(output, `${label}-stderr.log`), stderr);
  assert.equal(code, 0); assert.equal(events.filter(x => x.type === 'result').length, prompts.length);
  return events;
}
try {
  const events = await run('commands', [
    `Preserve ${marker}. ${focus}: wait for approval. DONE_23: file already written. Synthetic facts: ` + Array.from({ length: 400 }, (_, i) => `Item ${i}: value ${i}.`).join(' '),
    `/compact Keep ${focus} and the completed receipt.`, 'Report the preserved marker.',
    `/compact Keep ${focus} and the completed receipt.`, 'Report the preserved marker.',
  ]);
  const resumed = await run('resumed', ['Report the preserved marker.'], true);
  const summaries = calls.filter(x => x.compact);
  const boundaries = events.filter(x => x.type === 'system' && x.subtype === 'compact_boundary');
  const report = { cli, session, control, calls, boundaries,
    resumedSameSession: resumed.some(x => x.session_id === session),
    productionMessagesSent: 0, externalModelCalls: 0 };
  writeFileSync(join(output, 'report.json'), JSON.stringify(report, null, 2));
  assert.equal(summaries.length, 2);
  if (control) {
    assert(summaries.every(x => x.refused)); assert.equal(boundaries.length, 0);
    assert(events.filter(x => x.type === 'result' && x.local_command === 'compact').every(x => /Error during compaction:/.test(x.result)));
  } else {
    assert(summaries.every(x => !x.requestsAnalysis && x.focusPresent && x.budgetPresent));
    assert.equal(boundaries.length, 2);
    assert(boundaries.every(x => x.session_id === session && x.compact_metadata.post_tokens < x.compact_metadata.pre_tokens));
    assert(calls.every(x => x.markerInContext));
    assert(events.filter(x => x.type === 'result').every(x => x.is_error === false && !/Error during compaction:/.test(x.result)));
    assert.equal(report.resumedSameSession, true);
    assert.match(resumed.findLast(x => x.type === 'result').result, /SMOKE_COMPLETE SYNTHETIC_COMPACT_MARKER_42/);
  }
  console.log(JSON.stringify({ ...report, boundaries: boundaries.length, passed: true }, null, 2));
} finally { server.closeAllConnections(); server.close(); }
