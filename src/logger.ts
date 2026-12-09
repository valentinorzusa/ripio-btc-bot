import pino from "pino";

export type Logger = pino.Logger;

export function createLogger(level = "info"): Logger {
  return pino({
    level,
    redact: {
      paths: [
        "RIPIO_API_KEY",
        "ripioApiKey",
        "*.apiKey",
        "RIPIO_API_SECRET",
        "ripioApiSecret",
        "secret",
        "*.secret",
        "*.Authorization",
        "*.authorization",
        "*.Signature",
        "*.signature",
        "*.ticket",
        "*.token",
        "TELEGRAM_BOT_TOKEN",
        "telegramBotToken",
        "TELEGRAM_CHAT_ID",
        "telegramChatId",
      ],
      censor: "[REDACTED]",
    },
    base: { service: "bot_btc" },
    timestamp: pino.stdTimeFunctions.isoTime,
  });
}
