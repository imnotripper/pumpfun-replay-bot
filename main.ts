// pumpfun-replay-bot: a hot-launch sniper for the pump.fun replay sprint.
// The grader runs `node /bot/main.ts`; the strategy lives in strategy.ts and the SDK shim is
// the kit's sdk/ts/makefun-bot.ts, vendored byte for byte.
//
// The entrypoint writes nothing itself: runBot owns stdout (replies only) and the strategy
// never logs, so the two graded executions stay byte-identical.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy, DEFAULT_PARAMS } from './strategy.ts';

await runBot(createStrategy(DEFAULT_PARAMS));
