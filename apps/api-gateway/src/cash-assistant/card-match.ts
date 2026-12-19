import type { CashIntentCardRef, CashIntentOperation } from '@app/common';
import { GENERIC_WORDS_RE, nameWords, uzStem } from './name-words';

/**
 * (ega 2026-12-19) Kartalar faqat «Humo» / «Uzcard» emas — odam nomi bilan
 * ham ataladi. AI tanlagan karta MATN (yoki chek) bilan tekshiriladi: aniq
 * aytilgan bo'lsa — qoladi, aks holda bo'shatiladi va bot «Qaysi karta?»
 * deb so'raydi. Bu fayl faqat solishtiradi — hech narsa yozmaydi.
 */

export type CardSlot = 'card' | 'from_card' | 'to_card';

/**
 * Karta nega tanlanmagani (bot izohi uchun):
 *   - `unnamed` — aytilmagan yoki tanilmagan;
 *   - `ambiguous` — aytilgan nomga bir nechta karta mos;
 *   - `receipt_conflict` — matndagi karta chekdagi kartaga mos emas.
 */
export interface CardSlotMatch {
  reason: 'unnamed' | 'ambiguous' | 'receipt_conflict';
  /** Ehtimoliy kartalar — bot tugmalarda oldin chiqaradi. */
  card_ids: string[];
}

export type CashAssistantCardMatch = Partial<Record<CardSlot, CardSlotMatch>>;

export interface PickedCards {
  card_id: string | null;
  from_card_id: string | null;
  to_card_id: string | null;
}

/** Summa o'rniga qo'yiladigan belgi-so'z (yonma-yonlik buzilsin). */
const AMOUNT_MARK = ' zzsummazz ';
const CARD_NUMBER_RE = /(?<!\d)(?:\d{4}[ -]?){3}(\d{4})(?!\d)/g;
const AMOUNT_RES: readonly RegExp[] = [
  /\d[\d .,]*\s*(?:(?:mln|mill?ion|mlrd|milliard|ming|so['ʻʼ‘’]?m|sum|млн|миллион|млрд|минг|тыс|сум|сўм)\p{L}*|[kк](?!\p{L}))/giu,
  /(?<!\d)\d{1,3}(?:[ .,]\d{3})+(?!\d)/g,
  /(?<!\d)\d{5,}(?!\d)/g,
];
/** Karta nomidagi farqlamaydigan so'zlar. */
const CARD_GENERIC_RE = /^(kart\p{L}*|card|plastik\p{L}*)$/u;
const CARD_TOKEN_RE = /^(kart|plastik)/u;
/** «Kamola kartasidan», «Kamola kartasi» — nom aynan karta haqida. */
const CARD_POSSESSIVE_RE = /^(kartasi|kartochkasi|plastigi)/u;
/** Ruscha: «с карты Камола», «на карту Камола». */
const CARD_BEFORE_RE = /^(karti|kartu|karte|kartochk[iu])$/u;
/** Alohida aytilgan to'lov usuli — nom kartaga emas, odamga tegishli. */
const METHOD_TOKEN_RE =
  /^(naqd|naxt|nalich|nalik|cash|kesh|click|clik|klik|payme|peyme|peymi|uzum)/u;
const HONORIFIC_RE = /^(aka|opa|uka|xola|amaki|domla|hoji)(ning)?$/u;
const MAIN_WORD_RE = /^(asosiy|osnovn\p{L}*)$/u;
const BANK_GENERIC_RE = /^(bank|banki|atb|aj|ak|xatb)$/u;
/** Brend nomlari — bu so'zlar bilan odam / filial qidirilmaydi. */
const BRAND_WORDS: ReadonlySet<string> = new Set(
  [
    'humo',
    'uzcard',
    'uz',
    'visa',
    'viza',
    'mastercard',
    'master',
    'click',
    'payme',
    'uzum',
    'asosiy',
    'korporativ',
    'hq',
  ].map(fold),
);

/** Yozilishi har xil, o'qilishi bir: «Xumo» = «Humo», «Uzkard» = «Uzcard». */
function fold(word: string): string {
  return word
    .replace(/x/g, 'h')
    .replace(/[cq]/g, 'k')
    .replace(/w/g, 'v')
    .replace(/(\p{L})\1+/gu, '$1');
}

interface Token {
  word: string;
  stem: string | null;
  full: string;
  root: string | null;
  digits: boolean;
}

/** Matn → so'zlar (summalar tashlanadi, to'liq karta raqami → oxirgi 4). */
function tokenize(text: string): Token[] {
  let raw = text.replace(CARD_NUMBER_RE, ' $1 ');
  for (const re of AMOUNT_RES) raw = raw.replace(re, AMOUNT_MARK);
  return nameWords(raw, true).map((word) => {
    const stem = uzStem(word);
    return {
      word,
      stem,
      full: fold(word),
      root: stem ? fold(stem) : null,
      digits: /^\d+$/.test(word),
    };
  });
}

const tokenIs = (token: Token, key: string) =>
  token.full === key || token.root === key;

interface Hit {
  key: string;
  index: number;
}

/** Ibora so'zlari matnda: har so'z alohida yoki qo'shib / ajratib yozilgan. */
function phraseHits(
  words: readonly string[],
  keys: readonly string[],
  tokens: readonly Token[],
  skip: ReadonlySet<number>,
): Hit[] {
  const hits: Hit[] = [];
  const joined = words.join('');
  tokens.forEach((token, index) => {
    if (skip.has(index)) return;
    // «uzcard» ~ «Uz Card».
    if (words.length > 1 && joined.length >= 4 && tokenIs(token, joined)) {
      for (const key of keys) hits.push({ key, index });
      return;
    }
    for (const key of keys) {
      if (/^\d+$/.test(key) && key.length !== 4) {
        // «Humo 2» — raqam faqat o'z nomidan keyin darhol («humodan 2» — emas).
        const prev = index > 0 ? tokens[index - 1].full : null;
        if (tokenIs(token, key) && prev !== null && words.includes(prev)) {
          hits.push({ key, index });
        }
      } else if (tokenIs(token, key)) {
        hits.push({ key, index });
      }
    }
    // «uz card» ~ «Uzcard», «kapital bank» ~ «Kapitalbank».
    const next = tokens[index + 1];
    if (next && !skip.has(index + 1) && !token.digits) {
      const pair = [next.word, next.stem]
        .filter((part): part is string => part !== null)
        .map((part) => fold(token.word + part));
      for (const key of keys) {
        if (key.length >= 4 && pair.includes(key)) {
          hits.push({ key, index: index + 1 });
        }
      }
    }
  });
  return hits;
}

interface CardHits {
  card: CashIntentCardRef;
  keys: ReadonlySet<string>;
  indexes: number[];
  /** Nomining hamma so'zi matnda bor. */
  full: boolean;
}

function cardWords(card: CashIntentCardRef): string[] {
  const strip = (words: string[]) =>
    words.filter((word) => !CARD_GENERIC_RE.test(word)).map(fold);
  const own = strip(nameWords(card.name));
  return own.length ? own : strip(nameWords(card.name, true));
}

function hitsOfCard(
  card: CashIntentCardRef,
  tokens: readonly Token[],
  skip: ReadonlySet<number>,
): CardHits {
  const words = cardWords(card);
  const hits = phraseHits(words, words, tokens, skip);
  const full =
    words.length > 0 && words.every((w) => hits.some((h) => h.key === w));
  if (card.last4) {
    hits.push(...phraseHits([], [card.last4], tokens, skip));
  }
  if (card.bank_name) {
    const bank = nameWords(card.bank_name, true).map(fold);
    const keys = bank.filter((word) => !BANK_GENERIC_RE.test(word));
    hits.push(...phraseHits(bank, keys, tokens, skip));
  }
  if (card.is_default) {
    // «asosiy kartadan» — nomi boshqacha bo'lsa ham Asosiy karta.
    tokens.forEach((token, index) => {
      const next = tokens[index + 1];
      if (
        !skip.has(index) &&
        MAIN_WORD_RE.test(token.word) &&
        next &&
        CARD_TOKEN_RE.test(next.word)
      ) {
        hits.push({ key: 'asosiy', index });
      }
    });
  }
  return {
    card,
    keys: new Set(hits.map((h) => h.key)),
    indexes: [...new Set(hits.map((h) => h.index))],
    full,
  };
}

const covers = (a: ReadonlySet<string>, b: ReadonlySet<string>) =>
  [...b].every((key) => a.has(key));

/** Matnda eng aniq aytilgan kartalar (boshqa karta ustun bo'lmaganlari). */
function topCards(
  cards: readonly CashIntentCardRef[],
  tokens: readonly Token[],
  skip: ReadonlySet<number>,
): Array<CardHits & { certain: boolean }> {
  const hit = cards
    .map((card) => hitsOfCard(card, tokens, skip))
    .filter((h) => h.keys.size > 0);
  const same = (a: CardHits, b: CardHits) =>
    a.keys.size === b.keys.size && covers(a.keys, b.keys);
  const better = (a: CardHits, b: CardHits) =>
    same(a, b) ? a.full && !b.full : covers(a.keys, b.keys);
  const top = hit.filter((x) => !hit.some((y) => y !== x && better(y, x)));
  return top.map((x) => ({
    ...x,
    certain: !top.some((y) => y !== x && same(x, y)),
  }));
}

/**
 * Nomdan keyin darhol «karta» so'zi («Kamola kartasidan», «Kamola opa
 * kartaga»): `possessive` — aynan shu odam nomidagi karta; `attached` —
 * nom qo'shimchasiz va yonida karta; `null` — karta bilan bog'lanmagan.
 * `skip` — shu kartaning boshqa so'zlari («Kamola Humo kartasidan»).
 */
function cardCue(
  indexes: readonly number[],
  keys: ReadonlySet<string>,
  tokens: readonly Token[],
  skip: readonly number[] = indexes,
): 'possessive' | 'attached' | null {
  let cue: 'attached' | null = null;
  for (const index of indexes) {
    const token = tokens[index];
    const prev = index > 0 ? tokens[index - 1] : null;
    if (prev && CARD_BEFORE_RE.test(prev.word)) return 'possessive';
    // Nom qo'shimchali («Kamolaga karta orqali») — keyingi «karta» alohida.
    const inflected =
      !keys.has(token.full) && !!token.stem && !/ning$/u.test(token.word);
    if (inflected) continue;
    let next = index + 1;
    while (
      next < tokens.length &&
      (HONORIFIC_RE.test(tokens[next].word) || skip.includes(next))
    ) {
      next += 1;
    }
    const word = tokens[next]?.word ?? '';
    if (CARD_POSSESSIVE_RE.test(word)) return 'possessive';
    if (CARD_TOKEN_RE.test(word)) cue = 'attached';
  }
  return cue;
}

const indexesOf = (tokens: readonly Token[], keys: ReadonlySet<string>) =>
  tokens
    .map((token, i) => ([...keys].some((k) => tokenIs(token, k)) ? i : -1))
    .filter((i) => i >= 0);

/** Kontragent nomi so'zlari matnda — karta nomi deb hisoblanmaydi. */
function counterpartyIndexes(
  names: readonly (string | null | undefined)[],
  tokens: readonly Token[],
): Set<number> {
  const out = new Set<number>();
  for (const name of names) {
    for (const word of nameWords(String(name ?? ''))) {
      const forms = nameForms(word);
      const index = tokens.findIndex(
        (token, i) =>
          !out.has(i) &&
          !CARD_POSSESSIVE_RE.test(tokens[i + 1]?.word ?? '') &&
          forms.some((form) => tokenIs(token, form)),
      );
      if (index >= 0) out.add(index);
    }
  }
  return out;
}

/** «… Tuzatish: …» — oxirgi tuzatish qismi (davom xabari). */
function correctionPart(text: string): string | null {
  const parts = text.split(/(?:^|\n)Tuzatish:/u);
  return parts.length > 1 ? parts[parts.length - 1] : null;
}

const SINGLE_CARD_OPERATIONS: ReadonlySet<CashIntentOperation> = new Set([
  'expense',
  'market_payment',
  'courier_receive',
  'branch_receive',
  'salary_payment',
]);

/** Shu amalda qaysi karta(lar) kerak. */
function cardSlots(
  operation: CashIntentOperation,
  method: string | null,
): CardSlot[] {
  if (operation === 'card_transfer') return ['from_card', 'to_card'];
  if (operation === 'card_convert') return ['card'];
  return SINGLE_CARD_OPERATIONS.has(operation) && method === 'card'
    ? ['card']
    : [];
}

type SlotResult = { id: string; match?: undefined } | { match: CardSlotMatch };

const unique = (ids: readonly (string | null)[]): string[] => [
  ...new Set(ids.filter((id): id is string => id !== null)),
];

function resolveSlot(input: {
  /** AI tanlagan karta. */
  picked: string | null;
  /** Chekdagi kartamiz oxirgi 4 raqamiga mos kartalar. */
  receiptIds: readonly string[];
  top: ReadonlyArray<CardHits & { certain: boolean }>;
  tokens: readonly Token[];
  /** Yagona kartali amal — «Kamola kartasidan» ni AI siz ham to'ldiramiz. */
  fillFromCue: boolean;
}): SlotResult {
  const { picked, receiptIds, top } = input;
  const chosen = top.find((x) => x.card.id === picked);
  let named: string | null = chosen?.certain ? chosen.card.id : null;
  if (!named && !picked && input.fillFromCue) {
    const cued = top.filter(
      (x) =>
        cardCue(x.indexes, x.keys, input.tokens) !== null ||
        (x.card.last4 !== null && x.keys.has(x.card.last4)),
    );
    if (cued.length === 1 && cued[0].certain) named = cued[0].card.id;
  }
  if (receiptIds.length) {
    if (named) {
      return receiptIds.includes(named)
        ? { id: named }
        : {
            match: {
              reason: 'receipt_conflict',
              card_ids: unique([...receiptIds, named]),
            },
          };
    }
    return receiptIds.length === 1
      ? { id: receiptIds[0] }
      : { match: { reason: 'ambiguous', card_ids: unique(receiptIds) } };
  }
  if (named) return { id: named };
  return {
    match: {
      reason: top.some((x) => !x.certain) ? 'ambiguous' : 'unnamed',
      card_ids: unique([...top.map((x) => x.card.id), picked]),
    },
  };
}

/**
 * AI tanlagan kartalarni matn va chek bilan tekshiradi. Aniq bo'lmagani —
 * `null` (bot so'raydi), sababi va ehtimoliy kartalar — `match` da.
 */
export function resolveCards(input: {
  text: string;
  operation: CashIntentOperation;
  method: string | null;
  cards: readonly CashIntentCardRef[];
  picked: PickedCards;
  /** Kontragent sifatida tanilgan nomlar — karta nomi emas. */
  counterpartyNames: readonly (string | null | undefined)[];
  receiptLast4: { payer: string | null; recipient: string | null };
}): PickedCards & { match: CashAssistantCardMatch | null } {
  const { cards, picked } = input;
  if (!cards.length) return { ...picked, match: null };
  const read = (text: string) => {
    const tokens = tokenize(text);
    const skip = counterpartyIndexes(input.counterpartyNames, tokens);
    return { tokens, top: topCards(cards, tokens, skip) };
  };
  const whole = read(input.text);
  const transfer = input.operation === 'card_transfer';
  // Davom xabarida karta aytilgan bo'lsa — oldingi xabardagisi eskirgan.
  const correction = transfer ? null : correctionPart(input.text);
  const fixed = correction ? read(correction) : null;
  const { tokens, top } = fixed?.top.length ? fixed : whole;
  const receiptIds = (last4: string | null) =>
    last4 ? cards.filter((c) => c.last4 === last4).map((c) => c.id) : [];
  const ours =
    input.operation === 'courier_receive' ||
    input.operation === 'branch_receive'
      ? input.receiptLast4.recipient
      : input.operation === 'expense' ||
          input.operation === 'market_payment' ||
          input.operation === 'salary_payment'
        ? input.receiptLast4.payer
        : null;
  const slot = (id: string | null, last4: string | null, fill: boolean) =>
    resolveSlot({
      picked: id,
      receiptIds:
        input.method === 'card_to_market' || input.method === 'cash'
          ? []
          : receiptIds(last4),
      top,
      tokens,
      fillFromCue: fill,
    });
  // Bitta karta bo'lsa — adashadigan narsa yo'q.
  const card: SlotResult =
    cards.length === 1
      ? { id: cards[0].id }
      : slot(picked.card_id, ours, !transfer);
  const from = slot(
    picked.from_card_id,
    transfer ? input.receiptLast4.payer : null,
    false,
  );
  const to = slot(
    picked.to_card_id,
    transfer ? input.receiptLast4.recipient : null,
    false,
  );
  const results: Record<CardSlot, SlotResult> = {
    card,
    from_card: from,
    to_card: to,
  };
  const match: CashAssistantCardMatch = {};
  for (const key of cardSlots(input.operation, input.method)) {
    const result = results[key];
    if (result.match) match[key] = result.match;
  }
  const idOf = (result: SlotResult) => ('id' in result ? result.id : null);
  return {
    card_id: idOf(card),
    from_card_id: idOf(from),
    to_card_id: idOf(to),
    match: Object.keys(match).length ? match : null,
  };
}

/** Nom so'zlarining asosiy va qo'shimchasiz shakllari. */
const nameForms = (word: string) =>
  [word, uzStem(word)].filter((form): form is string => !!form).map(fold);

/** Nomi `name` ning hamma so'zini o'z ichiga olgan kartalar. */
function cardsCoveringName(
  name: string | null,
  cards: readonly CashIntentCardRef[],
): CashIntentCardRef[] {
  const words = nameWords(String(name ?? ''));
  if (!words.length) return [];
  return cards.filter((card) => {
    const own = cardWords(card);
    return words.every((word) =>
      nameForms(word).some((form) => own.includes(form)),
    );
  });
}

/** Nomning matndagi o'rni va shu nomli kartalarning qolgan so'zlari. */
function locateName(
  text: string,
  name: string | null,
  covering: readonly CashIntentCardRef[],
) {
  const tokens = tokenize(text);
  const cardKeys = new Set(covering.flatMap(cardWords));
  const keys = new Set(
    nameWords(String(name ?? ''))
      .flatMap(nameForms)
      .filter((form) => cardKeys.has(form)),
  );
  const own = indexesOf(tokens, keys);
  const skip = indexesOf(tokens, cardKeys);
  return { tokens, keys, own, skip };
}

/**
 * «Kamola kartasidan 500 ming reklama» — AI «Kamola» ni firma / odam deb ham
 * yozishi mumkin («Kimga: Kamola»). Nom matnda faqat karta nomi sifatida
 * kelgan bo'lsa — kontragent emas.
 */
export function isCardNameOnly(
  text: string,
  name: string | null,
  cards: readonly CashIntentCardRef[],
): boolean {
  const covering = cardsCoveringName(name, cards);
  if (!covering.length) return false;
  const { tokens, keys, own, skip } = locateName(text, name, covering);
  return (
    own.length > 0 &&
    own.every((i) => cardCue([i], keys, tokens, skip) !== null)
  );
}

/** Nom ham kartaga, ham kontragentga mos — bot avval qaysi biri ekanini so'raydi. */
export interface CashAssistantNameConflict {
  name: string;
  /** `from` — pul shu nomdan, `to` — shu nomga. */
  direction: 'from' | 'to';
  card_ids: string[];
  types: Array<'market' | 'courier' | 'branch' | 'staff'>;
}

/**
 * AI nomni KONTRAGENT deb o'qigan (kuryer / filial / market), lekin shu nomda
 * kartamiz ham bor. Matnda odam ekani aniq bo'lsa («kuryer Kamola», usul
 * alohida aytilgan, boshqa kartaga tushgan) — savol yo'q.
 */
export function counterpartyLooksLikeCard(input: {
  text: string;
  name: string | null;
  cards: readonly CashIntentCardRef[];
  /** Matn / chekdan aniqlangan karta. */
  cardId: string | null;
}): string[] {
  const covering = cardsCoveringName(input.name, input.cards);
  if (!covering.length) return [];
  const ids = covering.map((c) => c.id);
  // Pul boshqa kartaga tushgan / boshqasidan ketgan — nom odamniki.
  if (input.cardId && input.cards.length > 1 && !ids.includes(input.cardId)) {
    return [];
  }
  const { tokens, keys, own, skip } = locateName(
    input.text,
    input.name,
    covering,
  );
  if (!own.length) return [];
  const generic = new RegExp(GENERIC_WORDS_RE.source, 'iu');
  const isGeneric = (i: number) => !!tokens[i] && generic.test(tokens[i].word);
  // «kuryer Kamola», «Kamola filiali» — odam / filial ekani aytilgan.
  if (own.some((i) => isGeneric(i - 1) || isGeneric(i + 1))) return [];
  if (cardCue(own, keys, tokens, skip) !== null) return ids;
  // «Kamoladan 500 ming click oldim», «… kartaga tushdi» — usul alohida.
  const bare = tokens.some(
    (token, i) =>
      !skip.includes(i) &&
      (METHOD_TOKEN_RE.test(token.word) || CARD_TOKEN_RE.test(token.word)),
  );
  return bare ? [] : ids;
}

/**
 * AI nomni KARTA deb o'qigan, lekin matnda «karta» so'zi yonida yo'q
 * («Kamoladan Humoga 500 ming») — shu nomdagi kontragentni tekshirish kerak
 * bo'lgan nom. Brend nomlari («Humo», «Uzcard») — tekshirilmaydi.
 */
export function cardLooksLikePerson(
  text: string,
  cardId: string | null,
  cards: readonly CashIntentCardRef[],
): string | null {
  const card = cards.find((c) => c.id === cardId);
  if (!card) return null;
  const tokens = tokenize(text);
  const keys = new Set(cardWords(card));
  const indexes = indexesOf(tokens, keys);
  if (!indexes.length || cardCue(indexes, keys, tokens) !== null) return null;
  const said = card.name.split(/\s+/).filter((part) =>
    nameWords(part).some((word) => {
      const key = fold(word);
      return (
        !BRAND_WORDS.has(key) &&
        !/^\d+$/.test(key) &&
        tokens.some((token) => tokenIs(token, key))
      );
    }),
  );
  return said.length ? said.join(' ') : null;
}
