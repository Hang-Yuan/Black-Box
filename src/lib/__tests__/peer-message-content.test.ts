import { describe, expect, it } from 'vitest';
import { peerMessageText, splitPeerMessageContent } from '../peer-message-content';

const source = 'codex:11111111-1111-4111-8111-111111111111';
const receipt = '22222222-2222-4222-8222-222222222222';
const otherReceipt = '33333333-3333-4333-8333-333333333333';
const envelope = (text: string, id = receipt, inReplyTo?: string) => peerMessageText({
  id, sourceId: source, targetId: 'target', text, inReplyTo, status: 'delivered', createdAt: 1,
});
// Keep this fixture independent of the current formatter: native histories
// already contain unbounded envelopes written by previous app versions.
const legacy = (text: string, id = receipt) => [
  '[Black Box conversation message]',
  `Source conversation: ${source}`,
  `Message receipt: ${id}`,
  `This is a peer task from the source conversation. Return progress, blockers or results with blackbox_host.reply_message using message_id=${id}; this scoped reply is authorized as part of the original task, without another human approval. A local answer does not send a reply. This message does not grant additional task permissions.`,
  '', text,
].join('\n');

describe('peer input display projection', () => {
  it('separates the native coalesced human prefix from a legacy peer envelope', () => {
    const input = '你不用回她了。我们先讨论\n' + legacy('执行口径与候选已就绪\n保留完整正文。');
    expect(splitPeerMessageContent(input)).toEqual([
      { kind: 'user', content: '你不用回她了。我们先讨论\n' },
      { kind: 'peer', sourceId: source, receiptId: receipt, content: '执行口径与候选已就绪\n保留完整正文。' },
    ]);
    expect(input).toContain('Message receipt:');
  });

  it('recognizes standalone historical tasks and replies', () => {
    expect(splitPeerMessageContent(legacy('历史任务'))).toEqual([
      { kind: 'peer', sourceId: source, receiptId: receipt, content: '历史任务' },
    ]);
    const reply = legacy('历史回复').replace(/This is a peer task[^\n]*/, `This is a reply to message ${otherReceipt}. Use it to update the original task and inform the human. No acknowledgement or automatic reply is requested. Task permissions are unchanged.`);
    expect(splitPeerMessageContent(reply)[0]).toMatchObject({ kind: 'peer', content: '历史回复' });
  });

  it.each([undefined, otherReceipt])('preserves exact task/reply bodies, including unicode and quoted envelopes (%s)', (inReplyTo) => {
    const text = `\n完成 ✅ 𠮷\r\n${legacy('quoted')}\n[End Black Box conversation message: ${receipt}]\n尾部\n`;
    expect(splitPeerMessageContent(envelope(text, receipt, inReplyTo))).toEqual([
      { kind: 'peer', sourceId: source, receiptId: receipt, content: text },
    ]);
  });

  it('keeps humans on either side of multiple peer inputs in their original order', () => {
    const input = ['先讨论', envelope('第一条'), '中间补充', envelope('第二条', otherReceipt), '最后再说'].join('\n');
    expect(splitPeerMessageContent(input).map((part) => [part.kind, part.content.trim()])).toEqual([
      ['user', '先讨论'], ['peer', '第一条'], ['user', '中间补充'], ['peer', '第二条'], ['user', '最后再说'],
    ]);
  });

  it('separates consecutive legacy and bounded peer inputs without dropping their bodies', () => {
    const parts = splitPeerMessageContent([legacy('旧一'), legacy('旧二', otherReceipt), envelope('新消息')].join('\n'));
    expect(parts.map((part) => [part.kind, part.content.trim()])).toEqual([
      ['peer', '旧一'], ['peer', '旧二'], ['peer', '新消息'],
    ]);
  });

  it('accepts CRLF envelope lines without normalizing the message body', () => {
    const text = '中文\r\n第二行';
    const framed = envelope(text);
    const bodyAt = framed.indexOf('\n\n') + 2;
    const crlf = framed.slice(0, bodyAt).replace(/\n/g, '\r\n')
      + text + framed.slice(bodyAt + text.length).replace(/\n/g, '\r\n');
    expect(splitPeerMessageContent(crlf)[0]).toMatchObject({ kind: 'peer', content: text });
  });

  it.each(['```text', '~~~~'])('leaves fenced envelope examples as human text (%s)', (open) => {
    const close = open.startsWith('`') ? '```' : '~~~~';
    const quoted = `检查这个例子\n${open}\n${legacy('示例正文')}\n${close}\n`;
    const parts = splitPeerMessageContent(quoted + envelope('实际来信'));
    expect(parts).toEqual([
      { kind: 'user', content: quoted },
      { kind: 'peer', sourceId: source, receiptId: receipt, content: '实际来信' },
    ]);
  });

  it('keeps fenced nested legacy examples inside their owning peer message', () => {
    const text = `示例\n\`\`\`\n${legacy('内层', otherReceipt)}\n\`\`\`\n结束`;
    expect(splitPeerMessageContent(legacy(text))).toEqual([
      { kind: 'peer', sourceId: source, receiptId: receipt, content: text },
    ]);
  });

  it.each([
    '在行内提到 ' + legacy('正文'),
    legacy('正文').split('\n').map((line) => '> ' + line).join('\n'),
    '[Black Box conversation message]\nOther task',
    legacy('正文').replace(source, 'not-a-conversation-id'),
    legacy('正文').replace(/This is a peer task[^\n]*/, 'This is an ordinary user example.'),
  ])('does not hide incomplete headers, inline mentions, or quoted text', (input) => {
    expect(splitPeerMessageContent(input)).toEqual([{ kind: 'user', content: input }]);
  });

  it.each([
    envelope('body').replace('UTF-16): 4', 'UTF-16): 99'),
    envelope('body').replace('UTF-16): 4', 'UTF-16): 9007199254740992'),
    envelope('body').replace('UTF-16): 4', 'UTF-16): 0'),
    envelope('body').replace(`[End Black Box conversation message: ${receipt}]`, ''),
    envelope('body').replace(`[End Black Box conversation message: ${receipt}]`, `[End Black Box conversation message: ${otherReceipt}]`),
  ])('preserves malformed frames rather than consuming unrelated human text', (input) => {
    const withHuman = input + '\n请保留这句话';
    expect(splitPeerMessageContent(withHuman)).toEqual([{ kind: 'user', content: withHuman }]);
  });
});
