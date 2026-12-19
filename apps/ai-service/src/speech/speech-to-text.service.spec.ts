import { ConfigService } from '@nestjs/config';
import {
  ELEVENLABS_STT_URL,
  SpeechToTextService,
  sanitizeTranscript,
} from './speech-to-text.service';

/**
 * Bot kassir ovozli buyrug'i (ega 2026-12-18) — ElevenLabs Scribe mijozi.
 * Haqiqiy tarmoq yo'q: `fetchImpl` almashtiriladi.
 */
const OGG = Buffer.concat([Buffer.from('OggS'), Buffer.alloc(4_000, 1)]);

function setup(env: Record<string, string | undefined> = {}) {
  const values: Record<string, string | undefined> = {
    ELEVENLABS_API_KEY: 'test-key',
    ...env,
  };
  const config = {
    get: (name: string) => values[name],
  } as unknown as ConfigService;
  const service = new SpeechToTextService(config);
  const fetchMock = jest.fn<Promise<Response>, [string, RequestInit]>();
  service.fetchImpl = fetchMock;
  return { service, fetchMock };
}

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });

const request = (over: Record<string, unknown> = {}) => ({
  audio_base64: OGG.toString('base64'),
  mime: 'audio/ogg',
  ...over,
});

describe('SpeechToTextService — ElevenLabs Scribe', () => {
  const envBefore = { ...process.env };
  afterEach(() => {
    process.env = { ...envBefore };
  });

  it('⭐ ovoz → matn: multipart (file, model_id, tag_audio_events=false), xi-api-key sarlavhasi', async () => {
    const { service, fetchMock } = setup();
    fetchMock.mockResolvedValue(
      json(200, {
        text: '  Baraka MChJ ga ijara\n ikki million naqd (kulgi) ',
        language_code: 'uzb',
        language_probability: 0.93,
        audio_duration_secs: 4.2,
        words: [],
      }),
    );
    const res = await service.transcribe(request());
    expect(res).toEqual({
      ok: true,
      text: 'Baraka MChJ ga ijara ikki million naqd',
      language: 'uzb',
      language_probability: 0.93,
      duration_seconds: 4.2,
      model: 'scribe_v2',
    });
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe(ELEVENLABS_STT_URL);
    expect(init?.method).toBe('POST');
    expect(init?.headers).toEqual({ 'xi-api-key': 'test-key' });
    const form = init?.body as FormData;
    const file = form.get('file') as File;
    expect(file.type).toBe('audio/ogg');
    expect(file.name).toBe('voice.ogg');
    expect(file.size).toBe(OGG.length);
    expect(form.get('model_id')).toBe('scribe_v2');
    expect(form.get('tag_audio_events')).toBe('false');
    expect(form.get('diarize')).toBe('false');
    // Til berilmagan — avtomatik (o'zbek-rus aralash).
    expect(form.get('language_code')).toBeNull();
  });

  it('⭐ (2026-12-19) nomlar — alohida `keyterms` maydonlari; taqiqlangan belgi, raqam va takror olinadi', async () => {
    const { service, fetchMock } = setup();
    fetchMock.mockResolvedValue(json(200, { text: 'YOUME ga 110 ming' }));
    await service.transcribe(
      request({
        keyterms: [
          'YOUME',
          'youme',
          "Farg'ona",
          'Chilonzor filiali (Bahodir)',
          '8810',
          'Market 24',
          '<x>{y}[z]\\',
          'bir ikki uch tort besh olti yetti',
          null,
        ],
      }),
    );
    const form = fetchMock.mock.calls[0][1]?.body as FormData;
    expect(form.getAll('keyterms')).toEqual([
      'YOUME',
      "Farg'ona",
      'Chilonzor filiali Bahodir',
      'Market',
      'x y z',
      'bir ikki uch tort besh',
    ]);
  });

  it('⭐ provayder nomlar ro`yxatini rad etsa (422) — ro`yxatsiz qayta, ovoz yo`qolmaydi', async () => {
    const { service, fetchMock } = setup();
    fetchMock
      .mockResolvedValueOnce(json(422, { detail: 'keyterms' }))
      .mockResolvedValueOnce(json(200, { text: 'yumii ga 110 ming' }));
    const res = await service.transcribe(request({ keyterms: ['YOUME'] }));
    expect(res).toMatchObject({ ok: true, text: 'yumii ga 110 ming' });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const second = fetchMock.mock.calls[1][1]?.body as FormData;
    expect(second.getAll('keyterms')).toEqual([]);
    expect((second.get('file') as File).size).toBe(OGG.length);
  });

  it('ro`yxatsiz 422 yoki boshqa xato — qayta urinilmaydi', async () => {
    const bare = setup();
    bare.fetchMock.mockResolvedValue(json(422, {}));
    expect(await bare.service.transcribe(request())).toEqual({
      ok: false,
      reason: 'invalid_audio',
    });
    expect(bare.fetchMock).toHaveBeenCalledTimes(1);
    const busy = setup();
    busy.fetchMock.mockResolvedValue(json(429, {}));
    await busy.service.transcribe(request({ keyterms: ['YOUME'] }));
    expect(busy.fetchMock).toHaveBeenCalledTimes(1);
  });

  it('AI_STT_MODEL / AI_STT_LANGUAGE env bilan', async () => {
    const { service, fetchMock } = setup({
      AI_STT_MODEL: 'scribe_v3',
      AI_STT_LANGUAGE: 'uz',
    });
    fetchMock.mockResolvedValue(json(200, { text: 'salom' }));
    await service.transcribe(request({ mime: 'audio/ogg; codecs=opus' }));
    const form = fetchMock.mock.calls[0][1]?.body as FormData;
    expect(form.get('model_id')).toBe('scribe_v3');
    expect(form.get('language_code')).toBe('uz');
  });

  it('kalit yo‘q yoki staging’da AI o‘chiq — disabled, provayderga bormaydi', async () => {
    const noKey = setup({ ELEVENLABS_API_KEY: '' });
    expect(await noKey.service.transcribe(request())).toEqual({
      ok: false,
      reason: 'disabled',
    });
    expect(noKey.fetchMock).not.toHaveBeenCalled();

    process.env.APP_ENV = 'staging';
    process.env.STAGING_AI_ENABLED = 'false';
    const staging = setup();
    expect(await staging.service.transcribe(request())).toEqual({
      ok: false,
      reason: 'disabled',
    });
    expect(staging.fetchMock).not.toHaveBeenCalled();
  });

  it.each([
    ['tur ro‘yxatda yo‘q', { mime: 'video/mp4' }],
    ['bo‘sh', { audio_base64: '' }],
    ['juda kichik', { audio_base64: Buffer.alloc(50).toString('base64') }],
    [
      '2 MB dan katta',
      { audio_base64: Buffer.alloc(2 * 1024 * 1024 + 10).toString('base64') },
    ],
  ])('%s — invalid_audio, provayderga bormaydi', async (_n, over) => {
    const { service, fetchMock } = setup();
    expect(await service.transcribe(request(over))).toEqual({
      ok: false,
      reason: 'invalid_audio',
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([
    [401, 'network'],
    [403, 'network'],
    [422, 'invalid_audio'],
    [400, 'invalid_audio'],
    [429, 'rate_limited'],
    [500, 'network'],
  ])('provayder %i → %s', async (status, reason) => {
    const { service, fetchMock } = setup();
    fetchMock.mockResolvedValue(json(status, { detail: 'x' }));
    expect(await service.transcribe(request())).toEqual({
      ok: false,
      reason,
    });
  });

  it('tarmoq xatosi va JSON emas — network', async () => {
    const { service, fetchMock } = setup();
    fetchMock.mockRejectedValueOnce(new Error('fetch failed'));
    expect(await service.transcribe(request())).toEqual({
      ok: false,
      reason: 'network',
    });
    fetchMock.mockResolvedValueOnce(new Response('<html>', { status: 200 }));
    expect(await service.transcribe(request())).toEqual({
      ok: false,
      reason: 'network',
    });
  });

  it('muddat deyarli tugagan — provayderga bormaydi', async () => {
    const { service, fetchMock } = setup();
    expect(await service.transcribe(request(), Date.now() + 2_000)).toEqual({
      ok: false,
      reason: 'network',
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('bo‘sh ovoz — ok, matn bo‘sh (bot «gap eshitilmadi» deydi)', async () => {
    const { service, fetchMock } = setup();
    fetchMock.mockResolvedValue(json(200, { text: ' (shovqin) ' }));
    const res = await service.transcribe(request());
    expect(res).toMatchObject({ ok: true, text: '' });
  });
});

describe('sanitizeTranscript', () => {
  it('1000 belgigacha, matn bo‘lmasa — bo‘sh', () => {
    expect(sanitizeTranscript('a'.repeat(1500))).toHaveLength(1000);
    expect(sanitizeTranscript(null)).toBe('');
    expect(sanitizeTranscript(42)).toBe('');
  });
});
