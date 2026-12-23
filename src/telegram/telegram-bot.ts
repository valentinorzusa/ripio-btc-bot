import type { Logger } from "../logger.js";

export interface TelegramHandlers {
  onStatus: () => Promise<string>;
  onBalance: () => Promise<string>;
  onOrders: () => Promise<string>;
  onPause: () => Promise<string>;
  onResume: () => Promise<string>;
  onCancelBotOrders: () => Promise<string>;
  onRequestLive: () => Promise<string>;
  onConfirmLive: (code: string) => Promise<string>;
  onSwitchPaper: () => Promise<string>;
  onSetTp: (priceArg: string) => Promise<string>;
  onSetConservative: () => Promise<string>;
  onSetAggressive: () => Promise<string>;
}

export class TelegramBot {
  private readonly token: string;
  private readonly chatId: string;
  private readonly logger: Logger;
  private readonly handlers: TelegramHandlers;
  private offset = 0;
  private running = false;
  private pollTimer: NodeJS.Timeout | null = null;

  constructor(params: {
    token: string;
    chatId: string;
    logger: Logger;
    handlers: TelegramHandlers;
  }) {
    this.token = params.token;
    this.chatId = params.chatId;
    this.logger = params.logger;
    this.handlers = params.handlers;
  }

  start(): void {
    this.running = true;
    void this.registerCommands();
    this.scheduleNextPoll(100);
    this.logger.info("Telegram bot controller started");
  }

  private async registerCommands(): Promise<void> {
    try {
      await fetch(`https://api.telegram.org/bot${this.token}/setMyCommands`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          commands: [
            { command: "status", description: "Estado actual del bot y regimen macro" },
            { command: "balance", description: "Saldos disponibles y bloqueados" },
            { command: "orders", description: "Ordenes abiertas del bot" },
            { command: "pause", description: "Pausar compras nuevas (mantiene TPs)" },
            { command: "resume", description: "Reanudar estrategia" },
            { command: "cancel_bot_orders", description: "Cancelar ordenes abiertas del bot" },
            { command: "live", description: "Solicitar cambio a modo LIVE (con confirmacion)" },
            { command: "paper", description: "Volver a modo PAPER (simulacion)" },
            { command: "set_tp", description: "Cambiar precio Take-Profit de tu BTC (ej: /set_tp 50000)" },
            { command: "conservador", description: "Perfil conservador (en BEAR solo -10% y -15%)" },
            { command: "agresivo", description: "Perfil agresivo (habilita -3% y -6% tambien en BEAR)" },
            { command: "help", description: "Mostrar comandos disponibles" },
          ],
        }),
        signal: AbortSignal.timeout(8000),
      });
    } catch (err) {
      this.logger.warn({ err }, "Failed to register Telegram command menu");
    }
  }

  stop(): void {
    this.running = false;
    if (this.pollTimer) {
      clearTimeout(this.pollTimer);
      this.pollTimer = null;
    }
  }

  async sendMessage(text: string): Promise<void> {
    try {
      await fetch(`https://api.telegram.org/bot${this.token}/sendMessage`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          chat_id: this.chatId,
          text,
        }),
        signal: AbortSignal.timeout(8000),
      });
    } catch (err) {
      this.logger.warn({ err }, "Failed to send Telegram message");
    }
  }

  private scheduleNextPoll(delayMs: number): void {
    if (!this.running) return;
    this.pollTimer = setTimeout(() => {
      void this.poll();
    }, delayMs);
  }

  private async poll(): Promise<void> {
    if (!this.running) return;
    try {
      const res = await fetch(
        `https://api.telegram.org/bot${this.token}/getUpdates?offset=${this.offset}&timeout=20`,
        { signal: AbortSignal.timeout(25_000) },
      );
      if (!res.ok) {
        this.scheduleNextPoll(5000);
        return;
      }
      const data = (await res.json()) as {
        ok: boolean;
        result?: Array<{
          update_id: number;
          message?: { chat?: { id?: number | string }; text?: string };
        }>;
      };
      if (data.ok && Array.isArray(data.result)) {
        for (const upd of data.result) {
          this.offset = upd.update_id + 1;
          const msgChatId = upd.message?.chat?.id;
          const text = upd.message?.text?.trim();
          if (msgChatId === undefined || !text) continue;
          if (String(msgChatId) !== this.chatId) {
            this.logger.warn({ unauthorizedChatId: String(msgChatId) }, "Ignored message from unauthorized Telegram chat");
            continue;
          }
          await this.handleCommand(text);
        }
      }
      this.scheduleNextPoll(200);
    } catch {
      this.scheduleNextPoll(5000);
    }
  }

  private async handleCommand(text: string): Promise<void> {
    const parts = text.trim().split(/\s+/);
    const cmd = parts[0]?.toLowerCase();
    const arg = parts[1] ?? "";
    try {
      switch (cmd) {
        case "/status":
          await this.sendMessage(await this.handlers.onStatus());
          break;
        case "/balance":
          await this.sendMessage(await this.handlers.onBalance());
          break;
        case "/orders":
          await this.sendMessage(await this.handlers.onOrders());
          break;
        case "/pause":
          await this.sendMessage(await this.handlers.onPause());
          break;
        case "/resume":
          await this.sendMessage(await this.handlers.onResume());
          break;
        case "/cancel_bot_orders":
          await this.sendMessage(await this.handlers.onCancelBotOrders());
          break;
        case "/live":
          await this.sendMessage(await this.handlers.onRequestLive());
          break;
        case "/confirm_live":
          await this.sendMessage(await this.handlers.onConfirmLive(arg));
          break;
        case "/paper":
          await this.sendMessage(await this.handlers.onSwitchPaper());
          break;
        case "/set_tp":
          await this.sendMessage(await this.handlers.onSetTp(arg));
          break;
        case "/conservador":
          await this.sendMessage(await this.handlers.onSetConservative());
          break;
        case "/agresivo":
          await this.sendMessage(await this.handlers.onSetAggressive());
          break;
        case "/help":
          await this.sendMessage(
            "Comandos disponibles:\n/status - Estado del bot\n/balance - Saldos\n/orders - Ordenes abiertas del bot\n/pause - Pausar compras nuevas\n/resume - Reanudar bot\n/cancel_bot_orders - Cancelar ordenes del bot\n/set_tp <PRECIO> - Ajustar Take-Profit de tu BTC\n/conservador - Perfil conservador (en BEAR solo -10% y -15%)\n/agresivo - Perfil agresivo (habilita -3% y -6% en BEAR)\n/live - Solicitar paso a modo LIVE (dinero real)\n/paper - Volver a modo PAPER (simulacion)",
          );
          break;
        default:
          break;
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      await this.sendMessage(`Error ejecutando ${cmd}: ${msg}`);
    }
  }
}
