import { Address, Hex } from "viem";

type Clock = () => number; // seconds

const systemClock: Clock = () => Date.now() / 1000;

/**
 * Prevents the bot from hammering the same position every block.
 *
 * Two periods are used:
 * - `retryPeriod`: applied as soon as a position is picked up ("claimed"). It also acts as the
 *   in-flight guard, since `bot.run()` is called every few blocks and attempts are async. A
 *   position that is skipped (no route, failed simulation, not profitable) becomes eligible
 *   again after this short period, so it is retried once prices or liquidity move.
 * - `cooldownPeriod`: applied only once a liquidation transaction was actually submitted
 *   (see `markSubmitted`), to avoid sending the same liquidation repeatedly.
 *
 * If `retryPeriod` is omitted it defaults to `cooldownPeriod`, which keeps the original behavior
 * (every attempt blocks the position for the full cooldown).
 */
export class PositionLiquidationCooldownMechanism {
  private cooldownPeriod: number;
  private retryPeriod: number;
  private now: Clock;
  private positionReadyAt: Record<Hex, Record<Address, number>>;

  constructor(cooldownPeriod: number, retryPeriod?: number, now: Clock = systemClock) {
    this.cooldownPeriod = cooldownPeriod;
    this.retryPeriod = retryPeriod ?? cooldownPeriod;
    this.now = now;
    this.positionReadyAt = {};
  }

  /** Returns true and claims the position for `retryPeriod` if it is not on cooldown. */
  isPositionReady(marketId: Hex, account: Address) {
    if (this.positionReadyAt[marketId] === undefined) {
      this.positionReadyAt[marketId] = {};
    }

    if (this.positionReadyAt[marketId][account] === undefined) {
      this.positionReadyAt[marketId][account] = 0;
    }

    if (this.positionReadyAt[marketId][account] > this.now()) {
      return false;
    }

    this.positionReadyAt[marketId][account] = this.now() + this.retryPeriod;
    return true;
  }

  /** Extends the cooldown to the full `cooldownPeriod` once a transaction was submitted. */
  markSubmitted(marketId: Hex, account: Address) {
    if (this.positionReadyAt[marketId] === undefined) {
      this.positionReadyAt[marketId] = {};
    }

    this.positionReadyAt[marketId][account] = this.now() + this.cooldownPeriod;
  }
}

export class MarketsFetchingCooldownMechanism {
  private cooldownPeriod: number;
  private readyAt: number;

  constructor(cooldownPeriod: number) {
    this.cooldownPeriod = cooldownPeriod;
    this.readyAt = 0;
  }

  isFetchingReady() {
    if (this.readyAt > Date.now() / 1000) {
      return false;
    }
    this.readyAt = Date.now() / 1000 + this.cooldownPeriod;
    return true;
  }
}
