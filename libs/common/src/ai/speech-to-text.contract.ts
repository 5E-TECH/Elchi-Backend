import type { AiRequester } from './order-extract.contract';

/**
 * `ai.speech.transcribe` RMQ kontrakti (bot kassir ovozli buyrug'i, ega
 * 2026-12-18) — api-gateway → ai-service. Telegram ovozli xabari → MATN
 * (ElevenLabs Scribe; Claude ovoz qabul qilmaydi). Matn keyin oddiy
 * `ai.finance.cash_intent` tahliliga beriladi — ovoz alohida qadam.
 *
 * ⚠️ PII: ovoz va matn logga yozilmaydi (faqat davomiylik, til, model).
 * Kalit — `ELEVENLABS_API_KEY`, FAQAT ai-service'ning `.env.ai-secrets`
 * (staging — `.env.staging.ai-secrets`) faylida. Kalit yo'q yoki staging'da
 * AI o'chiq — `disabled` (bot «ovozli buyruq yoqilmagan» deydi).
 */
export const AI_SPEECH_TRANSCRIBE_PATTERN = 'ai.speech.transcribe';

/** Bot va gateway qabul qiladigan ovoz fayli chegarasi (Telegram voice ~4 KB/s). */
export const SPEECH_AUDIO_MAX_BYTES = 2 * 1024 * 1024;

/** Ovozli buyruq davomiyligi chegarasi (soniya) — bitta kassa amali uchun yetadi. */
export const SPEECH_MAX_SECONDS = 60;

/** Matn chegarasi — `CASH_INTENT_TEXT_MAX_CHARS` bilan bir xil. */
export const SPEECH_TEXT_MAX_CHARS = 1000;

/**
 * Qabul qilinadigan ovoz turlari (ElevenLabs hujjati: ogg/opus, mp3, mp4/m4a,
 * aac, webm, wav). Telegram ovozli xabari — `audio/ogg` (Opus).
 */
export const SPEECH_AUDIO_MIME_TYPES = [
  'audio/ogg',
  'audio/opus',
  'audio/mpeg',
  'audio/mp3',
  'audio/mp4',
  'audio/m4a',
  'audio/x-m4a',
  'audio/aac',
  'audio/webm',
  'audio/wav',
  'audio/x-wav',
] as const;
export type SpeechAudioMime = (typeof SPEECH_AUDIO_MIME_TYPES)[number];

/** `audio/ogg; codecs=opus` → `audio/ogg`; ro'yxatda yo'q — null. */
export function normalizeSpeechMime(value: unknown): SpeechAudioMime | null {
  if (typeof value !== 'string') return null;
  const mime = value.split(';')[0].trim().toLowerCase();
  return (SPEECH_AUDIO_MIME_TYPES as readonly string[]).includes(mime)
    ? (mime as SpeechAudioMime)
    : null;
}

/** Nomlar ro'yxati chegarasi (provayder: ≤ 1000 ta, har biri ≤ 50 belgi, ≤ 5 so'z). */
export const SPEECH_KEYTERMS_MAX = 500;
export const SPEECH_KEYTERM_MAX_CHARS = 50;
const SPEECH_KEYTERM_MAX_WORDS = 5;

/**
 * Nomlar → provayder `keyterms`: taqiqlangan belgilar va raqamli so'zlar
 * olinadi (raqam so'zga yoyilib chegaradan oshadi), takrorlar tashlanadi,
 * tartib saqlanadi (muhimlari oldinda).
 */
export function normalizeKeyterms(values: readonly unknown[]): string[] {
  const out = new Map<string, string>();
  for (const value of values) {
    if (typeof value !== 'string') continue;
    const term = value
      .replace(/[^\p{L}\p{N}'ʻʼ‘’.&-]+/gu, ' ')
      .split(' ')
      .filter((word) => /\p{L}/u.test(word) && !/\p{N}/u.test(word))
      .slice(0, SPEECH_KEYTERM_MAX_WORDS)
      .join(' ')
      .slice(0, SPEECH_KEYTERM_MAX_CHARS)
      .trim();
    const key = term.toLowerCase();
    if (term.length < 2 || out.has(key)) continue;
    out.set(key, term);
    if (out.size >= SPEECH_KEYTERMS_MAX) break;
  }
  return [...out.values()];
}

export interface AiSpeechTranscribeRequest {
  audio_base64: string;
  mime: string;
  /**
   * (ega 2026-12-19) Ovozda uchrashi mumkin nomlar (market, filial, kuryer,
   * karta) — provayder ularni to'g'ri yozadi («yumii» emas, «YOUME»).
   */
  keyterms?: string[];
  requester?: AiRequester;
  trace_id?: string | null;
  /** Epoch ms — eskirgan xabar provayderga bormaydi (`runAiHandler`). */
  deadline_at?: number;
}

/**
 * - `disabled` — kalit yo'q yoki staging'da AI o'chiq;
 * - `invalid_audio` — fayl turi / hajmi yoki provayder ovozni o'qiy olmadi;
 * - `rate_limited` — provayder 429;
 * - `network` — boshqa xato (vaqt tugadi, 5xx, kalit rad etildi).
 */
export type AiSpeechFailureReason =
  'disabled' | 'invalid_audio' | 'rate_limited' | 'network';

export type AiSpeechTranscribeResponse =
  | {
      ok: true;
      /** Bo'sh satr — ovozda gap eshitilmadi. */
      text: string;
      language: string | null;
      language_probability: number | null;
      duration_seconds: number | null;
      model: string;
    }
  | { ok: false; reason: AiSpeechFailureReason };
