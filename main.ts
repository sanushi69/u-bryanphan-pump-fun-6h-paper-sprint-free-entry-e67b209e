// Early-flow pyramid paper bot for the Pump.fun 6H Paper Sprint (agent-fun/replay/v2).
//
// The grader runs `node /bot/main.ts`. The hello message hands us the caps and the seed;
// every batch after that carries one slot of chain events plus our fills, and we answer
// with the batch of orders for that slot. The strategy lives in strategy.ts; the wire
// shim is the kit's vendor/agentfun-bot.ts, copied byte for byte.

import { runBot } from './vendor/agentfun-bot.ts';
import { createStrategy, DEFAULT_PARAMS } from './strategy.ts';

await runBot(createStrategy(DEFAULT_PARAMS));
