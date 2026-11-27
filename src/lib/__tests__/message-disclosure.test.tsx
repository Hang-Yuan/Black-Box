import { beforeEach, describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { MessageBubble } from '../../components/chat/MessageBubble';
import { useSessionStore } from '../../stores/sessionStore';
import { useSettingsStore } from '../../stores/settingsStore';
import type { ChatMessage } from '../../stores/chatStore';
import { parseUserMessageContent } from '../user-message-content';
import { peerMessageText } from '../conversation-message-delivery';
import { parseSessionMessages } from '../session-loader';

// Server rendering otherwise reads Zustand's initial snapshot, before the
// session-name fixture is loaded. Exercise the selector against the fixture.
vi.mock('../../stores/sessionStore', async (original) => {
  const actual = await original<typeof import('../../stores/sessionStore')>();
  return { ...actual, useSessionStore: Object.assign(
    (selector: (state: ReturnType<typeof actual.useSessionStore.getState>) => unknown) =>
      selector(actual.useSessionStore.getState()), actual.useSessionStore,
  ) };
});

const source = '11111111-1111-4111-8111-111111111111';
const receipt = '22222222-2222-4222-8222-222222222222';
const message = (content: string): ChatMessage => ({
  id: receipt, role: 'user', type: 'text', timestamp: 1, content,
});

describe('conversation message disclosures', () => {
  it('recognizes Codex origins and keeps cross-app messages collapsed', () => {
    const content = peerMessageText({ id: receipt, sourceId: 'codex:' + source, targetId: 'target',
      text: 'External '.repeat(150) + 'HIDDEN_END', status: 'delivered', createdAt: 1 });
    const html = renderToStaticMarkup(<MessageBubble message={message(content)} />);
    expect(html).toContain('data-testid="peer-message"');
    expect(html).toContain('aria-expanded="false"');
    expect(html).not.toContain('HIDDEN_END');
    expect(html).not.toContain('Source conversation:');
  });
  beforeEach(() => {
    useSettingsStore.setState({ locale: 'zh' });
    useSessionStore.setState({ customPreviews: { [source]: '设计讨论' }, sessions: [] });
  });

  it('starts forwarded messages collapsed with a bounded preview and source', () => {
    const text = 'Long forwarded line '.repeat(100) + 'FULL_BODY_END';
    const content = peerMessageText({ id: receipt, sourceId: source, targetId: 'target',
      text, status: 'delivered', createdAt: 1 });
    const html = renderToStaticMarkup(<MessageBubble message={message(content)} />);
    expect(html).toContain('设计讨论');
    expect(html).toContain('aria-expanded="false"');
    expect(html).toContain('展开消息');
    expect(html).not.toContain('FULL_BODY_END');
    expect(html).not.toContain('Source conversation:');
    expect(content).toContain(text); // the delivery envelope remains complete
  });

  it('bounds a long single-line ordinary message as well as multiline input', () => {
    const html = renderToStaticMarkup(<MessageBubble message={message('A'.repeat(900) + 'TAIL_END')} />);
    expect(html).toContain('展开全部');
    expect(html).not.toContain('TAIL_END');
  });

  it('keeps correlated replies collapsed without exposing the delivery policy', () => {
    const content = peerMessageText({ id: receipt, sourceId: source, targetId: 'target',
      text: 'Returned result', status: 'delivered', createdAt: 1, inReplyTo: source });
    const html = renderToStaticMarkup(<MessageBubble message={message(content)} />);
    expect(html).toContain('data-testid="peer-message"');
    expect(html).toContain('Returned result');
    expect(html).not.toContain('No acknowledgement');
    expect(html).not.toContain('Message receipt');
  });

  it('renders a native coalesced historical record as human text plus a collapsed peer card', () => {
    const legacyEnvelope = [
      '[Black Box conversation message]', `Source conversation: codex:${source}`, `Message receipt: ${receipt}`,
      `This is a peer task from the source conversation. Return progress with blackbox_host.reply_message using message_id=${receipt}.`,
      '', '执行口径与候选已就绪。' + '完整正文。'.repeat(100) + 'HIDDEN_END',
    ].join('\n');
    const content = '你不用回她了。我们先讨论\n' + legacyEnvelope;
    const nativeId = '44444444-4444-4444-8444-444444444444';
    const loaded = parseSessionMessages([
      { type: 'queue-operation', operation: 'enqueue', content: '你不用回她了。我们先讨论', timestamp: 1 },
      { type: 'queue-operation', operation: 'enqueue', content: legacyEnvelope, timestamp: 2 },
      { type: 'user', uuid: nativeId, timestamp: 3, message: { role: 'user', content } },
    ]);
    expect(loaded.messages).toHaveLength(1);
    expect(loaded.messages[0]).toMatchObject({ id: nativeId, checkpointUuid: nativeId, content });
    const html = renderToStaticMarkup(<MessageBubble message={loaded.messages[0]} />);
    expect(html.match(/data-testid="user-message"/g)).toHaveLength(1);
    expect(html.match(/data-testid="peer-message"/g)).toHaveLength(1);
    expect(html.indexOf('你不用回她了。我们先讨论')).toBeLessThan(html.indexOf('data-testid="peer-message"'));
    expect(html).toContain('执行口径与候选已就绪。');
    expect(html).toContain('aria-expanded="false"');
    for (const hidden of ['Source conversation:', 'Message receipt:', 'blackbox_host.reply_message', 'HIDDEN_END']) {
      expect(html).not.toContain(hidden);
    }
    expect(loaded.messages[0].content).toBe(content); // Display leaves native data/checkpoints intact.
  });

  it('gives consecutive peer cards separate disclosures and preserves surrounding humans and attachments', () => {
    const first = peerMessageText({ id: receipt, sourceId: source, targetId: 'target',
      text: '第一条', status: 'delivered', createdAt: 1 });
    const second = peerMessageText({ id: source, sourceId: 'codex:' + source, targetId: 'target',
      text: '第二条', status: 'delivered', createdAt: 2 });
    const content = ['先讨论', first, second, '稍后再答'].join('\n');
    const html = renderToStaticMarkup(<MessageBubble message={{ ...message(content),
      attachments: [{ name: 'notes.md', path: '/workspace/notes.md', isImage: false }], isSteer: true,
    }} deliveryLabel="已引导" />);
    expect(html.match(/data-testid="user-message"/g)).toHaveLength(2);
    expect(html.match(/data-testid="peer-message"/g)).toHaveLength(2);
    expect(html.match(/data-testid="peer-message-toggle"[^>]*aria-expanded="false"/g)).toHaveLength(2);
    const controls = [...html.matchAll(/aria-controls="(peer-body-[^"]+)"/g)].map((match) => match[1]);
    expect(new Set(controls).size).toBe(2);
    expect(html.match(/data-testid="message-attachment"/g)).toHaveLength(1);
    expect(html.match(/已引导/g)).toHaveLength(1);
    const positions = ['先讨论', '第一条', '第二条', '稍后再答'].map((text) => html.indexOf(text));
    expect(positions).toEqual([...positions].sort((a, b) => a - b));
    for (const hidden of ['Body length', 'End Black Box', 'Source conversation:', 'Message receipt:', 'blackbox_host.reply_message']) {
      expect(html).not.toContain(hidden);
    }
  });

  it('shows originals while placing generated crops inside a closed disclosure', () => {
    const crop = '/workspace/.blackbox/tmp/named-detail-1-x0-y0_17923131058771.png';
    const parsed = parseUserMessageContent(`Look\n\n[Attached files]\n/Desktop/named.png\nRead the original for layout. For small text, read only the relevant original-resolution detail crops (source x/y coordinates in filenames):\n${crop}`);
    const html = renderToStaticMarkup(<MessageBubble message={{ ...message(parsed.content), attachments: parsed.attachments }} />);
    expect(html).toContain('图片细节 · 1 张');
    expect(html).toMatch(/<details[^>]*data-testid="image-details"/);
    expect(html).not.toMatch(/<details[^>]*\sopen/);
    expect(html.indexOf('named.png')).toBeLessThan(html.indexOf('<details'));
    expect(html.indexOf('named-detail-')).toBeGreaterThan(html.indexOf('<details'));
    expect(html).not.toContain('Read the original');
    expect(html).not.toContain('/workspace');
  });

  it('recovers human attachment metadata when a peer input follows the attachment block', () => {
    const human = '查看附件\n\n[Attached files]\n/workspace/notes.md';
    const peer = peerMessageText({ id: receipt, sourceId: source, targetId: 'target',
      text: '收到资料', status: 'delivered', createdAt: 1 });
    const loaded = parseSessionMessages([{ type: 'user', uuid: receipt, timestamp: 1,
      message: { role: 'user', content: human + '\n' + peer } }]);
    const html = renderToStaticMarkup(<MessageBubble message={loaded.messages[0]} />);
    expect(html).toContain('查看附件');
    expect(html).toContain('收到资料');
    expect(html.match(/data-testid="message-attachment"/g)).toHaveLength(1);
    expect(html).not.toContain('[Attached files]');
    expect(html).not.toContain('Source conversation:');
  });
});
