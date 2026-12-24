import {
  extraCostWithheldNote,
  postExtraCostNote,
  stripExtraCostWithheldNote,
} from './extra-cost-withheld-note';

describe('extra-cost-withheld-note (staging 2026-12-23, EL-101460)', () => {
  const note = extraCostWithheldNote(5000);

  it('matn sotuvdagi bilan bir xil', () => {
    expect(note).toBe(
      "!!! Bu buyurtmadan qo'shimcha 5000 miqdorda pul ushlab qolingan",
    );
  });

  it('faqat avtomatik qator olinadi, foydalanuvchi izohi tartibi bilan qoladi', () => {
    expect(
      stripExtraCostWithheldNote(
        `Mijoz kechqurun oladi\nTEST bekor\n${note}\n!!! Buyurtma arzonroqqa sotildi!`,
      ),
    ).toBe(
      'Mijoz kechqurun oladi\nTEST bekor\n!!! Buyurtma arzonroqqa sotildi!',
    );
  });

  it('bir necha sotuv/bekordan qolgan qatorlar — hammasi olinadi', () => {
    expect(
      stripExtraCostWithheldNote(
        `Izoh\n${note}\n${extraCostWithheldNote(12500)}\r\n${extraCostWithheldNote(7000.5)}`,
      ),
    ).toBe('Izoh');
  });

  it('Pochta qoplagan xarajat qatori ham olinadi', () => {
    const post = postExtraCostNote(5000);
    expect(post).toBe("!!! Qo'shimcha xarajat 5000 — pochta qopladi");
    expect(stripExtraCostWithheldNote(`Izoh\n${post}`)).toBe('Izoh');
  });

  it('faqat avtomatik qator bo`lsa — null', () => {
    expect(stripExtraCostWithheldNote(note)).toBeNull();
  });

  it('o`xshash, lekin avtomatik bo`lmagan matn tegilmaydi; o`zgarmasa — o`sha qiymat', () => {
    const userText =
      "Bu buyurtmadan qo'shimcha 5000 miqdorda pul ushlab qolingan — mijoz aytdi\n" +
      "!!! Bu buyurtmadan qo'shimcha besh ming miqdorda pul ushlab qolingan";
    expect(stripExtraCostWithheldNote(userText)).toBe(userText);
    expect(stripExtraCostWithheldNote('')).toBe('');
    expect(stripExtraCostWithheldNote(null)).toBeNull();
    expect(stripExtraCostWithheldNote(undefined)).toBeUndefined();
  });
});
