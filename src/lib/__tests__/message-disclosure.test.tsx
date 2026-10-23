import { beforeEach, describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { MessageBubble } from '../../components/chat/MessageBubble';
import { useSessionStore } from '../../stores/sessionStore';
import { useSettingsStore } from '../../stores/settingsStore';
import type { ChatMessage } from '../../stores/chatStore';
import { parseUserMessageContent } from '../user-message-content';
import { peerMessageText } from '../conversation-message-delivery';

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
});
