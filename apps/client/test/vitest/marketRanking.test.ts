import { describe, expect, it } from "vitest";

import {
  liquidationBonus,
  liquidationIncentiveFactor,
  type MarketInput,
  marketNotes,
  rankMarket,
  sortRankedMarkets,
  toCsv,
} from "../../src/utils/marketRanking.js";

const WAD = 10n ** 18n;
const lltv = (percent: number) => BigInt(Math.round(percent * 100)) * (WAD / 10_000n);

function market(overrides: Partial<MarketInput> = {}): MarketInput {
  return {
    marketId: "0x01",
    lltv: lltv(86),
    loanSymbol: "USDC",
    loanAddress: "0x0000000000000000000000000000000000000001",
    collateralSymbol: "WETH",
    collateralAddress: "0x0000000000000000000000000000000000000002",
    borrowUsd: 1_000_000,
    supplyUsd: 1_500_000,
    liquidityUsd: 500_000,
    borrowApy: 0.05,
    warnings: [],
    ...overrides,
  };
}

describe("liquidation incentive", () => {
  it("matches Morpho's formula at common LLTVs", () => {
    expect(liquidationBonus(lltv(77))).toBeCloseTo(0.0741, 3);
    expect(liquidationBonus(lltv(86))).toBeCloseTo(0.0438, 3);
    expect(liquidationBonus(lltv(91.5))).toBeCloseTo(0.0262, 3);
    expect(liquidationBonus(lltv(94.5))).toBeCloseTo(0.0167, 3);
  });

  it("is capped at 15%", () => {
    expect(liquidationIncentiveFactor(lltv(20))).toBe(1.15);
    expect(liquidationIncentiveFactor(lltv(50))).toBe(1.15);
  });

  it("pays less as LLTV rises", () => {
    expect(liquidationBonus(lltv(77))).toBeGreaterThan(liquidationBonus(lltv(86)));
    expect(liquidationBonus(lltv(86))).toBeGreaterThan(liquidationBonus(lltv(91.5)));
  });
});

describe("rankMarket", () => {
  it("buckets positions by health factor and sums debt", () => {
    const ranked = rankMarket(market(), [
      { healthFactor: 0.98, borrowUsd: 1_000 },
      { healthFactor: 1.03, borrowUsd: 2_000 },
      { healthFactor: 1.1, borrowUsd: 4_000 },
      { healthFactor: 1.5, borrowUsd: 8_000 },
    ]);

    expect(ranked.liquidatableCount).toBe(1);
    expect(ranked.liquidatableDebtUsd).toBe(1_000);
    expect(ranked.nearCount).toBe(2);
    expect(ranked.nearDebtUsd).toBe(3_000);
    expect(ranked.watchCount).toBe(3);
    expect(ranked.watchDebtUsd).toBe(7_000);
  });

  it("computes potential bonus from near-liquidation debt only", () => {
    const ranked = rankMarket(market({ lltv: lltv(77) }), [
      { healthFactor: 1.0, borrowUsd: 10_000 },
      { healthFactor: 1.12, borrowUsd: 90_000 },
    ]);

    expect(ranked.potentialBonusUsd).toBeCloseTo(10_000 * 0.0741, 0);
  });

  it("ignores bad data instead of crashing", () => {
    const ranked = rankMarket(market(), [
      { healthFactor: Number.NaN, borrowUsd: 5_000 },
      { healthFactor: 1.0, borrowUsd: 0 },
      { healthFactor: 1.0, borrowUsd: -5 },
    ]);

    expect(ranked.nearCount).toBe(0);
    expect(ranked.potentialBonusUsd).toBe(0);
  });

  it("handles a market with no risky positions", () => {
    const ranked = rankMarket(market(), []);

    expect(ranked.watchCount).toBe(0);
    expect(ranked.potentialBonusUsd).toBe(0);
  });
});

describe("sortRankedMarkets", () => {
  it("puts the biggest potential bonus first, then watch debt, then size", () => {
    const a = rankMarket(market({ marketId: "0xa", lltv: lltv(77) }), [
      { healthFactor: 1.0, borrowUsd: 50_000 },
    ]);
    const b = rankMarket(market({ marketId: "0xb", lltv: lltv(91.5) }), [
      { healthFactor: 1.0, borrowUsd: 50_000 },
    ]);
    const c = rankMarket(market({ marketId: "0xc", borrowUsd: 9_000_000 }), []);
    const d = rankMarket(market({ marketId: "0xd", borrowUsd: 100_000 }), []);

    expect(sortRankedMarkets([d, c, b, a]).map((m) => m.marketId)).toEqual([
      "0xa",
      "0xb",
      "0xc",
      "0xd",
    ]);
  });

  it("does not mutate its input", () => {
    const input = [
      rankMarket(market({ marketId: "0x1" }), []),
      rankMarket(market({ marketId: "0x2" }), []),
    ];
    const copy = [...input];
    sortRankedMarkets(input);

    expect(input).toEqual(copy);
  });
});

describe("notes and export", () => {
  it("flags risky traits", () => {
    const ranked = rankMarket(
      market({ lltv: lltv(91.5), liquidityUsd: 1, warnings: ["unrecognized_collateral(YELLOW)"] }),
      [{ healthFactor: 0.9, borrowUsd: 200 }],
    );
    const notes = marketNotes(ranked).join(" | ");

    expect(notes).toContain("liquidatable now");
    expect(notes).toContain("low bonus");
    expect(notes).toContain("almost no liquidity");
    expect(notes).toContain("tiny debt");
    expect(notes).toContain("unrecognized_collateral(YELLOW)");
  });

  it("writes CSV with a header, escaped fields and route hints", () => {
    const ranked = rankMarket(market({ marketId: "0xabc", warnings: ['say "hi", ok'] }), [
      { healthFactor: 1.0, borrowUsd: 1_000 },
    ]);
    const csv = toCsv([ranked], { "0xabc": "V3 direct pool (fee 500)" });
    const lines = csv.split("\n");

    expect(lines[0]).toContain("marketId,loan,collateral");
    expect(lines).toHaveLength(2);
    expect(lines[1]).toContain("0xabc,USDC,WETH,86.00");
    expect(lines[1]).toContain("V3 direct pool (fee 500)");
    expect(lines[1]).toContain('"warning: say ""hi"", ok"');
  });
});
