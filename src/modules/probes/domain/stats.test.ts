import { describe, expect, it } from 'vitest';

import { percentileCont, uptimePercent } from './stats.js';

/** SC-08. The expected numbers are PostgreSQL's percentile_cont results for the same input. */
describe('percentileCont', () => {
  it('is null for no data', () => {
    expect(percentileCont([], 0.5)).toBeNull();
  });

  it('a single value is every percentile', () => {
    expect(percentileCont([42], 0.5)).toBe(42);
    expect(percentileCont([42], 0.95)).toBe(42);
  });

  it('interpolates linearly between neighbours', () => {
    // select percentile_cont(0.5) within group (order by x) from unnest('{10,20,30,40}'::int[]) x -> 25
    expect(percentileCont([10, 20, 30, 40], 0.5)).toBe(25);
    // percentile_cont(0.95) over 1..10 -> 9.55 -> rounded 10
    expect(percentileCont([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 0.95)).toBe(10);
    // percentile_cont(0.9) over 1..10 -> 9.1 -> rounded 9
    expect(percentileCont([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 0.9)).toBe(9);
  });

  it('hits exact elements at their positions', () => {
    expect(percentileCont([10, 20, 30], 0)).toBe(10);
    expect(percentileCont([10, 20, 30], 0.5)).toBe(20);
    expect(percentileCont([10, 20, 30], 1)).toBe(30);
  });
});

describe('uptimePercent', () => {
  it('is null when nothing was checked', () => {
    expect(uptimePercent({ total: 0, up: 0, slow: 0 })).toBeNull();
  });

  it('counts slow as available (spec §9.4)', () => {
    expect(uptimePercent({ total: 4, up: 2, slow: 1 })).toBe(75);
  });

  it('rounds to two decimals', () => {
    expect(uptimePercent({ total: 3, up: 2, slow: 0 })).toBe(66.67);
    expect(uptimePercent({ total: 3, up: 3, slow: 0 })).toBe(100);
  });
});
