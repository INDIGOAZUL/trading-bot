import type { Strategy } from '../types.js';

/** Reference strategy: buy on the first candle and never sell. Useful as a baseline. */
export const buyAndHold: Strategy = {
  name: 'buy-and-hold',
  warmup: 1,
  onCandle: () => 'buy',
};
