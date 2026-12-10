import { describe, expect, it } from 'vitest';
import { BUILTIN_PRICES, costOf, priceFor, pricingTable } from '../cost/pricing.js';
import { mergeConfig } from './merge.js';

describe('pricing: config (#35, owner decision: user layer only)', () => {
  const prices = { 'my-model': { input_per_mtok: 1, output_per_mtok: 2 } };

  it('takes prices from the user layer', () => {
    const merged = mergeConfig([{ name: 'user', origin: 'user', data: { pricing: prices } }]);
    expect(merged.errors).toEqual([]);
    expect(merged.config.pricing).toEqual(prices);
  });

  it('refuses prices from the repo, local and task layers', () => {
    for (const name of ['repo', 'local', 'task'] as const) {
      const merged = mergeConfig([{ name, origin: `${name}.yaml`, data: { pricing: prices } }]);
      expect(merged.errors, name).toEqual([
        `pricing: the ${name} layer (${name}.yaml) may not set prices; put them in your user config (~/.tacet/config.yaml)`,
      ]);
    }
  });

  it('lays the user prices over the built-in ones, by lowercased id', () => {
    const table = pricingTable({
      'My-Model': {
        input_per_mtok: 1,
        output_per_mtok: 2,
        long_context: { above_input_tokens: 1000, input_per_mtok: 3, output_per_mtok: 4 },
      },
      'claude-sonnet-5-5': { input_per_mtok: 9, output_per_mtok: 9 },
    });
    expect(priceFor('my-model', table)).toEqual({
      inputPerMTok: 1,
      outputPerMTok: 2,
      longContext: { aboveInputTokens: 1000, inputPerMTok: 3, outputPerMTok: 4 },
    });
    expect(priceFor('claude-sonnet-5-5', table)?.inputPerMTok).toBe(9);
    expect(priceFor('claude-opus-5-5', table)).toEqual(BUILTIN_PRICES['claude-opus-5-5']);
    expect(pricingTable(undefined)).toEqual(BUILTIN_PRICES);
  });

  describe('cache rates (#370)', () => {
    const merged = mergeConfig([
      {
        name: 'user',
        origin: 'user',
        data: {
          pricing: {
            cached: {
              input_per_mtok: 2,
              output_per_mtok: 10,
              cache_read_per_mtok: 0.2,
              cache_write_per_mtok: 2.5,
              long_context: {
                above_input_tokens: 1_000_000,
                input_per_mtok: 4,
                output_per_mtok: 15,
                cache_read_per_mtok: 0.4,
              },
            },
            plain: { input_per_mtok: 2, output_per_mtok: 10 },
          },
        },
      },
    ]);
    const table = pricingTable(merged.config.pricing);

    it('are accepted from the user layer and mapped onto the price', () => {
      expect(merged.errors).toEqual([]);
      expect(priceFor('cached', table)).toEqual({
        inputPerMTok: 2,
        outputPerMTok: 10,
        cacheReadPerMTok: 0.2,
        cacheWritePerMTok: 2.5,
        longContext: {
          aboveInputTokens: 1_000_000,
          inputPerMTok: 4,
          outputPerMTok: 15,
          cacheReadPerMTok: 0.4,
        },
      });
    });

    it('price cache reads and writes at them', () => {
      const price = priceFor('cached', table);
      if (!price) throw new Error('no price');
      // 1M input: 600k read at 0.2, 200k written at 2.5, 200k plain at 2; no output.
      expect(costOf(price, 1_000_000, 0, { read: 600_000, write: 200_000 })).toBeCloseTo(
        0.12 + 0.5 + 0.4,
        10,
      );
      // Above the tier: its own read rate, and its input rate for writes it gives no rate for.
      expect(costOf(price, 2_000_000, 0, { read: 1_000_000, write: 1_000_000 })).toBeCloseTo(
        0.4 + 4,
        10,
      );
    });

    it('without them, charge the cache at the input rate, as before', () => {
      const price = priceFor('plain', table);
      if (!price) throw new Error('no price');
      expect(price.cacheReadPerMTok).toBeUndefined();
      expect(price.cacheWritePerMTok).toBeUndefined();
      expect(costOf(price, 1_000_000, 0, { read: 600_000, write: 200_000 })).toBeCloseTo(2, 10);
    });

    it('price a write at the input rate when only a read rate is given', () => {
      const one = pricingTable({
        m: { input_per_mtok: 2, output_per_mtok: 1, cache_read_per_mtok: 0.2 },
      });
      const price = priceFor('m', one);
      if (!price) throw new Error('no price');
      // 1M input: 500k read at 0.2, 500k written at the input rate 2.
      expect(costOf(price, 1_000_000, 0, { read: 500_000, write: 500_000 })).toBeCloseTo(1.1, 10);
    });

    it('take a 1-hour cache write rate (#371), also within long_context', () => {
      const r = mergeConfig([
        {
          name: 'user',
          origin: 'user',
          data: {
            pricing: {
              m: {
                input_per_mtok: 2,
                output_per_mtok: 10,
                cache_write_per_mtok: 2.5,
                cache_write_1h_per_mtok: 4,
                long_context: {
                  above_input_tokens: 1_000_000,
                  input_per_mtok: 4,
                  output_per_mtok: 15,
                  cache_write_1h_per_mtok: 8,
                },
              },
            },
          },
        },
      ]);
      expect(r.errors).toEqual([]);
      const price = priceFor('m', pricingTable(r.config.pricing));
      if (!price) throw new Error('no price');
      expect(price.cacheWrite1hPerMTok).toBe(4);
      expect(price.longContext?.cacheWrite1hPerMTok).toBe(8);
      // 1M input, all written: 400k for an hour at 4, the rest at 2.5.
      expect(costOf(price, 1_000_000, 0, { write: 1_000_000, write1h: 400_000 })).toBeCloseTo(
        1.6 + 1.5,
        10,
      );
      // Above the tier: its own 1-hour rate, and its input rate for the other writes.
      expect(costOf(price, 2_000_000, 0, { write: 2_000_000, write1h: 1_000_000 })).toBeCloseTo(
        8 + 4,
        10,
      );
      // Without a 1-hour rate a 1-hour write is charged at the write rate.
      const plain = priceFor('cached', table);
      if (!plain) throw new Error('no price');
      expect(plain.cacheWrite1hPerMTok).toBeUndefined();
      expect(costOf(plain, 1_000_000, 0, { write: 1_000_000, write1h: 1_000_000 })).toBeCloseTo(
        2.5,
        10,
      );
    });

    it('refuse a negative rate or an unknown key', () => {
      for (const entry of [
        { input_per_mtok: 1, output_per_mtok: 1, cache_read_per_mtok: -1 },
        { input_per_mtok: 1, output_per_mtok: 1, cache_per_mtok: 1 },
        { input_per_mtok: 1, output_per_mtok: 1, cache_write_1h_per_mtok: -1 },
        {
          input_per_mtok: 1,
          output_per_mtok: 1,
          long_context: {
            above_input_tokens: 1,
            input_per_mtok: 1,
            output_per_mtok: 1,
            cache_write_per_mtok: -1,
          },
        },
      ]) {
        const r = mergeConfig([{ name: 'user', origin: 'user', data: { pricing: { m: entry } } }]);
        expect(r.errors.length, JSON.stringify(entry)).toBeGreaterThan(0);
      }
    });
  });
});
