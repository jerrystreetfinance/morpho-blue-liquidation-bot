import { describe, expect, it } from "vitest";

import { PositionLiquidationCooldownMechanism } from "../../src/utils/cooldownMechanisms.js";

const MARKET = "0x1111111111111111111111111111111111111111111111111111111111111111";
const OTHER_MARKET = "0x2222222222222222222222222222222222222222222222222222222222222222";
const USER = "0x00000000000000000000000000000000000000a1";
const OTHER_USER = "0x00000000000000000000000000000000000000b2";

const COOLDOWN = 3600;
const RETRY = 30;

function setup({ withRetryPeriod = true }: { withRetryPeriod?: boolean } = {}) {
  let now = 1_000_000;
  const cooldown = new PositionLiquidationCooldownMechanism(
    COOLDOWN,
    withRetryPeriod ? RETRY : undefined,
    () => now,
  );
  return {
    cooldown,
    advance: (seconds: number) => {
      now += seconds;
    },
  };
}

describe("PositionLiquidationCooldownMechanism", () => {
  it("lets a new position through once, then claims it (in-flight guard)", () => {
    const { cooldown } = setup();

    expect(cooldown.isPositionReady(MARKET, USER)).toBe(true);
    expect(cooldown.isPositionReady(MARKET, USER)).toBe(false);
  });

  it("retries a skipped position after the short retry period, not the full cooldown", () => {
    const { cooldown, advance } = setup();

    expect(cooldown.isPositionReady(MARKET, USER)).toBe(true);

    advance(RETRY - 1);
    expect(cooldown.isPositionReady(MARKET, USER)).toBe(false);

    advance(1);
    expect(cooldown.isPositionReady(MARKET, USER)).toBe(true);
  });

  it("applies the full cooldown after a transaction was submitted", () => {
    const { cooldown, advance } = setup();

    expect(cooldown.isPositionReady(MARKET, USER)).toBe(true);
    cooldown.markSubmitted(MARKET, USER);

    advance(RETRY + 1);
    expect(cooldown.isPositionReady(MARKET, USER)).toBe(false);

    advance(COOLDOWN - RETRY - 1);
    expect(cooldown.isPositionReady(MARKET, USER)).toBe(true);
  });

  it("tracks positions independently per market and per user", () => {
    const { cooldown } = setup();

    expect(cooldown.isPositionReady(MARKET, USER)).toBe(true);
    expect(cooldown.isPositionReady(OTHER_MARKET, USER)).toBe(true);
    expect(cooldown.isPositionReady(MARKET, OTHER_USER)).toBe(true);
    expect(cooldown.isPositionReady(MARKET, USER)).toBe(false);
  });

  it("defaults the retry period to the full cooldown (original behavior)", () => {
    const { cooldown, advance } = setup({ withRetryPeriod: false });

    expect(cooldown.isPositionReady(MARKET, USER)).toBe(true);

    advance(COOLDOWN - 1);
    expect(cooldown.isPositionReady(MARKET, USER)).toBe(false);

    advance(1);
    expect(cooldown.isPositionReady(MARKET, USER)).toBe(true);
  });

  it("markSubmitted works on a position that was never claimed", () => {
    const { cooldown, advance } = setup();

    cooldown.markSubmitted(MARKET, USER);
    expect(cooldown.isPositionReady(MARKET, USER)).toBe(false);

    advance(COOLDOWN);
    expect(cooldown.isPositionReady(MARKET, USER)).toBe(true);
  });
});
