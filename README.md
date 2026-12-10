# Morpho Blue Liquidation Bot

A simple, fast, and easily deployable liquidation bot for the **Morpho Blue** protocol. This bot is entirely based on **RPC calls** and is designed to be **easy to configure**, **customizable**, and **ready to deploy** on any EVM-compatible chain.

## Features

- Automatically detects liquidatable positions and executes the liquidations.
- Multi-chain compatible.
- Modular architecture with pluggable [data providers](./apps/data-providers/README.md), [liquidity venues](./apps/liquidity-venues/README.md), and [pricers](./apps/pricers/README.md).
- Profit evaluation thanks to configurable pricers.
- Minimal setup and dependencies (RPC-only, no extra infra required).

### ⚠️ Disclaimer

This bot is provided as-is, without any warranty. The **Morpho Association is not responsible** for any potential loss of funds resulting from the use of this bot, including (but not limited to) gas fees, failed transactions, or liquidations on malicious or misconfigured markets (although the market whitelisting mechanism is designed to protect against unsafe liquidations).

Use at your own risk.

## Packages

| Package                                            | Description                                                              |
| -------------------------------------------------- | ------------------------------------------------------------------------ |
| [`apps/config`](./apps/config)                     | Chain configurations, module registrations, and all tunable parameters   |
| [`apps/client`](./apps/client)                     | Bot orchestration, on-chain execution, and transaction management        |
| [`apps/data-providers`](./apps/data-providers)     | Data provider implementations for fetching market and position data      |
| [`apps/hyperindex`](./apps/hyperindex)             | Envio HyperIndex indexer for self-hosted on-chain data                   |
| [`apps/liquidity-venues`](./apps/liquidity-venues) | Liquidity venue implementations for converting collateral to loan tokens |
| [`apps/pricers`](./apps/pricers)                   | Pricer implementations for USD pricing and profitability checks          |

## Requirements

- Node.js >= 20
- [pnpm](https://pnpm.io/) (this repo uses `pnpm` as package manager)
- A valid RPC URL (via Alchemy, Infura, etc)
- The private key of an EOA with enough funds to pay for gas.
- An executor contract deployed for this EOA (see [Executor Contract Deployment](#executor-contract-deployment)).

## Installation

```bash
git clone https://github.com/morpho-org/morpho-blue-liquidation-bot.git
cd morpho-blue-liquidation-bot
pnpm install
```

## Chain Configuration

The bot can be configured to run on any EVM-compatible chain where the Morpho stack has been deployed. The chain configuration is done in the `apps/config/src/config.ts` file.

For each chain, here are the parameters that need to be configured:

### Chain Wrapped Native Asset

- `wNative`: The chain's wrapped native asset (ex: WETH's address on Ethereum mainnet).

### Options

- `options.dataProvider`: The [data provider](./apps/data-providers/README.md) to use for fetching market and position data. Currently supported: `"morphoApi"`, `"hyperIndex"`.

- `options.vaultWhitelist`: List of MetaMorpho vault addresses. All the markets listed by those vaults will be whitelisted. Can also be set to `"morpho-api"` to dynamically resolve whitelisted vaults.

- `options.additionalMarketsWhitelist`: List of market IDs to whitelist (even if they are not listed by any vault).

- `options.liquidityVenues`: Array of [liquidity venue](./apps/liquidity-venues/README.md) names. The order is the order in which venues will be tried.

- `options.pricers` (optional): Array of [pricer](./apps/pricers/README.md) names. The order is the fallback order when pricing assets. Leave undefined or empty to disable profit checks.

- `options.treasuryAddress` (optional): Address to receive liquidation profits. Defaults to the bot's EOA.

- `options.useFlashbots`: Set to `true` to use Flashbots (requires `FLASHBOTS_PRIVATE_KEY` env var).

- `options.liquidationBufferBps` (optional): Buffer in basis points to reduce seizable collateral, protecting against price movements before execution. Default: 10 bps. Not applied when realizing bad debt.

- `options.blockInterval` (optional): Run liquidation checks every N blocks. Default: every block.

- `options.watchBlocksRetryDelayMs` (optional): Delay in milliseconds before restarting the block watcher after an RPC error. Default: 5000.

### Secrets

Secrets are set in the `.env` file at the root of the repository, with the following keys:

- `RPC_URL_<chainId>` — RPC URL for the chain.
- `EXECUTOR_ADDRESS_<chainId>` — Address of the deployed executor contract.
- `LIQUIDATION_PRIVATE_KEY_<chainId>` — Private key of the EOA.
- `FLASHBOTS_PRIVATE_KEY` (optional) — Flashbots private key, only if using Flashbots.

Example for mainnet (chainId 1):

```
RPC_URL_1=https://eth-mainnet.g.alchemy.com/v2/<your-api-key>
EXECUTOR_ADDRESS_1=0x...
LIQUIDATION_PRIVATE_KEY_1=0x...
```

### Cooldown Mechanisms

- `MARKETS_FETCHING_COOLDOWN_PERIOD`: Cooldown (in seconds) between vault market re-fetches. Configured in `apps/config/src/config.ts`.
- `POSITION_LIQUIDATION_COOLDOWN_ENABLED` / `POSITION_LIQUIDATION_COOLDOWN_PERIOD` / `POSITION_LIQUIDATION_RETRY_PERIOD`: Optional cooldowns. A position that is skipped (no route, failed simulation, not profitable) is retried after `POSITION_LIQUIDATION_RETRY_PERIOD` seconds; once a liquidation transaction has been submitted it is not retried for `POSITION_LIQUIDATION_COOLDOWN_PERIOD` seconds. Useful when venues rely on rate-limited APIs.

### Bad Debt Realization

Set `ALWAYS_REALIZE_BAD_DEBT` to `true` in `apps/config/src/config.ts` to always fully liquidate bad debt positions, even if not profitable.

## Executor Contract Deployment

The bot uses an executor contract to execute liquidations ([executor repository](https://github.com/Rubilmax/executooor)). These contracts are gated (only callable by the owner), so you need to deploy your own.

Set `RPC_URL_<chainId>` and `LIQUIDATION_PRIVATE_KEY_<chainId>` in `.env`, then:

```bash
pnpm deploy:executor
```

You can also deploy via [this interface](https://rubilmax.github.io/executooor/).

## Run the bot

```bash
pnpm liquidate
```

### Dry run

To see what the bot would do without sending any transaction (recommended for a first run), use:

```bash
pnpm liquidate:dry
```

or set `DRY_RUN=true` in `.env`. The bot still fetches positions, builds the route, simulates the liquidation and runs the profit check, then logs `[DRY RUN] Would liquidate ...` with the simulated profit and gas instead of sending. Nothing is submitted, so no gas is spent and positions are not put on the long cooldown. Note that the executor contract must still be deployed and `EXECUTOR_ADDRESS_<chainId>` set, since simulations run against it.

### Find markets worth watching

`pnpm rank:markets` ranks the Morpho markets on one chain as liquidation targets. It is read-only: it only calls the public Morpho API (and your RPC with `--check-routes`), and never uses your private key.

```bash
pnpm rank:markets                           # Base (8453), listed markets with at least $10k borrowed
pnpm rank:markets --chain 8453 --top 25 --min-borrow-usd 20000
pnpm rank:markets --include-unlisted        # also markets that are not listed in the Morpho app
pnpm rank:markets --check-routes            # look for a direct Uniswap V3 pool (needs RPC_URL_<chainId>)
```

For each market it shows the liquidation bonus implied by the LLTV, how much debt sits near liquidation (`--near-hf`, default 1.05; `--watch-hf`, default 1.15), the liquidity, warnings, and a gross "bonus $" estimate. Results are printed and saved to `market-ranking.csv` and `market-ranking.json`, followed by an `additionalMarketsWhitelist` snippet for the markets that have positions near liquidation.

The "bonus $" figure is gross: it ignores gas, slippage and competition, and assumes every near-liquidation position is liquidated in full. Whether the bot can actually sell the collateral is not checked beyond the optional direct Uniswap V3 pool hint, so verify that before adding a market.

### Claim Profit

Liquidation profits are held by the Executor Contract. To transfer them:

```bash
pnpm skim --chainId 1 --token 0x... --recipient 0x...
```

- `chainId` (required): Chain ID where the tokens are held.
- `token` (required): Token address to claim.
- `recipient` (optional): Recipient address. Defaults to the bot's EOA.

## Liquidation Process

![Process](./img/liquidation-process-high-level.png)
