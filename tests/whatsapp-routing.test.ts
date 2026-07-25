// Tests for the WhatsApp linked-device channel (src/channels/whatsapp-device.ts).
//
// Each CAO user pairs their own WhatsApp account, and the pairing act is the
// identity binding: whoever was logged in when they scanned owns that socket.
// That makes isOperatorSelfChat the entire security boundary of the transport —
// a linked device can see every chat on the account, and anything this function
// returns false for never reaches an agent.
//
// The sharpest case is a message the user sends to a CUSTOMER. It carries
// fromMe === true exactly like a self-chat command does, so a check on fromMe
// alone would have CAO answering inside private conversations.
//
// The agent graph and registry are mocked so this file exercises pure
// routing/formatting logic with no Anthropic client construction and no network.

import { describe, it, expect, vi } from 'vitest';

vi.mock('../src/agents/agent-graph.js', () => ({
  runAgentGraph: vi.fn(async () => 'mock answer'),
}));

vi.mock('../src/agents/index.js', () => ({
  ALL_AGENTS: {
    executive:        { name: 'executive', model: 'claude-haiku-4-5' },
    'bakery-finance': { name: 'bakery-finance', model: 'claude-haiku-4-5' },
    'property-ops':   { name: 'property-ops', model: 'claude-haiku-4-5' },
  },
}));

vi.mock('../src/agents/tools.js', () => ({
  // property-ops has no tools — it must not be offered as a chat target.
  AGENT_TOOLS: {
    executive:        [{ name: 'get_top_items' }],
    'bakery-finance': [{ name: 'get_r365_window' }],
    'property-ops':   [],
  },
}));

const {
  phoneOfJid, authDirFor, isOperatorSelfChat, extractText,
  stripCharts, chunkReply, parseCommand, usableAgents, overReplyBudget, shouldAnswer, screenMessage,
} = await import('../src/channels/whatsapp-device.js');

const OWN = '34600111222';
const OWN_JID = `${OWN}@s.whatsapp.net`;
const CUSTOMER_JID = '13055551234@s.whatsapp.net';

describe('phoneOfJid', () => {
  it('strips the device suffix a linked device adds', () => {
    expect(phoneOfJid('34600111222:12@s.whatsapp.net')).toBe(OWN);
  });
  it('handles a bare jid and junk input', () => {
    expect(phoneOfJid(OWN_JID)).toBe(OWN);
    expect(phoneOfJid('')).toBe('');
  });
});

describe('authDirFor — per-user credential isolation', () => {
  it('gives each CAO user their own directory', () => {
    expect(authDirFor('100090060832139151790', '/tokens/wa'))
      .toBe('/tokens/wa/100090060832139151790');
    expect(authDirFor('travis@realtimedata.ai', '/tokens/wa'))
      .not.toBe(authDirFor('carlos@realtimedata.ai', '/tokens/wa'));
  });

  it('refuses ids that could escape the root or collide two users', () => {
    // A rewritten id could silently point two people at one credential store,
    // which would hand one person's WhatsApp session to another.
    expect(() => authDirFor('../../etc', '/tokens/wa')).toThrow();
    expect(() => authDirFor('a/b', '/tokens/wa')).toThrow();
    expect(() => authDirFor('', '/tokens/wa')).toThrow();
    expect(() => authDirFor('x'.repeat(200), '/tokens/wa')).toThrow();
  });
});

describe('isOperatorSelfChat — fail-closed identity gate', () => {
  it('accepts the operator typing in their own self-chat', () => {
    expect(isOperatorSelfChat(OWN_JID, true, OWN)).toBe(true);
    expect(isOperatorSelfChat(`${OWN}:9@s.whatsapp.net`, true, OWN)).toBe(true);
  });

  it('REJECTS a message the operator sent to a customer', () => {
    expect(isOperatorSelfChat(CUSTOMER_JID, true, OWN)).toBe(false);
  });

  it('rejects anything inbound, including from the same number', () => {
    expect(isOperatorSelfChat(CUSTOMER_JID, false, OWN)).toBe(false);
    expect(isOperatorSelfChat(OWN_JID, false, OWN)).toBe(false);
  });

  it('rejects groups, channels and status broadcasts', () => {
    expect(isOperatorSelfChat('1234567890-123456@g.us', true, OWN)).toBe(false);
    expect(isOperatorSelfChat('120363000000000000@newsletter', true, OWN)).toBe(false);
    expect(isOperatorSelfChat('status@broadcast', true, OWN)).toBe(false);
  });

  it('rejects when the jid or own number is missing', () => {
    expect(isOperatorSelfChat('', true, OWN)).toBe(false);
    expect(isOperatorSelfChat(OWN_JID, true, '')).toBe(false);
  });
});

describe('usableAgents', () => {
  it('offers only agents that actually have tools', () => {
    const agents = usableAgents();
    expect(agents).toContain('executive');
    expect(agents).toContain('bakery-finance');
    expect(agents).not.toContain('property-ops');
  });
});

describe('extractText', () => {
  const key = { remoteJid: OWN_JID, fromMe: true, id: 'A' };

  it('reads a plain conversation body', () => {
    expect(extractText({ key, message: { conversation: ' croqueta sales ' } } as any)).toBe('croqueta sales');
  });

  it('reads an extended text message (reply / link preview)', () => {
    expect(extractText({ key, message: { extendedTextMessage: { text: 'top items' } } } as any)).toBe('top items');
  });

  it('unwraps the disappearing-messages envelope', () => {
    expect(extractText({ key, message: { ephemeralMessage: { message: { conversation: 'labor %' } } } } as any)).toBe('labor %');
  });

  it('returns null for non-text and blank payloads', () => {
    expect(extractText({ key, message: { imageMessage: {} } } as any)).toBeNull();
    expect(extractText({ key, message: { conversation: '   ' } } as any)).toBeNull();
    expect(extractText({ key } as any)).toBeNull();
  });
});

describe('parseCommand', () => {
  it('returns null for an ordinary question so it reaches the model', () => {
    expect(parseCommand('how were croqueta sales last week', 'executive')).toBeNull();
  });

  it('reports the current agent with no argument', () => {
    expect(parseCommand('/agent', 'executive')?.reply).toContain('executive');
  });

  it('switches to a known agent', () => {
    const out = parseCommand('/agent bakery-finance', 'executive');
    expect(out?.setAgent).toBe('bakery-finance');
  });

  it('refuses an unknown or tool-less agent rather than switching', () => {
    expect(parseCommand('/agent nope', 'executive')?.setAgent).toBeUndefined();
    expect(parseCommand('/agent property-ops', 'executive')?.setAgent).toBeUndefined();
  });

  it('handles /reset, /agents and /help', () => {
    expect(parseCommand('/reset', 'executive')?.resetHistory).toBe(true);
    expect(parseCommand('/agents', 'executive')?.reply).toContain('bakery-finance');
    expect(parseCommand('/help', 'executive')?.reply).toContain('/agent');
  });

  it('answers an unknown command instead of sending it to the model', () => {
    expect(parseCommand('/frobnicate', 'executive')?.reply).toContain('Unknown command');
  });
});

describe('screenMessage — the whole admission chain', () => {
  // This chain has produced two production bugs, so it is tested as a unit.
  const base = {
    remoteJid: OWN_JID, fromMe: true, id: 'MSG1', ts: 1_700_000_010,
    hasText: true, ownPhone: OWN, ownLid: undefined as string | undefined,
    seen: () => false, sent: () => false,
    onlineSince: 1_700_000_000_000, now: 1_700_000_015_000,
  };

  it('admits a fresh self-chat message with text', () => {
    const r = screenMessage(base);
    expect(r.act).toBe(true);
    expect(r.recordId).toBe(true);
  });

  it('does NOT burn the dedupe slot on a payload-less placeholder', () => {
    // WhatsApp sends an empty upsert, then the SAME id again carrying the text.
    // Recording the id on the placeholder dropped the real message as a
    // duplicate — messages silently went unanswered in production.
    const placeholder = screenMessage({ ...base, hasText: false });
    expect(placeholder.act).toBe(false);
    expect(placeholder.recordId).toBe(false);          // the id stays available

    // The real message then arrives under the same id and must be admitted.
    const real = screenMessage({ ...base, hasText: true, seen: () => false });
    expect(real.act).toBe(true);
  });

  it('still rejects a genuine duplicate of an already-handled message', () => {
    const r = screenMessage({ ...base, seen: () => true });
    expect(r.act).toBe(false);
    expect(r.reason).toContain('already handled');
  });

  it('rejects our own reply before anything else can admit it', () => {
    const r = screenMessage({ ...base, sent: () => true });
    expect(r.act).toBe(false);
    expect(r.reason).toContain('echoing back');
  });

  it('rejects a message from any chat but the operator self-chat', () => {
    expect(screenMessage({ ...base, remoteJid: CUSTOMER_JID }).act).toBe(false);
    expect(screenMessage({ ...base, fromMe: false }).act).toBe(false);
  });

  it('accepts a LID-addressed self-chat', () => {
    const r = screenMessage({ ...base, remoteJid: '57252484501716@lid', ownLid: '57252484501716:18@lid' });
    expect(r.act).toBe(true);
  });

  it('records the id when it declines on age, so a replay is not reconsidered', () => {
    const r = screenMessage({ ...base, ts: 1_600_000_000 });
    expect(r.act).toBe(false);
    expect(r.recordId).toBe(true);
  });

  it('rejects a message with no id at all', () => {
    const r = screenMessage({ ...base, id: null });
    expect(r.act).toBe(false);
    expect(r.recordId).toBe(false);
  });
});

describe('shouldAnswer — the reconnect-burst guard', () => {
  // The incident this encodes: after a restart, WhatsApp replayed five queued
  // "Hi" messages. All were recent, so a freshness-only check accepted them and
  // the user got five answers in a burst that looked exactly like a loop. Only
  // messages sent AFTER the socket came online may be answered.
  const online = 1_700_000_000_000;          // ms, socket came online here
  const now = online + 10_000;               // 10s later
  const sec = (ms: number) => Math.floor(ms / 1000);

  it('answers a message sent after we came online', () => {
    expect(shouldAnswer(sec(online + 5_000), online, now).ok).toBe(true);
  });

  it('REJECTS messages queued before we came online, however recent', () => {
    const queued = shouldAnswer(sec(online - 30_000), online, now);
    expect(queued.ok).toBe(false);
    if (!queued.ok) expect(queued.reason).toContain('before this device came online');
  });

  it('rejects a whole replayed burst, not just the oldest of it', () => {
    const burst = [-120_000, -60_000, -45_000, -20_000, -6_000]
      .map(off => shouldAnswer(sec(online + off), online, now));
    expect(burst.every(v => v.ok === false)).toBe(true);
  });

  it('tolerates small clock skew around the watermark', () => {
    expect(shouldAnswer(sec(online - 2_000), online, now).ok).toBe(true);
  });

  it('still enforces freshness for a late arrival while already connected', () => {
    const late = shouldAnswer(sec(online + 1_000), online, online + 200_000);
    expect(late.ok).toBe(false);
    if (!late.ok) expect(late.reason).toContain('freshness window');
  });

  it('trusts the live stream when a message carries no timestamp', () => {
    expect(shouldAnswer(0, online, now).ok).toBe(true);
  });

  it('does not gate on the watermark before the first connect', () => {
    expect(shouldAnswer(sec(now - 1_000), 0, now).ok).toBe(true);
  });
});

describe('overReplyBudget — the self-reply loop backstop', () => {
  // Our own reply lands back in the self-chat with fromMe=true, so it looks
  // exactly like a new command. Message-id tracking is the primary fix; this
  // budget is what stops the loop if a send ever returns no id.
  const now = 1_000_000;

  it('allows replies under the budget', () => {
    expect(overReplyBudget([], now, 8, 60_000)).toBe(false);
    expect(overReplyBudget([now - 1000, now - 2000], now, 8, 60_000)).toBe(false);
  });

  it('blocks once the budget is spent inside the window', () => {
    const spent = Array.from({ length: 8 }, (_, i) => now - i * 100);
    expect(overReplyBudget(spent, now, 8, 60_000)).toBe(true);
  });

  it('ignores replies that fell outside the window, so it self-heals', () => {
    const old = Array.from({ length: 20 }, (_, i) => now - 61_000 - i * 100);
    expect(overReplyBudget(old, now, 8, 60_000)).toBe(false);
  });
});

describe('headlineStat — a one-row answer must not vanish', () => {
  // "How many sales today?" retrieved $59,508.70 correctly, then returned
  // nothing: the model replied with ONLY a chart block, stripping it left an
  // empty string, and one row produces no chart spec, so there was no statistics
  // caption either. One row is a headline, not a chart.
  it('renders a single row as one grounded sentence', async () => {
    const { headlineStat } = await import('../src/agents/chart-spec.js');
    const out = headlineStat([{ name: 'get_revenue_trend', result: { trend: [{ date: 20260725, revenue: 59508.7 }] } }]);
    expect(out).toContain('59,509');
    expect(out).toContain('Jul 25');
  });

  it('handles Neo4j integer counts', async () => {
    const { headlineStat } = await import('../src/agents/chart-spec.js');
    const out = headlineStat([{ name: 'x', result: [{ date: 20260725, orders: { low: 3812, high: 0 } }] }]);
    expect(out).toContain('3,812');
  });

  it('declines when there is more than one row, or no measure', async () => {
    const { headlineStat } = await import('../src/agents/chart-spec.js');
    expect(headlineStat([{ name: 'x', result: [{ date: 1, revenue: 1 }, { date: 2, revenue: 2 }] }])).toBeNull();
    expect(headlineStat([{ name: 'x', result: [{ location: 'Kendall' }] }])).toBeNull();
    expect(headlineStat([{ name: 'x', error: 'boom' }])).toBeNull();
  });
});

describe('stripCharts', () => {
  it('removes the chart fence and adds NO link — the real graph is sent as an image', () => {
    const out = stripCharts('Top seller was croquetas.\n\n```chart\n{"type":"bar","labels":["a"]}\n```');
    expect(out).not.toContain('```');
    expect(out).not.toContain('"type":"bar"');
    expect(out).toBe('Top seller was croquetas.');
    expect(out).not.toContain('http');
  });

  it('strips a chart fence from a BUSINESS answer too, not just a descriptive one', () => {
    // The business branch handed the model's text straight to the sender, so a
    // ```chart block the recommend prompt produced landed on a phone verbatim.
    const withFence = 'Monday runs 22% below average.\n\n```chart\n{"type":"bar","data":[1,2]}\n```';
    const out = stripCharts(withFence);
    expect(out).toBe('Monday runs 22% below average.');
    expect(out).not.toContain('{');
  });

  it('can return empty when the model answered with nothing but a chart block', () => {
    // The caller must treat this as "no prose": sending an empty WhatsApp body
    // is rejected by the API, so an empty result needs a fallback caption.
    expect(stripCharts('```chart\n{"type":"bar"}\n```')).toBe('');
  });

  it('leaves a plain answer untouched and adds no dashboard note', () => {
    expect(stripCharts('Revenue was $12,400.')).toBe('Revenue was $12,400.');
  });
});

describe('chunkReply', () => {
  it('leaves a short reply as one message', () => {
    expect(chunkReply('short')).toEqual(['short']);
  });

  it('never exceeds the cap and prefers newline boundaries', () => {
    const body = Array.from({ length: 400 }, (_, i) => `line ${i} of the answer`).join('\n');
    const parts = chunkReply(body, 500);
    expect(parts.length).toBeGreaterThan(1);
    for (const p of parts) expect(p.length).toBeLessThanOrEqual(500);
    expect(parts.join('\n')).toContain('line 399 of the answer');
  });

  it('still splits text with no whitespace to break on', () => {
    const parts = chunkReply('x'.repeat(1200), 500);
    expect(parts.every(p => p.length <= 500)).toBe(true);
    expect(parts.join('').length).toBe(1200);
  });
});
