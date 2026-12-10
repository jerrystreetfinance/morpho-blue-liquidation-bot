/**
 * Pure helpers for ranking Morpho markets as liquidation targets.
 * No network access here, so everything in this file is unit-testable.
 */

const WAD = 10n ** 18n;

/** Morpho Blue liquidation incentive parameters (see Morpho Blue docs, "Liquidation"). */
const LIF_CURSOR = 0.3;
const MAX_LIF = 1.15;

/**
 * Liquidation incentive factor for a market: the collateral value a liquidator receives
 * per unit of debt value repaid. `lltv` is the on-chain WAD value (1e18 = 100%).
 *
 * LIF = min(1.15, 1 / (0.3 * LLTV + 0.7))
 */
export function liquidationIncentiveFactor(lltv: bigint): number {
  const lltvFloat = Number((lltv * 10_000n) / WAD) / 10_000;
  return Math.min(MAX_LIF, 1 / (LIF_CURSOR * lltvFloat + (1 - LIF_CURSOR)));
}

/** Gross liquidation bonus as a fraction (0.044 = 4.4%). */
export function liquidationBonus(lltv: bigint): number {
  return liquidationIncentiveFactor(lltv) - 1;
}

export interface PositionRisk {
  healthFactor: number;
  borrowUsd: number;
}

export interface MarketInput {
  marketId: string;
  lltv: bigint;
  loanSymbol: string;
  loanAddress: string;
  collateralSymbol: string;
  collateralAddress: string;
  borrowUsd: number;
  supplyUsd: number;
  liquidityUsd: number;
  borrowApy: number;
  warnings: string[];
}

export interface RankedMarket extends MarketInput {
  bonusPct: number;
  /** Positions already liquidatable (health factor below 1). */
  liquidatableCount: number;
  liquidatableDebtUsd: number;
  /** Positions at or below the "near" health factor (includes liquidatable ones). */
  nearCount: number;
  nearDebtUsd: number;
  /** Positions at or below the "watch" health factor (includes near ones). */
  watchCount: number;
  watchDebtUsd: number;
  /** Gross bonus (USD) if every near-liquidation position were liquidated in full. */
  potentialBonusUsd: number;
}

export interface RankOptions {
  /** Health factor at or below which a position counts as "near" liquidation. */
  nearHealthFactor: number;
  /** Larger health factor used for the wider "watch" bucket. */
  watchHealthFactor: number;
}

export const DEFAULT_RANK_OPTIONS: RankOptions = {
  nearHealthFactor: 1.05,
  watchHealthFactor: 1.15,
};

/** Combine a market with the risky positions inside it. */
export function rankMarket(
  market: MarketInput,
  positions: PositionRisk[],
  options: RankOptions = DEFAULT_RANK_OPTIONS,
): RankedMarket {
  const bonus = liquidationBonus(market.lltv);

  let liquidatableCount = 0;
  let liquidatableDebtUsd = 0;
  let nearCount = 0;
  let nearDebtUsd = 0;
  let watchCount = 0;
  let watchDebtUsd = 0;

  for (const position of positions) {
    if (!Number.isFinite(position.healthFactor) || position.borrowUsd <= 0) continue;

    if (position.healthFactor < 1) {
      liquidatableCount++;
      liquidatableDebtUsd += position.borrowUsd;
    }
    if (position.healthFactor <= options.nearHealthFactor) {
      nearCount++;
      nearDebtUsd += position.borrowUsd;
    }
    if (position.healthFactor <= options.watchHealthFactor) {
      watchCount++;
      watchDebtUsd += position.borrowUsd;
    }
  }

  return {
    ...market,
    bonusPct: bonus * 100,
    liquidatableCount,
    liquidatableDebtUsd,
    nearCount,
    nearDebtUsd,
    watchCount,
    watchDebtUsd,
    potentialBonusUsd: nearDebtUsd * bonus,
  };
}

/**
 * Sort markets: biggest potential bonus first, then bigger watch-bucket debt,
 * then bigger market. Markets with nothing near liquidation sink to the bottom
 * but stay in the list so they can still be used for monitoring.
 */
export function sortRankedMarkets(markets: RankedMarket[]): RankedMarket[] {
  return [...markets].sort(
    (a, b) =>
      b.potentialBonusUsd - a.potentialBonusUsd ||
      b.watchDebtUsd - a.watchDebtUsd ||
      b.borrowUsd - a.borrowUsd,
  );
}

/** Quick qualitative note for a market, shown next to the numbers. */
export function marketNotes(market: RankedMarket): string[] {
  const notes: string[] = [];

  if (market.liquidatableCount > 0) notes.push("liquidatable now");
  if (market.bonusPct < 3) notes.push("low bonus (high LLTV)");
  if (market.liquidityUsd < 1_000) notes.push("almost no liquidity");
  if (market.nearDebtUsd > 0 && market.nearDebtUsd < 500)
    notes.push("tiny debt, may not cover gas");
  for (const warning of market.warnings) notes.push(`warning: ${warning}`);

  return notes;
}

export function formatUsd(value: number): string {
  if (!Number.isFinite(value)) return "-";
  if (Math.abs(value) >= 1_000_000) return `$${(value / 1_000_000).toFixed(2)}M`;
  if (Math.abs(value) >= 1_000) return `$${(value / 1_000).toFixed(1)}k`;
  return `$${value.toFixed(0)}`;
}

export function toCsv(markets: RankedMarket[], routeHints: Record<string, string> = {}): string {
  const header = [
    "marketId",
    "loan",
    "collateral",
    "lltvPct",
    "bonusPct",
    "borrowUsd",
    "liquidityUsd",
    "borrowApyPct",
    "liquidatableCount",
    "nearCount",
    "nearDebtUsd",
    "watchCount",
    "watchDebtUsd",
    "potentialBonusUsd",
    "routeHint",
    "notes",
  ];

  const escape = (value: string | number): string => {
    const text = String(value);
    return /[",\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
  };

  const rows = markets.map((market) =>
    [
      market.marketId,
      market.loanSymbol,
      market.collateralSymbol,
      (Number((market.lltv * 10_000n) / WAD) / 100).toFixed(2),
      market.bonusPct.toFixed(2),
      market.borrowUsd.toFixed(0),
      market.liquidityUsd.toFixed(0),
      (market.borrowApy * 100).toFixed(2),
      market.liquidatableCount,
      market.nearCount,
      market.nearDebtUsd.toFixed(0),
      market.watchCount,
      market.watchDebtUsd.toFixed(0),
      market.potentialBonusUsd.toFixed(0),
      routeHints[market.marketId] ?? "",
      marketNotes(market).join("; "),
    ]
      .map(escape)
      .join(","),
  );

  return [header.join(","), ...rows].join("\n");
}
