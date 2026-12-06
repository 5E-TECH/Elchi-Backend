import {
  movedDistrictServiceRegionName,
  printRegionName,
} from './district-print-region';

/** Prod 2026-12-06: To'rtko'l (180) — geografik Qoraqalpog'iston (14), xizmat Xorazm (9). */
const tortkol = {
  id: '180',
  name: "To'rtko'l",
  region_id: '14',
  region: { id: '14', name: "Qoraqalpog'iston Respublikasi" },
  assigned_region: '9',
  assignedToRegion: { id: '9', name: 'Xorazm' },
};

describe('chekdagi viloyat nomi — o‘tkazilgan tuman', () => {
  it('o‘tkazilgan tuman — xizmat viloyati nomi', () => {
    expect(movedDistrictServiceRegionName(tortkol)).toBe('Xorazm');
    expect(printRegionName(tortkol, "Qoraqalpog'iston Respublikasi")).toBe(
      'Xorazm',
    );
  });

  it('id raqam yoki satr bo‘lsa ham bir xil (9 ↔ "9")', () => {
    expect(
      movedDistrictServiceRegionName({
        ...tortkol,
        region_id: 14 as unknown as string,
        assigned_region: 9 as unknown as string,
      }),
    ).toBe('Xorazm');
  });

  it.each([
    [
      'o‘z viloyatiga biriktirilgan',
      {
        ...tortkol,
        assigned_region: '14',
        assignedToRegion: { id: '14', name: 'Q' },
      },
    ],
    [
      'biriktirilmagan (NULL)',
      { ...tortkol, assigned_region: null, assignedToRegion: null },
    ],
    [
      'xizmat viloyati nomi kelmagan',
      { ...tortkol, assignedToRegion: { id: '9' } },
    ],
  ])('%s — avvalgi nom', (_label, district) => {
    expect(movedDistrictServiceRegionName(district)).toBeNull();
    expect(printRegionName(district, 'Andijon')).toBe('Andijon');
  });

  it('tuman yo‘q — avvalgi nom (yo‘q bo‘lsa bo‘sh)', () => {
    expect(printRegionName(null, 'Andijon')).toBe('Andijon');
    expect(printRegionName(undefined, undefined)).toBe('');
  });
});
