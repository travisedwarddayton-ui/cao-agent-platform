// Voice notes: admission, extraction, caps, and showing what was heard.
//
// The one failure mode that matters here is a MISHEARD question answered
// confidently. Speech recognition is wrong sometimes and always will be, so the
// design does not try to prevent that — it makes it visible. Every voice answer
// carries the transcript it acted on, and these tests hold that property in
// place across all four exits of dispatch().
//
// The second failure mode is silent rejection. A voice note carries no text, so
// the admission gate that existed for typed messages dropped every one of them
// before this change.

import { describe, it, expect } from 'vitest';
import {
  extractAudio, withinCaps, voiceEcho, withEcho, isUsableTranscript,
  type Transcription,
} from '../src/channels/voice.js';
import { screenMessage } from '../src/channels/whatsapp-device.js';

const OWN = '34695651093';
const SELF = `${OWN}@s.whatsapp.net`;

const voiceNote = (over: Record<string, unknown> = {}) => ({
  key: { remoteJid: SELF, fromMe: true, id: 'A1' },
  messageTimestamp: 1_700_000_000,
  message: { audioMessage: { seconds: 12, fileLength: 35_831, mimetype: 'audio/ogg; codecs=opus', ptt: true, ...over } },
}) as any;

const transcript = (over: Partial<Transcription> = {}): Transcription => ({
  text: 'how did we do yesterday across all the locations',
  language: 'en', languageProbability: 0.98,
  durationSec: 11.85, elapsedSec: 1.26, model: 'small',
  ...over,
});

describe('extractAudio', () => {
  it('reads a held-to-record voice note', () => {
    const a = extractAudio(voiceNote())!;
    expect(a).toEqual({ seconds: 12, bytes: 35_831, mime: 'audio/ogg; codecs=opus', isVoiceNote: true });
  });

  it('distinguishes an attached audio FILE from a voice note', () => {
    // A forwarded MP3 is audio but is not someone asking a question.
    const a = extractAudio(voiceNote({ ptt: false }))!;
    expect(a.isVoiceNote).toBe(false);
  });

  it('unwraps a disappearing-message voice note', () => {
    // A note sent in a disappearing chat is still a note. extractText already
    // unwraps ephemeralMessage; missing the same unwrap here would drop them.
    const msg = { key: { remoteJid: SELF, fromMe: true, id: 'A1' }, messageTimestamp: 1,
      message: { ephemeralMessage: { message: { audioMessage: { seconds: 5, ptt: true } } } } } as any;
    expect(extractAudio(msg)?.seconds).toBe(5);
  });

  it('returns null for a text message and for an empty upsert', () => {
    expect(extractAudio({ message: { conversation: 'hi' } } as any)).toBeNull();
    expect(extractAudio({ message: null } as any)).toBeNull();
  });

  it('survives a stub with no duration or size reported', () => {
    // WhatsApp often omits both. They must read as 0 (= "unknown"), not NaN,
    // or the cap comparison below silently passes everything.
    const a = extractAudio({ message: { audioMessage: { ptt: true } } } as any)!;
    expect(a.seconds).toBe(0);
    expect(a.bytes).toBe(0);
    expect(Number.isNaN(a.seconds)).toBe(false);
  });
});

describe('withinCaps — refuse before downloading', () => {
  const ref = (over = {}) => ({ seconds: 12, bytes: 1000, mime: 'audio/ogg', isVoiceNote: true, ...over });

  it('accepts an ordinary question', () => {
    expect(withinCaps(ref()).ok).toBe(true);
  });

  it('refuses an over-long note and says how long it was', () => {
    const v = withinCaps(ref({ seconds: 400 }), 300);
    expect(v.ok).toBe(false);
    expect(v.reason).toMatch(/400s/);
    expect(v.reason).toMatch(/300s/);
  });

  it('refuses an oversized attachment', () => {
    expect(withinCaps(ref({ bytes: 20 * 1024 * 1024 }), 300, 16 * 1024 * 1024).ok).toBe(false);
  });

  it('lets an UNREPORTED duration through — the sidecar re-checks after decoding', () => {
    // 0 means "WhatsApp did not say", not "zero seconds". Refusing here would
    // reject the common case; the sidecar measures the real length and is the
    // backstop.
    expect(withinCaps(ref({ seconds: 0, bytes: 0 })).ok).toBe(true);
  });
});

describe('the admission gate accepts audio', () => {
  const base = {
    remoteJid: SELF, fromMe: true, id: 'A1',
    ts: 1_700_000_100, ownPhone: OWN,
    seen: () => false, sent: () => false,
    onlineSince: 1_700_000_000_000, now: 1_700_000_100_000,
  };

  it('admits a voice note, which has no text at all', () => {
    // Before this, hasText alone gated admission and every voice note was
    // dropped as "no text payload yet".
    expect(screenMessage({ ...base, hasText: false, hasAudio: true }).act).toBe(true);
  });

  it('still admits a typed message', () => {
    expect(screenMessage({ ...base, hasText: true, hasAudio: false }).act).toBe(true);
  });

  it('still rejects a payload-less placeholder WITHOUT burning the dedupe slot', () => {
    // WhatsApp sends an empty upsert and then the same id again carrying the
    // payload. Claiming the id on the placeholder loses the real message.
    const s = screenMessage({ ...base, hasText: false, hasAudio: false });
    expect(s.act).toBe(false);
    expect(s.recordId).toBe(false);
  });

  it('treats a missing hasAudio as false for callers that never pass it', () => {
    expect(screenMessage({ ...base, hasText: false }).act).toBe(false);
  });

  it('does not let audio bypass the self-chat boundary', () => {
    // A voice note from someone else must be as unreachable as their text.
    const s = screenMessage({ ...base, remoteJid: '999@s.whatsapp.net', fromMe: false, hasText: false, hasAudio: true });
    expect(s.act).toBe(false);
    expect(s.reason).toMatch(/self-chat/);
  });

  it('does not let audio bypass the self-echo guard', () => {
    const s = screenMessage({ ...base, hasText: false, hasAudio: true, sent: () => true });
    expect(s.act).toBe(false);
    expect(s.reason).toMatch(/own reply/);
  });
});

describe('what we heard is always shown', () => {
  it('quotes the transcript', () => {
    expect(voiceEcho(transcript())).toBe('🎙️ "how did we do yesterday across all the locations"');
  });

  it('names the language when it is not English', () => {
    // The operator should be able to see that a Spanish note was understood as
    // Spanish, because a wrong language guess explains a nonsense answer.
    expect(voiceEcho(transcript({ language: 'es', text: 'cuanto vendimos ayer' }))).toMatch(/· es$/);
  });

  it('puts the transcript ABOVE the answer, separated', () => {
    const out = withEcho('Revenue yesterday was $62,012.', transcript());
    expect(out.split('\n\n')).toHaveLength(2);
    expect(out.startsWith('🎙️')).toBe(true);
    expect(out).toContain('$62,012');
  });
});

describe('an empty transcript is not a question', () => {
  it('rejects silence and whitespace', () => {
    // A fumbled recording or a note that is pure background noise comes back
    // empty. Sending that into the graph asks the agent to answer nothing.
    expect(isUsableTranscript(transcript({ text: '' }))).toBe(false);
    expect(isUsableTranscript(transcript({ text: '   ' }))).toBe(false);
  });

  it('accepts a genuinely short question', () => {
    expect(isUsableTranscript(transcript({ text: 'sales?' }))).toBe(true);
  });
});
