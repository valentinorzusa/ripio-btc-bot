import {
  cmdBacktest,
  cmdCancelBotOrders,
  cmdDoctor,
  cmdRun,
  cmdStatus,
} from "./cli/commands.js";

async function main(): Promise<void> {
  const cmd = (process.argv[2] ?? "run").toLowerCase();

  switch (cmd) {
    case "run":
      await cmdRun();
      break;
    case "doctor":
      await cmdDoctor();
      break;
    case "status":
      await cmdStatus();
      break;
    case "backtest":
      await cmdBacktest();
      break;
    case "cancel-bot-orders":
      await cmdCancelBotOrders();
      break;
    default:
      console.error(`Unknown command: ${cmd}. Use: run | doctor | status | backtest | cancel-bot-orders`);
      process.exit(1);
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
