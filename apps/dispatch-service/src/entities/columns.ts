import { numericTransformer } from '@app/common';

/** Dispatch entity'lari uchun umumiy ustun turlari (migratsiya 1716000000309). */
export const money = {
  type: 'numeric' as const,
  precision: 20,
  scale: 2,
  transformer: numericTransformer,
};
export const coord = {
  type: 'numeric' as const,
  precision: 9,
  scale: 6,
  transformer: numericTransformer,
};
export const accuracy = {
  type: 'numeric' as const,
  precision: 7,
  scale: 2,
  transformer: numericTransformer,
};
export const speed = {
  type: 'numeric' as const,
  precision: 6,
  scale: 2,
  transformer: numericTransformer,
};
