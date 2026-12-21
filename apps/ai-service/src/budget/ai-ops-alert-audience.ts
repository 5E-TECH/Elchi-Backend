/**
 * AI tizim ogohlantirishlari (kunlik shift, kalit / model) — superadmin va
 * admin'ga. Bosilganda ochiladigan sahifa — «Ops → Tizim holati» (AI holati:
 * kalit, modellar, bugungi limit). FE'da `/ops` FAQAT superadmin
 * (`canViewOpsPages`): admin u yerga kira olmaydi, shuning uchun havola faqat
 * superadminga beriladi, admin — havolasiz (xabarning o'zi ochiladi).
 * Bir dispatch'da havola bitta bo'lgani uchun rol bo'yicha alohida dispatch.
 */
export const AI_OPS_SYSTEM_LINK = '/ops?tab=system';

export const AI_OPS_ALERT_AUDIENCE: ReadonlyArray<{
  role: 'superadmin' | 'admin';
  link?: string;
}> = Object.freeze([
  { role: 'superadmin', link: AI_OPS_SYSTEM_LINK },
  { role: 'admin' },
]);
