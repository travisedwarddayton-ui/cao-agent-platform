// Voice notes — talk to the data instead of typing at it.
//
// WHAT THIS IS
//   A WhatsApp voice note is downloaded, transcribed on the HOST, and then fed
//   into exactly the same pipeline a typed question goes through. There is no
//   separate "voice mode": the transcript IS the question, so every guard the
//   text path already has (slash commands, the business/descriptive routing, the
//   grounding gate, chart rendering) applies unchanged.
//
// WHY THE TRANSCRIBER IS NOT IN THIS CONTAINER
//   The agents image has no ffmpeg and no CUDA and should keep it that way. The
//   host already has a whisper-env with the models cached, so transcription is a
//   loopback sidecar the container reaches over host.docker.internal — the same
//   shape as the gpu-swap service. See workers/whisper-transcribe/server.py.
//
// THE GPU IS NEVER INVOLVED
//   Qwen sits resident on the 4090 at ~23.4 of 24.5 GB. Transcribing there would
//   mean evicting the model that has to answer the question, so the sidecar is
//   pinned to CPU. Measured: a 12-second note transcribes in ~1.3s, which is
//   noise next to the 1-3s the agent graph already costs.
//
// THE TRANSCRIPT IS ALWAYS SHOWN BACK
//   Speech recognition is wrong sometimes, and a misheard question answered
//   confidently is the worst failure this feature can have. Every voice answer
//   carries the text we acted on, so a bad transcription is visible next to the
//   answer it produced rather than hidden behind it.

import type { WAMessage } from '@whiskeysockets/baileys';

/** Where the host-side transcriber lives. Loopback on the host, not public. */
const SIDECAR_URL = process.env.WHISPER_SIDECAR_URL || 'http://host.docker.internal:8102';
const SIDECAR_TOKEN = process.env.WHISPER_SIDECAR_TOKEN || '';
/** Voice is opt-in: without the sidecar running, audio should be declined cleanly. */
export const VOICE_ENABLED = process.env.WHATSAPP_VOICE_ENABLED !== 'false';

/**
 * Longest note we will transcribe. A question is short; a five-minute monologue
 * is something else and would hold the per-chat queue while it ran.
 */
export const MAX_VOICE_SECONDS = Number(process.env.WHATSAPP_MAX_VOICE_SECONDS || 300);
/** Guard before download, so a huge attachment is refused rather than pulled. */
export const MAX_VOICE_BYTES = Number(process.env.WHATSAPP_MAX_VOICE_BYTES || 16 * 1024 * 1024);

const REQUEST_TIMEOUT_MS = Number(process.env.WHISPER_TIMEOUT_MS || 120_000);

export interface AudioRef {
  /** Reported length in seconds. 0 when WhatsApp did not include it. */
  seconds: number;
  /** Reported size in bytes. 0 when absent. */
  bytes: number;
  mime: string;
  /** True for a held-to-record voice note, false for an attached audio file. */
  isVoiceNote: boolean;
}

/**
 * Find the audio payload on a message, if it has one.
 *
 * Pure and exported so the shape handling is testable without a socket. Mirrors
 * extractText's unwrapping of ephemeral messages — a disappearing-message voice
 * note is still a voice note.
 */
export function extractAudio(msg: WAMessage): AudioRef | null {
  const m = msg.message?.ephemeralMessage?.message ?? msg.message;
  const a = m?.audioMessage;
  if (!a) return null;
  return {
    seconds: Number(a.seconds ?? 0) || 0,
    bytes: Number(a.fileLength ?? 0) || 0,
    mime: String(a.mimetype ?? 'audio/ogg'),
    // ptt = push to talk. A forwarded MP3 is audio but not someone asking a
    // question, so the two are distinguished and reported differently.
    isVoiceNote: !!a.ptt,
  };
}

export interface CapVerdict { ok: boolean; reason: string }

/**
 * Check the caps BEFORE downloading. WhatsApp tells us the duration and size in
 * the message stub, so an oversized note costs nothing to refuse.
 *
 * Zero values mean "not reported", which is common, and are allowed through —
 * the sidecar re-checks the real duration after decoding and is the backstop.
 */
export function withinCaps(
  ref: AudioRef,
  maxSeconds = MAX_VOICE_SECONDS,
  maxBytes = MAX_VOICE_BYTES,
): CapVerdict {
  if (ref.seconds > maxSeconds) {
    return { ok: false, reason: `that note is ${Math.round(ref.seconds)}s long and I cap voice at ${maxSeconds}s. Send a shorter one or type the question.` };
  }
  if (ref.bytes > maxBytes) {
    return { ok: false, reason: `that audio is ${(ref.bytes / 1024 / 1024).toFixed(1)}MB, over the ${(maxBytes / 1024 / 1024).toFixed(0)}MB limit.` };
  }
  return { ok: true, reason: 'ok' };
}

export interface Transcription {
  text: string;
  language: string;
  languageProbability: number;
  durationSec: number;
  elapsedSec: number;
  model: string;
}

/** POST the audio bytes to the host sidecar. Throws with a usable message. */
export async function transcribeAudio(audio: Buffer, mime = 'audio/ogg'): Promise<Transcription> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const res = await fetch(`${SIDECAR_URL}/transcribe`, {
      method: 'POST',
      headers: {
        'Content-Type': mime,
        ...(SIDECAR_TOKEN ? { Authorization: `Bearer ${SIDECAR_TOKEN}` } : {}),
      },
      body: new Uint8Array(audio),
      signal: controller.signal,
    });
    const body = await res.json().catch(() => ({}) as any);
    if (!res.ok) {
      throw new Error(String((body as any)?.error || `transcriber returned ${res.status}`));
    }
    return body as Transcription;
  } catch (err: any) {
    if (err?.name === 'AbortError') throw new Error(`transcription timed out after ${REQUEST_TIMEOUT_MS}ms`);
    // A connection refused here means the sidecar is not running. Say that
    // plainly rather than surfacing a raw errno to someone on a phone.
    if (/ECONNREFUSED|fetch failed|ENOTFOUND/i.test(err?.message ?? '')) {
      throw new Error('the transcription service is not running on the host');
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The line that shows what we heard, prepended to the answer.
 *
 * Deliberately part of the SAME message rather than a separate "I heard…" reply:
 * a second message would double the outbound count against the reply budget that
 * exists to stop self-reply loops, and the read receipt plus the typing
 * indicator already tell the user the note arrived.
 */
export function voiceEcho(t: Transcription): string {
  const lang = t.language && t.language !== 'en' ? ` · ${t.language}` : '';
  return `🎙️ "${t.text}"${lang}`;
}

/** Prepend the echo to an answer, keeping a blank line between them. */
export function withEcho(answer: string, t: Transcription): string {
  return `${voiceEcho(t)}\n\n${answer}`.trim();
}

/**
 * A transcript can come back empty — a note that is silence, a fumbled record,
 * or a language the model could not resolve. Answering an empty question would
 * send the graph off with nothing.
 */
export function isUsableTranscript(t: Transcription): boolean {
  return t.text.trim().length >= 2;
}

/** Health of the host sidecar, for the status endpoint. Never throws. */
export async function voiceHealth(): Promise<{ ok: boolean; detail: string }> {
  if (!VOICE_ENABLED) return { ok: false, detail: 'voice disabled by config' };
  try {
    const res = await fetch(`${SIDECAR_URL}/health`, {
      signal: AbortSignal.timeout(4000),
      headers: SIDECAR_TOKEN ? { Authorization: `Bearer ${SIDECAR_TOKEN}` } : {},
    });
    if (!res.ok) return { ok: false, detail: `transcriber returned ${res.status}` };
    const b = await res.json() as any;
    return { ok: true, detail: `${b.model} on ${b.device}${b.loaded ? ' (warm)' : ''}` };
  } catch (err: any) {
    return { ok: false, detail: err?.message ?? 'unreachable' };
  }
}
