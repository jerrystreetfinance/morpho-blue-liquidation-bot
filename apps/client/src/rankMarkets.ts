/**
 * Ranks Morpho markets on one chain as liquidation targets.
 *
 * Usage:
 *   pnpm rank:markets                       # Base (8453), listed markets only
 *   pnpm rank:markets --chain 8453 --top 25 --min-borrow-usd 20000
 *   pnpm rank:markets --include-unlisted    # also markets not listed in the Morpho app
 *   pnpm rank:markets --check-routes        # also look for a direct Uniswap V3 pool (needs RPC_URL_<chain>)
 *
 * Read-only: it only calls the public Morpho API (and, with --check-routes, your RPC).
 * It never uses your private key and never sends a transaction.
 */
import { writeFileSync } from "node:fs";

import {
  chainConfig,
  DEFAULT_FACTORY_ADDRESS,
  FEE_TIERS,
  specificFactoryAddresses,
} from "@morpho-blue-liquidation-bot/config";
import dotenv from "dotenv";
import { type Address, createPublicClient, http, parseAbi, zeroAddress } from "viem";

import {
  DEFAULT_RANK_OPTIONS,
  formatUsd,
  type MarketInput,
  marketNotes,
  type PositionRisk,
  rankMarket,
  type RankedMarket,
  sortRankedMarkets,
  toCsv,
} from "./utils/marketRanking.js";

// Override with MORPHO_API_URL only for testing against a local fake API.
const API_URL = process.env.MORPHO_API_URL ?? "https://api.morpho.org/graphql";
const PAGE_SIZE = 100;
const MARKET_BATCH_SIZE = 50;
const MAX_POSITION_PAGES_PER_BATCH = 20;

interface Args {
  chainId: number;
  minBorrowUsd: number;
  nearHealthFactor: number;
  watchHealthFactor: number;
  top: number;
  includeUnlisted: boolean;
  checkRoutes: boolean;
  out: string;
}

function parseArgs(argv: string[]): Args {
  const args: Args = {
    chainId: 8453,
    minBorrowUsd: 10_000,
    nearHealthFactor: DEFAULT_RANK_OPTIONS.nearHealthFactor,
    watchHealthFactor: DEFAULT_RANK_OPTIONS.watchHealthFactor,
    top: 20,
    includeUnlisted: false,
    checkRoutes: false,
    out: "market-ranking",
  };

  const numberFlag = (name: string, value: string | undefined): number => {
    const parsed = Number(value);
    if (value === undefined || !Number.isFinite(parsed)) {
      throw new Error(`Flag ${name} needs a numeric value`);
    }
    return parsed;
  };

  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    switch (flag) {
      case "--chain":
        args.chainId = numberFlag(flag, argv[++i]);
        break;
      case "--min-borrow-usd":
        args.minBorrowUsd = numberFlag(flag, argv[++i]);
        break;
      case "--near-hf":
        args.nearHealthFactor = numberFlag(flag, argv[++i]);
        break;
      case "--watch-hf":
        args.watchHealthFactor = numberFlag(flag, argv[++i]);
        break;
      case "--top":
        args.top = numberFlag(flag, argv[++i]);
        break;
      case "--out": {
        const value = argv[++i];
        if (!value) throw new Error("Flag --out needs a file name prefix");
        args.out = value;
        break;
      }
      case "--include-unlisted":
        args.includeUnlisted = true;
        break;
      case "--check-routes":
        args.checkRoutes = true;
        break;
      default:
        throw new Error(`Unknown flag: ${flag}`);
    }
  }

  if (args.nearHealthFactor > args.watchHealthFactor) {
    throw new Error("--near-hf must not be larger than --watch-hf");
  }

  return args;
}

async function graphql<T>(query: string, variables: Record<string, unknown>): Promise<T> {
  const response = await fetch(API_URL, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ query, variables }),
  });

  if (!response.ok) {
    const detail = (await response.text().catch(() => "")).slice(0, 800);
    throw new Error(`Morpho API returned HTTP ${response.status}: ${detail}`);
  }

  const body = (await response.json()) as { data?: T; errors?: { message: string }[] };
  if (body.errors?.length) {
    throw new Error(`Morpho API error: ${body.errors.map((e) => e.message).join("; ")}`);
  }
  if (!body.data) throw new Error("Morpho API returned no data");

  return body.data;
}

/**
 * Renders a JS value as a GraphQL input literal, e.g. { chainId_in: [8453] }.
 * Filters are inlined in the query (like the bot's own Morpho API queries) instead of being
 * passed as typed variables, so the script does not depend on the API's filter type names.
 */
function gqlLiteral(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(gqlLiteral).join(", ")}]`;
  if (value !== null && typeof value === "object") {
    const fields = Object.entries(value).map(([key, field]) => `${key}: ${gqlLiteral(field)}`);
    return `{ ${fields.join(", ")} }`;
  }
  return JSON.stringify(value);
}

// The API renamed Market.uniqueKey to Market.marketId, and the MarketFilters flag for
// app-listed markets is `listed`, not `whitelisted`. The marketId field is aliased back to
// uniqueKey here, the same way apps/data-providers/src/morphoApi/api/sdk.ts does it.
const marketsQuery = (where: Record<string, unknown>) => `
  query RankMarkets($first: Int!, $skip: Int!) {
    markets(first: $first, skip: $skip, orderBy: BorrowAssetsUsd, orderDirection: Desc, where: ${gqlLiteral(where)}) {
      pageInfo { count countTotal limit skip }
      items {
        uniqueKey: marketId
        lltv
        loanAsset { symbol address }
        collateralAsset { symbol address }
        warnings { type level }
        state { borrowAssetsUsd supplyAssetsUsd liquidityAssetsUsd borrowApy }
      }
    }
  }
`;

const positionsQuery = (where: Record<string, unknown>) => `
  query RankPositions($first: Int!, $skip: Int!) {
    marketPositions(first: $first, skip: $skip, orderBy: HealthFactor, orderDirection: Asc, where: ${gqlLiteral(where)}) {
      pageInfo { count countTotal limit skip }
      items {
        healthFactor
        market { uniqueKey: marketId }
        state { borrowAssetsUsd }
      }
    }
  }
`;

interface MarketsResponse {
  markets: {
    items:
      | {
          uniqueKey: string;
          lltv: string;
          loanAsset: { symbol: string; address: string };
          collateralAsset: { symbol: string; address: string } | null;
          warnings: { type: string; level: string }[];
          state: {
            borrowAssetsUsd: number | null;
            supplyAssetsUsd: number | null;
            liquidityAssetsUsd: number | null;
            borrowApy: number;
          } | null;
        }[]
      | null;
  };
}

interface PositionsResponse {
  marketPositions: {
    items:
      | {
          healthFactor: number | null;
          market: { uniqueKey: string };
          state: { borrowAssetsUsd: number | null } | null;
        }[]
      | null;
  };
}

async function fetchMarkets(args: Args): Promise<MarketInput[]> {
  const markets: MarketInput[] = [];
  const where: Record<string, unknown> = {
    chainId_in: [args.chainId],
    borrowAssetsUsd_gte: args.minBorrowUsd,
  };
  if (!args.includeUnlisted) where.listed = true;

  for (let skip = 0; ; skip += PAGE_SIZE) {
    const data = await graphql<MarketsResponse>(marketsQuery(where), { first: PAGE_SIZE, skip });
    const items = data.markets.items ?? [];

    for (const item of items) {
      // Markets without collateral (idle markets) cannot be liquidated.
      if (!item.collateralAsset || !item.state) continue;

      markets.push({
        marketId: item.uniqueKey,
        lltv: BigInt(item.lltv),
        loanSymbol: item.loanAsset.symbol,
        loanAddress: item.loanAsset.address,
        collateralSymbol: item.collateralAsset.symbol,
        collateralAddress: item.collateralAsset.address,
        borrowUsd: item.state.borrowAssetsUsd ?? 0,
        supplyUsd: item.state.supplyAssetsUsd ?? 0,
        liquidityUsd: item.state.liquidityAssetsUsd ?? 0,
        borrowApy: item.state.borrowApy,
        warnings: item.warnings.map((warning) => `${warning.type}(${warning.level})`),
      });
    }

    if (items.length < PAGE_SIZE) break;
  }

  return markets;
}

async function fetchRiskyPositions(
  args: Args,
  marketIds: string[],
): Promise<Map<string, PositionRisk[]>> {
  const byMarket = new Map<string, PositionRisk[]>();

  for (let i = 0; i < marketIds.length; i += MARKET_BATCH_SIZE) {
    const batch = marketIds.slice(i, i + MARKET_BATCH_SIZE);
    const where = {
      chainId_in: [args.chainId],
      marketUniqueKey_in: batch,
      healthFactor_lte: args.watchHealthFactor,
    };

    for (let page = 0; page < MAX_POSITION_PAGES_PER_BATCH; page++) {
      const data = await graphql<PositionsResponse>(positionsQuery(where), {
        first: PAGE_SIZE,
        skip: page * PAGE_SIZE,
      });
      const items = data.marketPositions.items ?? [];

      for (const item of items) {
        if (item.healthFactor === null || item.state?.borrowAssetsUsd == null) continue;

        const list = byMarket.get(item.market.uniqueKey) ?? [];
        list.push({ healthFactor: item.healthFactor, borrowUsd: item.state.borrowAssetsUsd });
        byMarket.set(item.market.uniqueKey, list);
      }

      if (items.length < PAGE_SIZE) break;
    }
  }

  return byMarket;
}

const uniswapV3Abi = parseAbi([
  "function getPool(address tokenA, address tokenB, uint24 fee) view returns (address)",
  "function liquidity() view returns (uint128)",
]);

/**
 * Looks for a direct Uniswap V3 pool between collateral and loan token.
 * This is only a hint: the bot also routes through other venues (ERC4626, Pendle, aggregators...),
 * and a collateral without a direct pool may still be sellable through a multi-hop route.
 */
async function checkDirectV3Routes(
  chainId: number,
  markets: RankedMarket[],
): Promise<Record<string, string>> {
  const { chain } = chainConfig(chainId);
  const rpcUrl = process.env[`RPC_URL_${chainId}`] ?? chain.rpcUrls.default.http[0];
  if (!rpcUrl) throw new Error(`RPC_URL_${chainId} is not set`);

  const client = createPublicClient({ chain, transport: http(rpcUrl) });
  const factory = specificFactoryAddresses[chainId] ?? DEFAULT_FACTORY_ADDRESS;
  const hints: Record<string, string> = {};

  for (const market of markets) {
    try {
      const pools = await Promise.all(
        FEE_TIERS.map(async (fee) => {
          const pool = await client.readContract({
            address: factory,
            abi: uniswapV3Abi,
            functionName: "getPool",
            args: [market.collateralAddress as Address, market.loanAddress as Address, fee],
          });
          if (pool === zeroAddress) return undefined;

          const liquidity = await client.readContract({
            address: pool,
            abi: uniswapV3Abi,
            functionName: "liquidity",
          });
          return { fee, liquidity };
        }),
      );

      const live = pools.flatMap((pool) => (pool && pool.liquidity > 0n ? [pool] : []));
      hints[market.marketId] =
        live.length > 0
          ? `V3 direct pool (fee ${live.map((pool) => pool.fee).join("/")})`
          : "no direct V3 pool - check other routes";
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      hints[market.marketId] = `route check failed: ${message.slice(0, 60)}`;
    }
  }

  return hints;
}

function printTable(markets: RankedMarket[], routeHints: Record<string, string>) {
  console.table(
    markets.map((market, index) => ({
      "#": index + 1,
      pair: `${market.collateralSymbol}/${market.loanSymbol}`,
      "bonus %": market.bonusPct.toFixed(1),
      borrowed: formatUsd(market.borrowUsd),
      liquidity: formatUsd(market.liquidityUsd),
      "liq now": market.liquidatableCount,
      "near (HF<=)": market.nearCount,
      "near debt": formatUsd(market.nearDebtUsd),
      "watch debt": formatUsd(market.watchDebtUsd),
      "bonus $": formatUsd(market.potentialBonusUsd),
      route: routeHints[market.marketId] ?? "-",
      notes: marketNotes(market).join("; "),
    })),
  );
}

async function run() {
  dotenv.config();
  const args = parseArgs(process.argv.slice(2));

  console.log(
    `Chain ${args.chainId}: fetching ${args.includeUnlisted ? "all" : "listed"} markets with at least ${formatUsd(args.minBorrowUsd)} borrowed...`,
  );
  const markets = await fetchMarkets(args);
  console.log(
    `Found ${markets.length} markets. Fetching positions at or below HF ${args.watchHealthFactor}...`,
  );

  const positions = await fetchRiskyPositions(
    args,
    markets.map((market) => market.marketId),
  );

  const ranked = sortRankedMarkets(
    markets.map((market) =>
      rankMarket(market, positions.get(market.marketId) ?? [], {
        nearHealthFactor: args.nearHealthFactor,
        watchHealthFactor: args.watchHealthFactor,
      }),
    ),
  );
  const top = ranked.slice(0, args.top);

  const routeHints = args.checkRoutes ? await checkDirectV3Routes(args.chainId, top) : {};

  printTable(top, routeHints);

  const csvPath = `${args.out}.csv`;
  const jsonPath = `${args.out}.json`;
  writeFileSync(csvPath, toCsv(ranked, routeHints));
  writeFileSync(
    jsonPath,
    JSON.stringify(
      ranked.map((market) => ({
        ...market,
        lltv: market.lltv.toString(),
        routeHint: routeHints[market.marketId] ?? null,
      })),
      null,
      2,
    ),
  );
  console.log(`\nWrote ${ranked.length} markets to ${csvPath} and ${jsonPath}.`);

  const withActivity = top.filter((market) => market.watchCount > 0).map((m) => m.marketId);
  if (withActivity.length > 0) {
    console.log(
      `\nMarkets with positions near liquidation. To watch them, paste into the chain's options in apps/config/src/config.ts:`,
    );
    console.log(
      `additionalMarketsWhitelist: [\n${withActivity.map((id) => `  "${id}",`).join("\n")}\n],`,
    );
  } else {
    console.log("\nNo market in the top list has positions near liquidation right now.");
  }

  console.log(
    "\nReminder: 'bonus $' is gross and assumes every near-liquidation position is liquidated in full." +
      " It ignores gas, slippage and competition. Check that the collateral can be sold before adding a market.",
  );
}

run().catch((error: unknown) => {
  console.error(error);
  process.exit(1);
});
