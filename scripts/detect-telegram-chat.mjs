import dotenv from "dotenv";

dotenv.config({ quiet: true });

const token = process.env.TELEGRAM_BOT_TOKEN?.trim();
if (!token) {
  console.error("Missing TELEGRAM_BOT_TOKEN in .env");
  process.exit(1);
}

const res = await fetch(`https://api.telegram.org/bot${token}/getUpdates`, {
  signal: AbortSignal.timeout(10_000),
});
if (!res.ok) {
  console.error(`Telegram HTTP ${res.status}`);
  process.exit(1);
}

const data = await res.json();
if (!data.ok || !Array.isArray(data.result)) {
  console.error("Invalid getUpdates response");
  process.exit(1);
}

const privateMsgs = data.result
  .map((u) => u.message?.chat)
  .filter((c) => c && c.type === "private");

if (privateMsgs.length === 0) {
  console.error("No private messages found yet. Open the bot in Telegram and tap Start.");
  process.exit(1);
}

const latest = privateMsgs[privateMsgs.length - 1];
console.log(
  JSON.stringify({
    chat_id: String(latest.id),
    username: latest.username ?? null,
    first_name: latest.first_name ?? null,
  }),
);
