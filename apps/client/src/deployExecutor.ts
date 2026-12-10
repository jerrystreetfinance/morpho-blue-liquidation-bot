import { chainConfigs } from "@morpho-blue-liquidation-bot/config";
import dotenv from "dotenv";
import { createWalletClient, type Hex, http } from "viem";
import { privateKeyToAccount } from "viem/accounts";

import { deploy } from "./utils/deploy-executor.js";

async function run() {
  dotenv.config();

  const configs = Object.values(chainConfigs);
  let deployed = 0;

  for (const config of configs) {
    const chain = config.chain;
    const id = chain.id;

    const privateKey = process.env[`LIQUIDATION_PRIVATE_KEY_${id}`];

    // Only deploy on chains the operator configured, so running the bot on a single chain
    // (e.g. only Base) does not require secrets for every other chain.
    if (!privateKey) {
      console.log(`Skipping ${chain.name} (${id}): LIQUIDATION_PRIVATE_KEY_${id} is not set`);
      continue;
    }

    const rpcUrl = process.env[`RPC_URL_${id}`] ?? chain.rpcUrls.default.http[0];

    if (!rpcUrl) {
      throw new Error(`RPC_URL_${id} is not set`);
    }

    const client = createWalletClient({
      chain,
      transport: http(rpcUrl),
      account: privateKeyToAccount(privateKey as Hex),
    });

    await deploy(client, privateKeyToAccount(privateKey as Hex).address);
    deployed++;
  }

  if (deployed === 0) {
    throw new Error(
      "No executor deployed: set LIQUIDATION_PRIVATE_KEY_<chainId> for at least one chain",
    );
  }
}

void run();
