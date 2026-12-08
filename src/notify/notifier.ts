export interface Notifier {
  send(text: string): Promise<void>;
}

export const consoleNotifier: Notifier = {
  async send(text) {
    console.log(`🔔 ${text}`);
  },
};

/**
 * Telegram alerts through a personal bot (create one with @BotFather).
 * Alerts must never crash the trader: failures are logged and swallowed.
 */
export class TelegramNotifier implements Notifier {
  constructor(private readonly token: string, private readonly chatId: string) {}

  async send(text: string): Promise<void> {
    try {
      const res = await fetch(`https://api.telegram.org/bot${this.token}/sendMessage`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ chat_id: this.chatId, text, disable_web_page_preview: true }),
        signal: AbortSignal.timeout(10_000),
      });
      if (!res.ok) console.error(`Telegram alert failed: HTTP ${res.status}`);
    } catch (err) {
      console.error(`Telegram alert failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}

/** Telegram if TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID are set, console otherwise. */
export function notifierFromEnv(env: NodeJS.ProcessEnv = process.env): Notifier {
  const token = env['TELEGRAM_BOT_TOKEN'];
  const chat = env['TELEGRAM_CHAT_ID'];
  return token && chat ? new TelegramNotifier(token, chat) : consoleNotifier;
}
