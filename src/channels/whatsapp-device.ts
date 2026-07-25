// WhatsApp linked-device channel — one link per CAO user
//
// WHAT THIS IS
//   Every person who logs into CAO can pair their OWN WhatsApp account to the
//   platform. CAO registers as a linked device (the slot WhatsApp Web occupies)
//   on that person's account; they then talk to the agent in their own
//   "Message yourself" thread and get answers back in the same place.
//
//   This is NOT the WhatsApp Business Cloud API. It speaks the multi-device
//   protocol via Baileys, which is unofficial and against WhatsApp's ToS. The
//   linked account carries the ban risk, so each user is pairing their own
//   number and accepting that for themselves.
//
// IDENTITY — the pairing act IS the binding
//   There is no phone allowlist to maintain and no way to spoof your way in.
//   Whoever is logged into CAO when they scan the QR owns that socket, and every
//   message it routes runs as that CAO user (their `users._id`, their email).
//   Two rules follow, and together they are the whole security boundary:
//
//     1. SELF-CHAT ONLY. A linked device sees every chat on the account. We act
//        only on messages where fromMe is true AND the chat is the account's own
//        number. A stranger messaging the user has fromMe false, so it can never
//        reach an agent; a message the user sends to a customer is in a
//        different chat, so it can never reach one either. Groups, channels and
//        status broadcasts are rejected outright.
//     2. ONLY ANSWER WHAT WAS SENT AFTER WE CAME ONLINE. On reconnect WhatsApp
//        delivers everything from the gap, and those messages are recent enough
//        that a freshness window alone lets them through — which turns five
//        queued messages into five answers in a burst indistinguishable from a
//        loop. The online watermark is the real guard; freshness is a second
//        bound. See shouldAnswer().
//     3. NEVER ANSWER OURSELVES. Our own reply lands back in the self-chat with
//        fromMe true, identical to a typed command apart from its message id, so
//        every id we send is recorded and those echoes are dropped. See say().
//
// WHAT ISOLATION DOES AND DOES NOT MEAN HERE
//   Routing as the real CAO user makes the per-user tools correct: email search,
//   inbox and conversation memory all scope to that person's own accounts,
//   because executeTool already gates them on userId. The warehouse tools
//   (Toast, R365, reconciliation, winin) are NOT user-scoped — anyone who links
//   sees the same business numbers, exactly as they would in the web UI. This
//   channel deliberately does not invent an entitlement model that the platform
//   does not yet have; it inherits the web app's scope, no more.
//
// The Baileys runtime is imported lazily. It is a heavy optional dependency with
// a git-sourced transitive dep (libsignal); if it is missing or throws on load,
// links go to state 'error' and the rest of :3100 (bakery DSS, winin ledger)
// keeps serving.

import { existsSync, mkdirSync, rmSync, chmodSync, readdirSync } from 'fs';
import { join } from 'path';
import { randomUUID } from 'crypto';
import QRCode from 'qrcode';
import type { WASocket, WAMessage } from '@whiskeysockets/baileys';
import { runAgentGraphWithChart } from '../agents/agent-graph.js';
import { runBusinessGraph } from '../agents/business-graph.js';
import { renderProjectionPng, renderChartPng } from '../agents/chart-render.js';
import { formatDateLabel } from '../agents/chart-spec.js';
import { ALL_AGENTS } from '../agents/index.js';
import { AGENT_TOOLS } from '../agents/tools.js';
import { LOCAL_MODEL } from '../agents/local-llm.js';
import {
  extractAudio, withinCaps, transcribeAudio, voiceEcho, isUsableTranscript,
  VOICE_ENABLED, type AudioRef,
} from './voice.js';

/** Re-exported so the server can report transcriber health beside link status. */
export { voiceHealth } from './voice.js';

// ─── config ───────────────────────────────────────────────────────────────────

const ENABLED    = process.env.WHATSAPP_ENABLED === 'true';
const AUTH_ROOT  = process.env.WHATSAPP_AUTH_DIR || '/app/tokens/wa-auth';
const MAX_LINKS  = Number(process.env.WHATSAPP_MAX_LINKS || 10);
/** Agent a freshly linked user talks to. Switchable in-chat with /agent. */
const DEFAULT_AGENT = process.env.WHATSAPP_DEFAULT_AGENT || 'executive';
/**
 * Model that answers on this channel. Defaults to the local Qwen on the host
 * 4090, so WhatsApp traffic runs on CAO's own hardware against CAO's own data
 * and costs nothing per message. Set WHATSAPP_MODEL to a claude-* id to route
 * this channel to the Anthropic API instead; the graph picks the provider from
 * the model id, so nothing else changes.
 */
const CHANNEL_MODEL = process.env.WHATSAPP_MODEL || LOCAL_MODEL;
/** Device label in WhatsApp → Settings → Linked devices. Identifiable on purpose:
 *  the user should be able to spot and revoke it without asking us. */
const DEVICE_LABEL = process.env.WHATSAPP_DEVICE_LABEL || 'CAO Agent Platform';

/** Log every upsert and every drop reason. Off by default: on a busy personal
 *  account this logs a line per incoming message from anyone. */
const DEBUG = process.env.WHATSAPP_DEBUG === 'true';

const MAX_REPLY_CHARS   = 3500;   // WhatsApp hard-caps body text at 4096
const FRESHNESS_SECONDS = 90;     // ignore anything older than this outright
/** Clock-skew tolerance when comparing a message timestamp to the moment this
 *  socket came online. WhatsApp stamps server-side; our clock is not theirs. */
const ONLINE_SKEW_SECONDS = 5;
const RATE_LIMIT_MAX    = 12;     // inbound messages per window, per link
const RATE_LIMIT_WINDOW = 60_000;
/** Hard ceiling on OUTBOUND replies per window. The last line of defence
 *  against a self-reply loop if id tracking ever fails to identify our own
 *  message — see the sentIds comment in say(). */
const REPLY_BUDGET_MAX    = 8;
const REPLY_BUDGET_WINDOW = 60_000;
const HISTORY_TURNS     = 8;      // rolling context handed to the graph

/** The CAO identity a link runs as. Comes from the session that paired it. */
export interface LinkOwner {
  userId: string;
  email: string;
  name: string;
}

export type WaState = 'disabled' | 'idle' | 'pairing' | 'connected' | 'error';

export interface WaStatus {
  state: WaState;
  /** data: URL PNG of the pairing QR. Present only while state === 'pairing'. */
  qrDataUrl?: string;
  /** The linked WhatsApp account, once connected. */
  jid?: string;
  phone?: string;
  linkedAt?: string;
  lastError?: string;
  /** Which CAO agent this user's messages are routed to. */
  agent: string;
  availableAgents: string[];
  messagesRouted: number;
}

interface Link {
  owner: LinkOwner;
  sock: WASocket | null;
  status: WaStatus;
  agent: string;
  connecting: boolean;
  /** ms epoch when this socket last reached 'open'. 0 until first connect.
   *  Everything older than this is gap-fill replayed by WhatsApp. */
  onlineSince: number;
  reconnectAttempt: number;
  reconnectTimer: NodeJS.Timeout | null;
  seenIds: Set<string>;
  /** Ids of messages WE sent. See say() — without this the channel answers itself. */
  sentIds: Set<string>;
  rateWindow: number[];
  replyWindow: number[];
  history: Array<{ role: string; content: string }>;
  convId: string;
  /** Whether ensureConversation has run for convId. */
  convPersisted: boolean;
  /**
   * "🎙️ …" line waiting to be attached to the next outbound message, set while
   * a voice note is being answered. Cleared once shown, so it appears exactly
   * once no matter which branch of dispatch produces the reply.
   */
  pendingEcho: string | null;
  queue: Promise<void>;
}

/** Keyed by CAO users._id. One WhatsApp account per CAO user. */
const links = new Map<string, Link>();

/** Agents that actually have tools — the only ones worth routing chat to. */
export function usableAgents(): string[] {
  return Object.keys(ALL_AGENTS)
    .filter(name => (AGENT_TOOLS[name]?.length ?? 0) > 0)
    .sort();
}

// ─── pure helpers (unit-tested; no Baileys, no network, no filesystem) ─────────

/** Digits-only user part of a JID: "34600111222:12@s.whatsapp.net" → "34600111222". */
export function phoneOfJid(jid: string): string {
  return (jid.split('@')[0] || '').split(':')[0].replace(/\D/g, '');
}

/**
 * The credentials directory for a user. The CAO user id lands in a filesystem
 * path, so anything outside a conservative charset is rejected rather than
 * sanitised — a silently rewritten id could collide two users onto one
 * credential store, which would hand one person's WhatsApp to another.
 */
export function authDirFor(userId: string, root = AUTH_ROOT): string {
  if (!/^[A-Za-z0-9._@-]{1,128}$/.test(userId) || userId.includes('..')) {
    throw new Error(`refusing to derive a credential path from user id "${userId}"`);
  }
  return join(root, userId);
}

/**
 * Is this message a command from the account's own operator?
 *
 * Self-chat only. Both conditions are load-bearing: fromMe alone is true for
 * every message the user sends to ANY chat from ANY of their devices, so the
 * chat must also be the account's own address, or CAO would answer inside their
 * private conversations with other people.
 *
 * "Own address" has two spellings. WhatsApp is migrating to LID addressing, so
 * the same self-chat can arrive as `<phone>@s.whatsapp.net` or `<lid>@lid`
 * depending on the account. Accepting either keeps the security property intact
 * (it must still be this account's own chat) while working on both.
 */
export function isOperatorSelfChat(
  remoteJid: string,
  fromMe: boolean,
  ownPhone: string,
  ownLid?: string,
): boolean {
  if (!remoteJid) return false;
  if (remoteJid.endsWith('@g.us')) return false;        // group
  if (remoteJid.endsWith('@newsletter')) return false;  // channel
  if (remoteJid === 'status@broadcast') return false;   // status
  if (!fromMe) return false;

  const chat = phoneOfJid(remoteJid);
  if (!chat) return false;
  if (ownPhone && chat === ownPhone) return true;
  const lid = ownLid ? phoneOfJid(ownLid) : '';
  return !!lid && chat === lid;
}

/** Pull plain text out of a Baileys message, unwrapping the ephemeral envelope. */
export function extractText(msg: WAMessage): string | null {
  const m = msg.message?.ephemeralMessage?.message ?? msg.message;
  const text = m?.conversation ?? m?.extendedTextMessage?.text ?? null;
  const trimmed = text?.trim();
  return trimmed ? trimmed : null;
}

/**
 * Strip any ```chart fenced block. On a phone that JSON is a wall of noise, and
 * the analytic answer now arrives as a real rendered PNG in the chat — so there
 * is deliberately NO link back to the dashboard. The user asked for the graph,
 * not a URL to the graph.
 */
export function stripCharts(answer: string): string {
  return answer.replace(/```chart\s*[\s\S]*?```/g, '').replace(/\n{3,}/g, '\n\n').trim();
}

/** Split a reply into WhatsApp-sized chunks, preferring paragraph boundaries. */
export function chunkReply(text: string, max = MAX_REPLY_CHARS): string[] {
  if (text.length <= max) return [text];
  const out: string[] = [];
  let rest = text;
  while (rest.length > max) {
    const window = rest.slice(0, max);
    const cut = Math.max(window.lastIndexOf('\n\n'), window.lastIndexOf('\n'), window.lastIndexOf(' '));
    const at = cut > max * 0.5 ? cut : max;   // don't take a pathologically early break
    out.push(rest.slice(0, at).trim());
    rest = rest.slice(at).trim();
  }
  if (rest) out.push(rest);
  return out;
}

/**
 * In-chat slash commands, handled without spending an LLM call. Returns the
 * reply text plus any state change, or null when the text is a normal question.
 */
export function parseCommand(
  text: string,
  current: string,
  agents: string[] = usableAgents(),
): { reply: string; setAgent?: string; resetHistory?: boolean; forceBusiness?: string } | null {
  const t = text.trim();
  if (!t.startsWith('/')) return null;
  const [cmd, ...rest] = t.slice(1).split(/\s+/);
  const arg = rest.join(' ').trim();

  switch (cmd.toLowerCase()) {
    case 'help':
      return { reply: [
        'Send a voice note and I will transcribe it and answer — English or Spanish.',
        '',
        'Commands:',
        '/agent — show the agent you are talking to',
        '/agent <name> — switch agent',
        '/agents — list available agents',
        '/forecast <question> — force a projection, even if the wording sounds descriptive',
        '/reset — forget this conversation\'s context',
        '/whoami — show the CAO account this chat runs as',
      ].join('\n') };
    case 'forecast':
    case 'project':
      // The keyword classifier is deliberately conservative and defaults to the
      // descriptive path. This is the manual override for a question whose
      // wording does not announce that it wants a forecast.
      if (!arg) return { reply: 'Give me something to project, e.g. /forecast revenue for the next 30 days' };
      return { reply: '', forceBusiness: arg };
    case 'agents':
      return { reply: `Available agents:\n${agents.join('\n')}` };
    case 'agent':
      if (!arg) return { reply: `You are talking to: ${current}\nSwitch with /agent <name>, list with /agents` };
      if (!agents.includes(arg)) return { reply: `No agent named "${arg}". Try /agents.` };
      return { reply: `Switched to ${arg}.`, setAgent: arg };
    case 'reset':
      return { reply: 'Context cleared.', resetHistory: true };
    case 'whoami':
      return { reply: '' };   // filled in by the caller, which knows the owner
    default:
      return { reply: `Unknown command "/${cmd}". Try /help.` };
  }
}

/**
 * The complete admission decision for one inbound message, as a pure function.
 *
 * This chain has now produced two ordering bugs in production, so it lives here
 * where it can be tested rather than inline where it cannot:
 *
 *   1. accepting `append` was needed at all (a notify-only filter dropped every
 *      message typed on the phone), and
 *   2. WhatsApp delivers an empty placeholder upsert and then the SAME message id
 *      again carrying the text. Recording the id on first sight burned the dedupe
 *      slot on the placeholder and the real message was dropped as a duplicate.
 *
 * Hence `recordId`: an id is only remembered once we know the message was
 * actionable. A payload-less upsert must cost nothing.
 */
export interface Screen {
  act: boolean;
  /** Record this id in seenIds. Only ever true when act is true. */
  recordId: boolean;
  reason: string;
}

export function screenMessage(m: {
  remoteJid: string; fromMe: boolean; id?: string | null; ts: number; hasText: boolean;
  /** A voice note is a question too. Absent is treated as false for old callers. */
  hasAudio?: boolean;
  ownPhone: string; ownLid?: string;
  seen: (id: string) => boolean; sent: (id: string) => boolean;
  onlineSince: number; now: number;
}): Screen {
  if (!isOperatorSelfChat(m.remoteJid, m.fromMe, m.ownPhone, m.ownLid)) {
    return { act: false, recordId: false, reason: 'not the operator self-chat' };
  }
  if (!m.id) return { act: false, recordId: false, reason: 'no message id' };
  if (m.sent(m.id)) return { act: false, recordId: false, reason: 'our own reply echoing back' };
  if (m.seen(m.id)) return { act: false, recordId: false, reason: 'already handled' };
  // Before the id is claimed: a placeholder upsert carries no payload and must
  // not consume the dedupe slot that the real message will arrive under. Audio
  // counts as a payload — a voice note never has text, and gating on text alone
  // silently dropped every one of them.
  if (!m.hasText && !m.hasAudio) return { act: false, recordId: false, reason: 'no text or audio payload yet' };
  const verdict = shouldAnswer(m.ts, m.onlineSince, m.now);
  if (!verdict.ok) return { act: false, recordId: true, reason: verdict.reason };
  return { act: true, recordId: true, reason: 'ok' };
}

// ─── per-link plumbing ────────────────────────────────────────────────────────

// Baileys wants a pino-shaped logger. Hand-rolling one avoids a direct
// dependency on a package we only need transitively, and keeps protocol noise
// (very loud at info level) out of the container logs.
const logger: any = {
  level: 'silent',
  child: () => logger,
  trace: () => {}, debug: () => {}, info: () => {}, warn: () => {},
  error: (...a: unknown[]) => console.warn('[whatsapp][baileys]', ...a),
  fatal: (...a: unknown[]) => console.error('[whatsapp][baileys]', ...a),
};

function blankStatus(agent: string): WaStatus {
  return {
    state: ENABLED ? 'idle' : 'disabled',
    agent,
    availableAgents: usableAgents(),
    messagesRouted: 0,
  };
}

function getOrCreateLink(owner: LinkOwner): Link {
  const existing = links.get(owner.userId);
  if (existing) {
    existing.owner = owner;           // refresh display name/email on re-login
    return existing;
  }
  const link: Link = {
    owner,
    sock: null,
    status: blankStatus(DEFAULT_AGENT),
    agent: DEFAULT_AGENT,
    connecting: false,
    onlineSince: 0,
    reconnectAttempt: 0,
    reconnectTimer: null,
    seenIds: new Set(),
    sentIds: new Set(),
    rateWindow: [],
    replyWindow: [],
    history: [],
    convId: randomUUID(),
    convPersisted: false,
    pendingEcho: null,
    queue: Promise.resolve(),
  };
  links.set(owner.userId, link);
  return link;
}

export function getStatus(userId: string): WaStatus {
  const link = links.get(userId);
  if (link) return { ...link.status, agent: link.agent };
  const s = blankStatus(DEFAULT_AGENT);
  // A user who has never paired in this process may still have creds on disk
  // (e.g. the resume-at-boot pass has not reached them yet).
  try { if (existsSync(join(authDirFor(userId), 'creds.json'))) s.lastError = 'credentials on disk — press Connect to resume'; }
  catch { /* invalid id: report as-is */ }
  return s;
}

function rateLimited(link: Link): boolean {
  const now = Date.now();
  link.rateWindow = link.rateWindow.filter(t => now - t < RATE_LIMIT_WINDOW);
  link.rateWindow.push(now);
  return link.rateWindow.length > RATE_LIMIT_MAX;
}

function remember(link: Link, role: string, content: string) {
  link.history.push({ role, content });
  if (link.history.length > HISTORY_TURNS) link.history = link.history.slice(-HISTORY_TURNS);
}

/** True when this link has already spent its outbound budget for the window. */
export function overReplyBudget(
  times: number[], now: number, max = REPLY_BUDGET_MAX, windowMs = REPLY_BUDGET_WINDOW,
): boolean {
  return times.filter(t => now - t < windowMs).length >= max;
}

/**
 * Should this message drive an answer, given when the socket came online?
 *
 * On reconnect WhatsApp delivers everything sent during the gap. Those messages
 * are usually well inside any "recent" window, so a freshness check alone cannot
 * tell a live question from gap-fill — which is how five queued "Hi"s turned into
 * five answers in a burst that looked exactly like a loop.
 *
 * The watermark is the honest test: only answer what was sent AFTER we came
 * online. Freshness stays as a second bound for the case where a message arrives
 * long after it was sent while we were already connected.
 *
 * Pure and exported so the burst case is covered by tests rather than by a live
 * incident on someone's phone.
 */
export function shouldAnswer(
  messageTsSeconds: number,
  onlineSinceMs: number,
  nowMs: number,
  freshnessSeconds = FRESHNESS_SECONDS,
  skewSeconds = ONLINE_SKEW_SECONDS,
): { ok: true } | { ok: false; reason: string } {
  if (!messageTsSeconds) return { ok: true };          // no timestamp: trust the live stream
  const tsMs = messageTsSeconds * 1000;
  if (onlineSinceMs && tsMs < onlineSinceMs - skewSeconds * 1000) {
    return { ok: false, reason: `sent ${Math.round((onlineSinceMs - tsMs) / 1000)}s before this device came online (gap-fill, not a live question)` };
  }
  const ageSeconds = Math.round((nowMs - tsMs) / 1000);
  if (ageSeconds > freshnessSeconds) {
    return { ok: false, reason: `${ageSeconds}s old, past the ${freshnessSeconds}s freshness window` };
  }
  return { ok: true };
}

/**
 * Send a reply, and REMEMBER THAT WE SENT IT.
 *
 * This is the fix for a self-reply loop. Our own reply is delivered back to this
 * device as a message in the operator's self-chat with fromMe === true — byte
 * for byte the same shape as a command the operator typed. The message id is the
 * only thing that distinguishes them, so every id we send is recorded here and
 * rejected in handleMessage. Without it the channel reads its own answer as the
 * next question and runs forever.
 *
 * The reply budget is the backstop for the case where sendMessage returns no id:
 * id tracking would fail, and something has to stop the loop regardless.
 */
/** Send a rendered chart as a real image in the chat, captioned. */
/**
 * Attach the "here is what I heard" line to the first thing we send back, then
 * clear it so it appears exactly once.
 *
 * This lives at the SEND boundary rather than at either exit of dispatch()
 * because dispatch has several: the business branch, the descriptive branch, the
 * error path and the slash-command path. Doing it here means a voice note always
 * shows its transcript, including when it produced an error or ran /help.
 */
function takeEcho(link: Link, text: string): string {
  if (!link.pendingEcho) return text;
  const echoed = `${link.pendingEcho}\n\n${text}`.trim();
  link.pendingEcho = null;
  return echoed;
}

async function sayWithChart(link: Link, jid: string, text: string, chart: { png: Buffer; title: string }): Promise<void> {
  const CAPTION_MAX = 900;                    // WhatsApp caps captions near 1024
  text = takeEcho(link, text);
  const caption = text.length <= CAPTION_MAX ? text : `${text.slice(0, CAPTION_MAX).trimEnd()}…`;
  try {
    const sent = await link.sock?.sendMessage(jid, { image: chart.png, caption });
    const id = sent?.key?.id;
    if (id) {
      link.sentIds.add(id);
      if (link.sentIds.size > 500) link.sentIds.delete(link.sentIds.values().next().value as string);
    }
    link.replyWindow.push(Date.now());
    console.log(`[whatsapp] sent chart "${chart.title}" (${chart.png.length}B) to ${link.owner.email}`);
  } catch (err: any) {
    // Image send failed: fall back to the text so the answer still lands.
    console.warn(`[whatsapp] image send failed (${err.message}) — sending text only`);
    await say(link, jid, text);
    return;
  }
  if (text.length > CAPTION_MAX) await say(link, jid, text.slice(CAPTION_MAX).trim());
}

async function say(link: Link, jid: string, text: string): Promise<void> {
  for (const chunk of chunkReply(takeEcho(link, text))) {
    if (!chunk.trim()) continue;              // WhatsApp rejects an empty body
    if (overReplyBudget(link.replyWindow, Date.now())) {
      console.error(`[whatsapp] reply budget exhausted for ${link.owner.email} — suppressing output (possible loop); channel will settle within a minute`);
      return;
    }
    link.replyWindow.push(Date.now());
    try {
      const sent = await link.sock?.sendMessage(jid, { text: chunk });
      const id = sent?.key?.id;
      if (id) {
        link.sentIds.add(id);
        if (link.sentIds.size > 500) link.sentIds.delete(link.sentIds.values().next().value as string);
      } else {
        console.warn('[whatsapp] sendMessage returned no message id — self-echo can only be caught by the reply budget');
      }
    } catch (err: any) {
      console.error(`[whatsapp] send failed for ${link.owner.email}: ${err.message}`);
      return;
    }
    await new Promise(r => setTimeout(r, 700));   // human-ish pacing between parts
  }
}

// ─── message handling ─────────────────────────────────────────────────────────

async function handleMessage(link: Link, msg: WAMessage, ownPhone: string, ownLid?: string): Promise<void> {
  const jid = msg.key.remoteJid || '';
  const id = msg.key.id;
  const text = extractText(msg);
  const audio = VOICE_ENABLED ? extractAudio(msg) : null;

  const screen = screenMessage({
    remoteJid: jid,
    fromMe: !!msg.key.fromMe,
    id,
    ts: Number(msg.messageTimestamp || 0),
    hasText: !!text,
    hasAudio: !!audio,
    ownPhone, ownLid,
    seen: (x) => link.seenIds.has(x),
    sent: (x) => link.sentIds.has(x),
    onlineSince: link.onlineSince,
    now: Date.now(),
  });

  if (screen.recordId && id) {
    link.seenIds.add(id);
    if (link.seenIds.size > 500) link.seenIds.delete(link.seenIds.values().next().value as string);
  }

  if (!screen.act) {
    if (DEBUG || screen.reason.includes('online') || screen.reason.includes('freshness')) {
      console.log(`[whatsapp] not answering (${screen.reason}) for ${link.owner.email}`);
    }
    return;
  }

  if (rateLimited(link)) {
    console.warn(`[whatsapp] rate limit hit for ${link.owner.email} — dropping`);
    return;
  }

  // Serialise per chat so a fast follow-up cannot interleave two agent runs
  // against the same rolling history. Transcription happens INSIDE the queue for
  // the same reason: two voice notes arriving together would otherwise both
  // transcribe and then race each other into the graph.
  const run = link.queue
    .then(async () => {
      if (text) return dispatch(link, msg, jid, text);
      if (audio) return dispatchVoice(link, msg, jid, audio);
    })
    .catch(err => console.error(`[whatsapp] handler failed for ${link.owner.email}: ${err.message}`));
  link.queue = run;
  await run;
}

/**
 * Turn a voice note into a question, then answer it exactly as if it had been
 * typed. Everything downstream — slash commands, routing, the grounding gate,
 * charts — is the text path, unchanged.
 */
async function dispatchVoice(link: Link, msg: WAMessage, jid: string, ref: AudioRef): Promise<void> {
  const cap = withinCaps(ref);
  if (!cap.ok) {
    await say(link, jid, cap.reason);
    return;
  }

  // Read receipt and the typing indicator are the only acknowledgement the user
  // gets while this runs, so send them before the download rather than after.
  try { await link.sock?.readMessages([msg.key]); } catch { /* cosmetic */ }
  try { await link.sock?.sendPresenceUpdate('composing', jid); } catch { /* cosmetic */ }

  let transcript: Awaited<ReturnType<typeof transcribeAudio>>;
  try {
    const baileys = await import('@whiskeysockets/baileys');
    const audio = await baileys.downloadMediaMessage(
      msg, 'buffer', {},
      // reuploadRequest lets Baileys ask WhatsApp to re-serve media whose
      // original upload has expired, which happens on anything not fetched
      // promptly. Without it an older note fails to download outright.
      { logger, reuploadRequest: link.sock!.updateMediaMessage },
    ) as Buffer;

    console.log(`[whatsapp] ${link.owner.email} sent a ${ref.isVoiceNote ? 'voice note' : 'audio file'} (${ref.seconds || '?'}s, ${audio.length} bytes) — transcribing`);
    transcript = await transcribeAudio(audio, ref.mime);
  } catch (err: any) {
    console.error(`[whatsapp] voice failed for ${link.owner.email}: ${err.message}`);
    await say(link, jid, `I could not transcribe that: ${err.message}. Type the question and I will answer it.`);
    return;
  }

  if (!isUsableTranscript(transcript)) {
    await say(link, jid, 'I could not make out any speech in that note. Try again somewhere quieter, or type the question.');
    return;
  }

  console.log(`[whatsapp] transcribed ${transcript.durationSec}s in ${transcript.elapsedSec}s (${transcript.language} ${transcript.languageProbability}): ${transcript.text.slice(0, 120)}`);
  // The transcript is stashed so dispatch can prepend it to whatever it answers.
  // Showing what we heard is not optional: a misheard question answered
  // confidently is the failure mode this feature has to make visible.
  link.pendingEcho = voiceEcho(transcript);
  try {
    await dispatch(link, msg, jid, transcript.text);
  } finally {
    link.pendingEcho = null;
  }
}

/** Compact money/count for a chart subtitle: 1680332 -> "$1.68M". */
function fmtCompact(v: number, format: 'currency' | 'count'): string {
  const sign = format === 'currency' ? '$' : '';
  const a = Math.abs(v);
  if (a >= 1_000_000) return `${sign}${(v / 1_000_000).toFixed(2)}M`;
  if (a >= 1_000) return `${sign}${Math.round(v / 1_000)}k`;
  return `${sign}${Math.round(v)}`;
}

/**
 * Draw the forecast rather than describing it: actuals solid, projection dashed,
 * range shaded. Returns null when there is nothing to draw (projection refused,
 * or too little measured history) — the prose still carries the answer.
 */
/**
 * Render the chart that answers THIS question, not the same chart every time.
 * The graph already decided which kind; this just builds the matching spec.
 */
async function businessChart(biz: Awaited<ReturnType<typeof runBusinessGraph>>): Promise<Buffer | null> {
  const money = biz.hypothesis?.metric === 'orders' ? 'count' : 'currency';
  const fmt = money as 'currency' | 'count';

  // A counterfactual asks what a day is WORTH, so the chart shows what each day
  // actually takes, with the day under evaluation named in the title. Plotting
  // the gaps chart here would show the value of LIFTING every day — a picture
  // that argues the opposite of the question being asked.
  if (biz.chartKind === 'scenario' && biz.scenario) {
    const days = biz.learned?.weekday ?? [];
    const target = biz.scenario.scenario.target.value;
    if (days.length >= 2) {
      return renderChartPng({
        type: 'bar',
        title: `What each day takes`,
        subtitle: `${target} averages ${money === 'currency' ? '$' : ''}${Math.round(days.find(d => d.weekday === target)?.mean ?? 0).toLocaleString('en-US')} · scenario: ${biz.scenario.scenario.action.replace('_', ' ')} ${target}`,
        labels: days.map(d => (d.weekday === target ? `${d.weekday} ←` : d.weekday)),
        values: days.map(d => d.mean),
        valueFormat: fmt,
        sourceTool: 'measured mean per weekday',
        folded: 0,
        foldedIndex: null, foldedEnd: null, isRatio: false, chainTotal: null,
        rowCount: days.length,
      });
    }
  }

  if (biz.chartKind === 'weekday_gaps') {
    const gaps = biz.learned?.weekdayGaps ?? [];
    if (gaps.length < 2) return projectionChart(biz);
    // Plot the VALUE of closing each gap, which is the decision-relevant number,
    // and name the multiple in the label so the index is still visible.
    return renderChartPng({
      type: 'bar',
      title: `Where the headroom is`,
      subtitle: `value of lifting each day to an average day · next ${biz.hypothesis?.horizonDays ?? 30} days`,
      labels: gaps.map(g => `${g.weekday} (${g.index.toFixed(2)}x)`),
      values: gaps.map(g => g.valueOverHorizon),
      valueFormat: fmt,
      sourceTool: 'weekday gaps vs the average day',
      folded: 0,
      foldedIndex: null, foldedEnd: null, isRatio: false, chainTotal: null,
      rowCount: gaps.length,
    });
  }

  if (biz.chartKind === 'laggards') {
    const lg = biz.learned?.locationGaps;
    if (!lg || lg.laggards.length < 2) return projectionChart(biz);
    return renderChartPng({
      type: 'bar',
      title: 'Below the median location',
      subtitle: `median ${money === 'currency' ? '$' : ''}${Math.round(lg.median).toLocaleString('en-US')} · bars show the uplift to reach it`,
      labels: lg.laggards.map(l => l.label),
      values: lg.laggards.map(l => l.upliftToMedian),
      valueFormat: fmt,
      sourceTool: 'gap to median location',
      folded: 0,
      foldedIndex: null, foldedEnd: null, isRatio: false, chainTotal: null,
      rowCount: lg.laggards.length,
    });
  }

  if (biz.chartKind === 'none') return null;
  return projectionChart(biz);
}

async function projectionChart(biz: Awaited<ReturnType<typeof runBusinessGraph>>): Promise<Buffer | null> {
  const p = biz.projection;
  const s = biz.series;
  if (!p?.ok || !s || s.values.length < 2) return null;
  const money = biz.hypothesis?.metric === 'orders' ? 'count' : 'currency';
  return renderProjectionPng({
    title: `${biz.hypothesis?.metric ?? 'revenue'} — next ${p.horizon} days`,
    // The total, not the final day: the question was about the period, and the
    // last projected day can easily be a seasonal trough.
    subtitle: `${s.values.length}d measured · ${p.horizon}d total ${fmtCompact(p.totalMid, money as 'currency' | 'count')} ±${(100 * ((p.totalHigh - p.totalLow) / 2) / (p.totalMid || 1)).toFixed(1)}% · ${p.confidence} confidence`,
    actualLabels: s.labels.map(formatDateLabel),   // 20260628 -> Jun 28
    actualValues: s.values,
    projLabels: p.points.map(pt => pt.label),
    projLow: p.points.map(pt => pt.low),
    projMid: p.points.map(pt => pt.mid),
    projHigh: p.points.map(pt => pt.high),
    valueFormat: money as 'currency' | 'count',
    method: p.method.replace(/_/g, ' '),
    confidence: p.confidence,
  });
}

async function dispatch(link: Link, msg: WAMessage, jid: string, text: string): Promise<void> {
  let forcedBusiness = false;
  try { await link.sock?.readMessages([msg.key]); } catch { /* cosmetic */ }

  // Slash commands never reach the model — except /forecast, which rewrites the
  // question and forces the prescriptive path.
  const cmd = parseCommand(text, link.agent);
  if (cmd?.forceBusiness) {
    text = cmd.forceBusiness;
    forcedBusiness = true;
  } else if (cmd) {
    if (cmd.setAgent) { link.agent = cmd.setAgent; link.status.agent = cmd.setAgent; link.history = []; }
    if (cmd.resetHistory) { link.history = []; link.convId = randomUUID(); link.convPersisted = false; }
    const reply = text.trim().toLowerCase().startsWith('/whoami')
      ? `CAO account: ${link.owner.email}\nAgent: ${link.agent}\nWhatsApp: ${link.status.phone ?? 'unknown'}`
      : cmd.reply;
    await say(link, jid, reply);
    return;
  }

  const agentConfig = ALL_AGENTS[link.agent];
  if (!agentConfig) {
    await say(link, jid, `Agent "${link.agent}" is not configured. Try /agents.`);
    return;
  }

  console.log(`[whatsapp] ${link.owner.email} → ${link.agent} (${CHANNEL_MODEL}): ${text.slice(0, 120)}`);
  link.status.messagesRouted += 1;

  // The conversation record must exist before a turn can be appended to it.
  // Without this every WhatsApp turn logged "appendTurn: conversation not found"
  // and nothing was persisted — no audit trail of what the agent told the
  // operator, and the conversation-memory tools could not see this channel.
  if (!link.convPersisted) {
    try {
      const { ensureConversation } = await import('../conversations/store.js');
      await ensureConversation(link.convId, link.owner.userId, link.agent);
      link.convPersisted = true;
    } catch (err: any) {
      console.warn(`[whatsapp] could not create conversation record (turns will not persist): ${err.message}`);
    }
  }

  try { await link.sock?.sendPresenceUpdate('composing', jid); } catch { /* cosmetic */ }

  let answer: string;
  let chart: { png: Buffer; title: string } | null = null;
  try {
    // Prescriptive questions ("will we hit", "what should I do") take the
    // business graph: Build/Measure/Learn/Project. Classification is a keyword
    // decision costing ~15ms with no tool or model call, so trying it first is
    // free for the descriptive questions that make up most traffic.
    const biz = await runBusinessGraph(
      { ...agentConfig, model: CHANNEL_MODEL }, text, link.owner.userId, link.owner.name,
      forcedBusiness,
    );
    if ((biz.intent === 'prescriptive' || forcedBusiness) && biz.answer) {
      const png = await businessChart(biz);
      // stripCharts here as well as on the descriptive path. Skipping it was how
      // raw ```chart JSON reached a phone: the business branch handed the model's
      // text straight to the sender.
      const prose = stripCharts(biz.answer) || 'Projection attached.';
      remember(link, 'user', text);
      remember(link, 'assistant', prose);
      if (png) await sayWithChart(link, jid, prose, { png, title: biz.chartKind });
      else await say(link, jid, prose);
      try { await link.sock?.sendPresenceUpdate('paused', jid); } catch { /* cosmetic */ }
      return;
    }
    // Runs as the real CAO user: the per-user tools (email, inbox, conversation
    // memory) resolve to this person's own accounts. The model override is what
    // sends this channel to the local endpoint — the agent keeps its own tools,
    // prompt and grounding rules, only the inference host changes.
    const out = await runAgentGraphWithChart(
      { ...agentConfig, model: CHANNEL_MODEL }, text, link.history,
      link.owner.userId, link.owner.name, link.convId,
    );
    answer = out.answer;
    chart = out.chart;
  } catch (err: any) {
    console.error(`[whatsapp] agent error for ${link.owner.email}: ${err.message}`);
    answer = `I hit an error answering that: ${err.message}`;
  }

  remember(link, 'user', text);
  remember(link, 'assistant', answer);

  const prose = stripCharts(answer)
    || (chart ? chart.title : 'I could not compose an answer for that — try rephrasing it.');
  if (chart) await sayWithChart(link, jid, prose, chart);
  else await say(link, jid, prose);
  try { await link.sock?.sendPresenceUpdate('paused', jid); } catch { /* cosmetic */ }
}

// ─── lifecycle ────────────────────────────────────────────────────────────────

/**
 * Open (or resume) this user's link. Emits a QR when their credential dir is
 * empty, resumes silently when it is not. Idempotent: calling it while their
 * socket is live is a no-op, so the UI can poll/press freely.
 */
export async function connect(owner: LinkOwner): Promise<WaStatus> {
  if (!ENABLED) return getStatus(owner.userId);

  const link = getOrCreateLink(owner);
  if (link.sock || link.connecting) return { ...link.status, agent: link.agent };

  const liveLinks = [...links.values()].filter(l => l.sock).length;
  if (liveLinks >= MAX_LINKS && !link.sock) {
    link.status = { ...link.status, state: 'error', lastError: `link cap reached (${MAX_LINKS} active)` };
    return link.status;
  }

  link.connecting = true;

  try {
    // Lazy so a missing/broken Baileys install cannot take the server down.
    const baileys = await import('@whiskeysockets/baileys');
    const makeWASocket = (baileys as any).default ?? (baileys as any).makeWASocket;
    const { useMultiFileAuthState, jidNormalizedUser, DisconnectReason, fetchLatestBaileysVersion } = baileys as any;

    const dir = authDirFor(owner.userId);
    mkdirSync(dir, { recursive: true });
    try { chmodSync(dir, 0o700); } catch { /* best effort on odd filesystems */ }

    const { state, saveCreds } = await useMultiFileAuthState(dir);
    const { version } = await fetchLatestBaileysVersion().catch(() => ({ version: undefined }));

    const sock = makeWASocket({
      auth: state,
      logger,
      version,
      browser: [DEVICE_LABEL, 'Chrome', '1.0.0'],
      // Don't advertise as online: this device must not steal notification
      // delivery from the user's phone.
      markOnlineOnConnect: false,
      // We only ever act on fresh messages, so pulling history back is pure
      // cost — and it would drag the user's private chats into this process.
      syncFullHistory: false,
      getMessage: async () => undefined,
    }) as WASocket;
    link.sock = sock;

    sock.ev.on('creds.update', saveCreds);

    sock.ev.on('connection.update', async (u: any) => {
      const { connection, lastDisconnect, qr } = u;

      if (qr) {
        link.status = {
          ...link.status,
          state: 'pairing',
          qrDataUrl: await QRCode.toDataURL(qr, { margin: 1, width: 320 }),
        };
        console.log(`[whatsapp] pairing QR ready for ${owner.email}`);
      }

      if (connection === 'open') {
        const norm = jidNormalizedUser(sock.user?.id || '');
        link.status = {
          ...link.status,
          state: 'connected',
          qrDataUrl: undefined,
          jid: norm,
          phone: phoneOfJid(norm),
          linkedAt: new Date().toISOString(),
          lastError: undefined,
        };
        link.onlineSince = Date.now();
        link.reconnectAttempt = 0;
        console.log(`[whatsapp] ${owner.email} linked as ${norm} → agent ${link.agent}`);
      }

      if (connection === 'close') {
        const code = (lastDisconnect?.error as any)?.output?.statusCode;
        link.sock = null;
        link.connecting = false;

        if (code === DisconnectReason.loggedOut) {
          // The user unlinked us (or WhatsApp did). Stored creds are dead: wipe
          // them so the next connect shows a fresh QR instead of looping on a
          // rejected session.
          wipeAuth(owner.userId);
          link.status = {
            ...link.status, state: 'idle', jid: undefined, phone: undefined,
            qrDataUrl: undefined, linkedAt: undefined,
            lastError: 'logged out — scan again to re-link',
          };
          console.warn(`[whatsapp] ${owner.email} logged out; credentials wiped`);
          return;
        }

        link.status = { ...link.status, state: 'idle', lastError: `connection closed (${code ?? 'unknown'})` };
        const delay = Math.min(60_000, 1_000 * 2 ** link.reconnectAttempt++);
        console.warn(`[whatsapp] ${owner.email} closed (${code ?? '?'}) — reconnecting in ${delay}ms`);
        if (link.reconnectTimer) clearTimeout(link.reconnectTimer);
        link.reconnectTimer = setTimeout(() => { void connect(link.owner); }, delay);
      }
    });

    sock.ev.on('messages.upsert', async (up: any) => {
      // A message the operator types on their PHONE arrives here as a mirror of
      // an outgoing message, and Baileys classifies those as 'append' rather
      // than 'notify' — so a notify-only filter silently drops exactly the
      // traffic this channel exists to serve. Both are accepted. What actually
      // stops a reconnect replaying history is the freshness window plus the
      // dedupe set in handleMessage, not the upsert type.
      if (up.type !== 'notify' && up.type !== 'append') return;
      const ownPhone = link.status.phone || phoneOfJid(sock.user?.id || '');
      const ownLid   = (sock.user as any)?.lid || undefined;
      if (!ownPhone && !ownLid) return;
      for (const msg of up.messages || []) {
        if (DEBUG) {
          console.log(`[whatsapp][debug] upsert type=${up.type} jid=${msg.key?.remoteJid} fromMe=${msg.key?.fromMe} ownPhone=${ownPhone} ownLid=${ownLid ?? '-'} ts=${msg.messageTimestamp} payload=${Object.keys(msg.message || {}).join(',') || 'none'}`);
        }
        try { await handleMessage(link, msg, ownPhone, ownLid); }
        catch (err: any) { console.error(`[whatsapp] upsert error: ${err.message}`); }
      }
    });

    link.connecting = false;
    return { ...link.status, agent: link.agent };
  } catch (err: any) {
    link.connecting = false;
    link.sock = null;
    link.status = { ...link.status, state: 'error', lastError: err.message };
    console.error(`[whatsapp] connect failed for ${owner.email}: ${err.message}`);
    return link.status;
  }
}

function wipeAuth(userId: string) {
  try {
    const dir = authDirFor(userId);
    if (existsSync(dir)) rmSync(dir, { recursive: true, force: true });
  } catch (err: any) {
    console.warn(`[whatsapp] could not wipe credentials for ${userId}: ${err.message}`);
  }
}

/** Unlink this user: drop the device on WhatsApp's side, then destroy creds. */
export async function unlink(userId: string): Promise<WaStatus> {
  const link = links.get(userId);
  if (link) {
    try { await link.sock?.logout(); } catch { /* offline logout still wipes locally */ }
    try { (link.sock as any)?.end?.(undefined); } catch { /* ignore */ }
    link.sock = null;
    if (link.reconnectTimer) { clearTimeout(link.reconnectTimer); link.reconnectTimer = null; }
    link.history = [];
    link.status = { ...blankStatus(link.agent), messagesRouted: link.status.messagesRouted };
    console.log(`[whatsapp] ${link.owner.email} unlinked; credentials wiped`);
  }
  wipeAuth(userId);
  return getStatus(userId);
}

/** Which users have credentials on disk (i.e. previously paired). */
export function pairedUserIds(root = AUTH_ROOT): string[] {
  try {
    if (!existsSync(root)) return [];
    return readdirSync(root, { withFileTypes: true })
      .filter(e => e.isDirectory() && existsSync(join(root, e.name, 'creds.json')))
      .map(e => e.name);
  } catch { return []; }
}

/**
 * Called once at boot. Resumes links that already have credentials so a
 * container restart does not force everyone to re-scan. Never volunteers a QR:
 * pairing is always an explicit action by a logged-in user.
 *
 * A resumed link needs the owner's email/name for logging, which lives in
 * Mongo; the lookup is best-effort and a miss degrades to the id alone rather
 * than blocking the resume.
 */
export async function initWhatsApp(): Promise<void> {
  if (!ENABLED) { console.log('[whatsapp] disabled (set WHATSAPP_ENABLED=true to enable)'); return; }

  const ids = pairedUserIds();
  if (!ids.length) { console.log('[whatsapp] enabled, no paired users — users pair at /whatsapp.html'); return; }

  for (const userId of ids.slice(0, MAX_LINKS)) {
    let email = userId;
    let name  = 'CAO user';
    try {
      const { usersCol } = await import('../db/mongo.js');
      const doc = await (await usersCol()).findOne({ _id: userId });
      if (doc) { email = doc.email ?? userId; name = doc.name ?? name; }
    } catch (err: any) {
      console.warn(`[whatsapp] could not load user ${userId} for resume: ${err.message}`);
    }
    console.log(`[whatsapp] resuming link for ${email}`);
    await connect({ userId, email, name });
  }

  if (ids.length > MAX_LINKS) {
    console.warn(`[whatsapp] ${ids.length} paired users but WHATSAPP_MAX_LINKS=${MAX_LINKS} — ${ids.length - MAX_LINKS} not resumed`);
  }
}
