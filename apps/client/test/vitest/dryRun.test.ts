// handleTx is private: bracket access is intentional to unit test it without an anvil fork.
/* eslint-disable @typescript-eslint/dot-notation */
import type { Address, Hex } from "viem";
import { getGasPrice, simulateCalls, writeContract } from "viem/actions";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { LiquidationBot, type LiquidationBotInputs } from "../../src/bot.js";
import { MarketsFetchingCooldownMechanism } from "../../src/utils/cooldownMechanisms.js";
import type { LiquidationEncoder } from "../../src/utils/LiquidationEncoder.js";

vi.mock("viem/actions", async (importOriginal) => ({
  ...(await importOriginal<typeof import("viem/actions")>()),
  simulateCalls: vi.fn(),
  getGasPrice: vi.fn(),
  writeContract: vi.fn(),
  getBlockNumber: vi.fn(),
}));

const BOT: Address = "0x00000000000000000000000000000000000000b0";
const EXECUTOR: Address = "0x00000000000000000000000000000000000000e0";
const LOAN_TOKEN: Address = "0x00000000000000000000000000000000000000a1";

const marketParams = {
  loanToken: LOAN_TOKEN,
  collateralToken: "0x00000000000000000000000000000000000000a2",
  oracle: "0x00000000000000000000000000000000000000a3",
  irm: "0x00000000000000000000000000000000000000a4",
  lltv: 860000000000000000n,
} as never;

function makeBot(dryRun: boolean) {
  const inputs = {
    logTag: "[test]: ",
    chainId: 8453,
    client: { account: { address: BOT } },
    wNative: "0x4200000000000000000000000000000000000006",
    vaultWhitelist: [],
    additionalMarketsWhitelist: [],
    executorAddress: EXECUTOR,
    treasuryAddress: BOT,
    dataProvider: {},
    liquidityVenues: [],
    alwaysRealizeBadDebt: false,
    marketsFetchingCooldownMechanism: new MarketsFetchingCooldownMechanism(60),
    dryRun,
  } as unknown as LiquidationBotInputs;

  return new LiquidationBot(inputs);
}

const encoder = { address: EXECUTOR } as unknown as LiquidationEncoder;
const calls: Hex[] = ["0x1234"];

/** Simulation returning a loan-token treasury balance of `before` then `after`. */
function mockSimulation(
  before: bigint,
  after: bigint,
  execStatus: "success" | "failure" = "success",
) {
  vi.mocked(simulateCalls).mockResolvedValue({
    results: [
      { status: "success", result: before },
      execStatus === "success"
        ? { status: "success", gasUsed: 500_000n }
        : { status: "failure", error: new Error("reverted") },
      { status: "success", result: after },
    ],
  } as never);
  vi.mocked(getGasPrice).mockResolvedValue(1_000_000n);
}

describe("dry run", () => {
  beforeEach(() => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.mocked(writeContract).mockReset();
    vi.mocked(simulateCalls).mockReset();
    vi.mocked(getGasPrice).mockReset();
  });

  it("does not send a transaction and reports dry-run when profitable", async () => {
    mockSimulation(1_000n, 51_000n);
    const bot = makeBot(true);

    const outcome = await bot["handleTx"](encoder, calls, marketParams, false, "0xabc on 0xdef");

    expect(outcome).toBe("dry-run");
    expect(writeContract).not.toHaveBeenCalled();
    expect(console.log).toHaveBeenCalledWith(
      expect.stringContaining("[DRY RUN] Would liquidate 0xabc on 0xdef"),
    );
    expect(console.log).toHaveBeenCalledWith(expect.stringContaining("simulated profit 50000"));
  });

  it("sends the transaction when dry run is off", async () => {
    mockSimulation(1_000n, 51_000n);
    const bot = makeBot(false);

    const outcome = await bot["handleTx"](encoder, calls, marketParams, false, "0xabc on 0xdef");

    expect(outcome).toBe("executed");
    expect(writeContract).toHaveBeenCalledTimes(1);
  });

  it("skips (and sends nothing) when there is no profit, in either mode", async () => {
    mockSimulation(1_000n, 1_000n);

    for (const dryRun of [true, false]) {
      const outcome = await makeBot(dryRun)["handleTx"](
        encoder,
        calls,
        marketParams,
        false,
        "0xabc on 0xdef",
      );
      expect(outcome).toBe("skipped");
    }

    expect(writeContract).not.toHaveBeenCalled();
  });

  it("skips when the simulation reverts, in either mode", async () => {
    mockSimulation(1_000n, 51_000n, "failure");

    for (const dryRun of [true, false]) {
      const outcome = await makeBot(dryRun)["handleTx"](
        encoder,
        calls,
        marketParams,
        false,
        "0xabc on 0xdef",
      );
      expect(outcome).toBe("skipped");
    }

    expect(writeContract).not.toHaveBeenCalled();
  });
});
