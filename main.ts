// Entrypoint for the Clean Pump.fun 6H Paper Trading Benchmark.
//
// The grader runs `node main.ts` (Node 22.18+, TypeScript stripped as-is).
// The vendored shim owns the wire protocol (agent-fun/replay/v2); all
// trading decisions live in strategy.ts. Paper money only: this bot reads
// replay batches on stdin and answers with orders, nothing else.

import { runBot } from './vendor/makefun-bot.ts';
import { CleanMomentumStrategy } from './strategy.ts';

const strategy = new CleanMomentumStrategy();

await runBot({
  onBatch(state, batch) {
    return strategy.onBatch(state, batch);
  },
});
