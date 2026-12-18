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

export interface AiSpeechTranscribeRequest {
  audio_base64: string;
  mime: string;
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
