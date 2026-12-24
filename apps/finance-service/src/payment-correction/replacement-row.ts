/**
 * Tarix qatori — tahrirdan keyingi YANGI to'lov («Tuzatilgan»), ya'ni
 * `attachCorrectionViews` unga `correction.role = 'replacement'` beradigan
 * qator: `transfer_id` faol tuzatishning yangi to'lovi va o'zi keyin yana
 * tuzatilmagan (aks holda `original`), teskari yozuv ham emas.
 *
 * Bunday qatorda `payment_date` asl to'lovdan nusxalanadi, ko'rsatiladigan va
 * davr hisobidagi sana esa — tuzatish vaqti (`createdAt`; ega qarori C1).
 */
export const replacementRowSql = (alias: string, correctionsTable: string) =>
  `(${alias}."transfer_id" IS NOT NULL
     AND EXISTS (
       SELECT 1 FROM ${correctionsTable} pc
        WHERE pc."replacement_transfer_id" = ${alias}."transfer_id"
          AND pc."is_deleted" = false)
     AND NOT EXISTS (
       SELECT 1 FROM ${correctionsTable} pc
        WHERE (pc."original_transfer_id" = ${alias}."transfer_id"
            OR pc."reversal_transfer_id" = ${alias}."transfer_id")
          AND pc."is_deleted" = false))`;
