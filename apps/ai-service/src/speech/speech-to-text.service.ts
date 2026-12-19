import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  SPEECH_AUDIO_MAX_BYTES,
  SPEECH_TEXT_MAX_CHARS,
  isAiAllowedInEnv,
  normalizeKeyterms,
  normalizeSpeechMime,
  type AiSpeechTranscribeRequest,
  type AiSpeechTranscribeResponse,
} from '@app/common';

/** ElevenLabs Speech-to-Text (sinxron) — hujjat: /v1/speech-to-text. */
export const ELEVENLABS_STT_URL = 'https://api.elevenlabs.io/v1/speech-to-text';
export const STT_DEFAULT_MODEL = 'scribe_v2';
/** Bitta qisqa ovozli xabar uchun yetadi; gateway kutishidan qisqa. */
export const STT_TIMEOUT_MS = 25_000;
/** Shundan kam vaqt qolgan bo'lsa provayderga bormaydi (javob baribir kechikadi). */
const STT_MIN_BUDGET_MS = 3_000;
/** ElevenLabs: kamida 100 ms ovoz — juda kichik fayl ovoz emas. */
const STT_MIN_BYTES = 200;
const MAX_BASE64 = Math.ceil(SPEECH_AUDIO_MAX_BYTES / 3) * 4 + 4;

const EXT: Record<string, string> = {
  'audio/ogg': 'ogg',
  'audio/opus': 'opus',
  'audio/mpeg': 'mp3',
  'audio/mp3': 'mp3',
  'audio/mp4': 'm4a',
  'audio/m4a': 'm4a',
  'audio/x-m4a': 'm4a',
  'audio/aac': 'aac',
  'audio/webm': 'webm',
  'audio/wav': 'wav',
  'audio/x-wav': 'wav',
};

/**
 * Provayder matni → bot matni: qator / ortiqcha bo'shliq bitta bo'shliq,
 * `(kulgi)` kabi tovush teglari olib tashlanadi, 1000 belgigacha.
 */
export function sanitizeTranscript(value: unknown): string {
  if (typeof value !== 'string') return '';
  return value
    .replace(/\((?:[^()]{1,40})\)/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, SPEECH_TEXT_MAX_CHARS);
}

const numOrNull = (value: unknown): number | null =>
  typeof value === 'number' && Number.isFinite(value) ? value : null;

/**
 * `ai.speech.transcribe` — Telegram ovozli xabari → matn (ElevenLabs Scribe).
 * Kalit `ELEVENLABS_API_KEY` (faqat ai-service). Staging'da `STAGING_AI_ENABLED`
 * ga bo'ysunadi (Claude bilan bir xil). Ovoz va matn LOGGA YOZILMAYDI.
 */
@Injectable()
export class SpeechToTextService {
  private readonly logger = new Logger('SpeechToText');
  /** Testlarda almashtiriladi. */
  fetchImpl: (url: string, init: RequestInit) => Promise<Response> = (
    url,
    init,
  ) => fetch(url, init);

  constructor(private readonly config: ConfigService) {}

  private setting(name: string): string {
    const raw = this.config.get<unknown>(name);
    return typeof raw === 'string' ? raw.trim() : '';
  }

  async transcribe(
    req: AiSpeechTranscribeRequest,
    deadlineAt?: number,
  ): Promise<AiSpeechTranscribeResponse> {
    const key = this.setting('ELEVENLABS_API_KEY');
    if (!key || !isAiAllowedInEnv()) return { ok: false, reason: 'disabled' };
    const mime = normalizeSpeechMime(req?.mime);
    const base64 =
      typeof req?.audio_base64 === 'string' ? req.audio_base64 : '';
    if (!mime || !base64 || base64.length > MAX_BASE64) {
      return { ok: false, reason: 'invalid_audio' };
    }
    const audio = Buffer.from(base64, 'base64');
    if (audio.length < STT_MIN_BYTES || audio.length > SPEECH_AUDIO_MAX_BYTES) {
      return { ok: false, reason: 'invalid_audio' };
    }
    const budget =
      deadlineAt === undefined
        ? STT_TIMEOUT_MS
        : Math.min(STT_TIMEOUT_MS, deadlineAt - Date.now() - 1_000);
    if (budget < STT_MIN_BUDGET_MS) return { ok: false, reason: 'network' };

    const model = this.setting('AI_STT_MODEL') || STT_DEFAULT_MODEL;
    const keyterms = normalizeKeyterms(
      Array.isArray(req?.keyterms) ? req.keyterms : [],
    );
    const deadline = Date.now() + budget;
    const first = await this.request(
      { key, model, mime, audio, keyterms },
      deadline,
    );
    // Nomlar ro'yxati rad etilsa (400 / 422) ovoz yo'qolmasin — ro'yxatsiz yana.
    if (
      first.ok ||
      first.reason !== 'invalid_audio' ||
      !keyterms.length ||
      deadline - Date.now() < STT_MIN_BUDGET_MS
    ) {
      return first;
    }
    this.logger.warn(
      `stt_keyterms_rejected model=${model} terms=${keyterms.length} — ro'yxatsiz qayta`,
    );
    return this.request({ key, model, mime, audio, keyterms: [] }, deadline);
  }

  private async request(
    input: {
      key: string;
      model: string;
      mime: string;
      audio: Buffer;
      keyterms: readonly string[];
    },
    deadline: number,
  ): Promise<AiSpeechTranscribeResponse> {
    const { key, model, mime, audio, keyterms } = input;
    const language = this.setting('AI_STT_LANGUAGE');
    const form = new FormData();
    form.append(
      'file',
      new Blob([new Uint8Array(audio)], { type: mime }),
      `voice.${EXT[mime] ?? 'ogg'}`,
    );
    form.append('model_id', model);
    // Bo'sh — til avtomatik (o'zbek-rus aralash gap).
    if (language) form.append('language_code', language);
    form.append('tag_audio_events', 'false');
    form.append('diarize', 'false');
    // Har nom — alohida `keyterms` maydoni (rasmiy SDK bilan bir xil).
    for (const term of keyterms) form.append('keyterms', term);

    const started = Date.now();
    let res: Response;
    try {
      res = await this.fetchImpl(ELEVENLABS_STT_URL, {
        method: 'POST',
        headers: { 'xi-api-key': key },
        body: form,
        signal: AbortSignal.timeout(Math.max(1, deadline - Date.now())),
      });
    } catch (error) {
      this.logger.warn(
        `stt_failed model=${model} — ${error instanceof Error ? error.name : 'error'}`,
      );
      return { ok: false, reason: 'network' };
    }
    if (!res.ok) {
      // Javob tanasi logga yozilmaydi (unda so'rov bo'lagi bo'lishi mumkin).
      const log = `stt_failed model=${model} status=${res.status}`;
      if (res.status === 401 || res.status === 403) {
        this.logger.error(`${log} — ELEVENLABS_API_KEY rad etildi`);
        return { ok: false, reason: 'network' };
      }
      this.logger.warn(log);
      if (res.status === 429) return { ok: false, reason: 'rate_limited' };
      if (res.status === 400 || res.status === 422) {
        return { ok: false, reason: 'invalid_audio' };
      }
      return { ok: false, reason: 'network' };
    }
    let body: Record<string, unknown>;
    try {
      body = (await res.json()) as Record<string, unknown>;
    } catch {
      this.logger.warn(`stt_failed model=${model} — JSON emas`);
      return { ok: false, reason: 'network' };
    }
    const text = sanitizeTranscript(body?.text);
    const language_code =
      typeof body?.language_code === 'string'
        ? body.language_code.slice(0, 8)
        : null;
    const probability = numOrNull(body?.language_probability);
    const duration = numOrNull(body?.audio_duration_secs);
    this.logger.log(
      `stt_ok model=${model} lang=${language_code ?? '-'} p=${probability ?? '-'} secs=${duration ?? '-'} terms=${keyterms.length} chars=${text.length} ms=${Date.now() - started}`,
    );
    return {
      ok: true,
      text,
      language: language_code,
      language_probability: probability,
      duration_seconds: duration,
      model,
    };
  }
}
