import { progress } from "./runtime_progress.js";
import { GrammyError, type Bot } from "grammy";
import { setTimeout as sleep } from "node:timers/promises";
import { ExecutionBudget, milliseconds } from "./execution_budget.js";
import { trace, withCorrelation } from "./execution_trace.js";
import { availableCapacity, finishReply, finishUpdate, inUpdate, persistUpdates, queueTimeoutNotice, pruneInbox, recoverInbox, takeReply, takeUpdate } from "./telegram_inbox.js";
import { telegramSignal, deliveryMs, pollSeconds, responseTtl } from "./telegram_transport.js";
import { splitForTelegram } from "./telegram_io.js";
import { turnTimeoutMs } from "./turns.js";

// The only calls that acknowledge Telegram batches are made here. Never call
// Bot.stop(): its final offset is based on attempted middleware dispatch.
export class TelegramRuntime {
  private stopSignal = new AbortController();
  private worker?: Promise<void>;
  private sender?: Promise<void>;
  private read?: AbortController;
  private lastPrune = 0;
  constructor(private bot: Bot, private owner: number, private recycle: () => void) {}

  stop(): void { this.stopSignal.abort(); this.read?.abort(); }
  reconnect(): void {
    if (progress.poll === "polling") this.read?.abort();
  }
  work(): Promise<unknown>[] { return [this.worker, this.sender].filter((p): p is Promise<void> => Boolean(p)); }
  private wake(): void {
    if (!this.worker) this.worker = this.drain().finally(() => { this.worker = undefined; });
    if (!this.sender) this.sender = this.deliver().finally(() => { this.sender = undefined; });
  }
  private async drain(): Promise<void> {
    while (!this.stopSignal.signal.aborted) {
      const row = takeUpdate();
      if (!row) return;
      progress.activeSince = Date.now();
      progress.activePhase = "executing";
      const budget = new ExecutionBudget(turnTimeoutMs());
      // Non-cooperative middleware may still own mutable chat state. Never start
      // another turn over it. The existing drain protocol fences it before exit.
      const overdue = setTimeout(() => {
        progress.activePhase = "draining-expired";
        this.recycle();
      }, turnTimeoutMs() + deliveryMs);
      try {
        await inUpdate(row, () => budget.run(async () => {
          trace("update.start");
          await this.bot.handleUpdate(JSON.parse(row.payload));
          budget.check();
          trace("update.complete");
        }));
        finishUpdate(row.seq, "completed");
      } catch {
        finishUpdate(row.seq, budget.controller.signal.aborted ? "uncertain" : "failed");
        if (budget.controller.signal.aborted) queueTimeoutNotice(row, this.owner);
      } finally {
        clearTimeout(overdue);
        budget.close();
        progress.activeSince = 0;
        progress.activePhase = "idle";
      }
      if (!this.sender) this.sender = this.deliver().finally(() => { this.sender = undefined; });
    }
  }
  private async deliver(): Promise<void> {
    while (!this.stopSignal.signal.aborted) {
      const row = takeReply();
      if (!row) return;
      if (Date.now() - row.generated >= responseTtl) { finishReply(row, "expired"); continue; }
      const budget = new ExecutionBudget(deliveryMs);
      try {
        await withCorrelation(`telegram:${row.update_id}`, () => budget.run(async () => {
          for (const chunk of splitForTelegram(row.response)) {
            budget.check();
            await this.bot.api.raw.sendMessage({ chat_id: row.chat_id, text: chunk }, telegramSignal(budget.controller.signal));
          }
        }));
        finishReply(row, "delivered");
        progress.deliveredAt = Date.now();
      } catch (error) {
        finishReply(row, error instanceof GrammyError ? "failed" : "uncertain");
      } finally { budget.close(); }
    }
  }

  async start(ready: () => Promise<void>): Promise<void> {
    const signal = this.stopSignal.signal;
    recoverInbox();
    let initialized = false;
    let offset = 0;
    let advanced = 0;
    let failures = 0;
    while (!signal.aborted) {
      try {
        if (!initialized) {
          await this.bot.init(telegramSignal(signal));
          await this.bot.api.deleteWebhook({ drop_pending_updates: false }, telegramSignal(signal));
          await ready();
          initialized = true;
        }
        this.wake();
        if (Date.now() - this.lastPrune > 3600_000) { pruneInbox(); this.lastPrune = Date.now(); }
        const capacity = availableCapacity();
        if (!capacity) {
          progress.poll = "backpressure";
          await sleep(500, undefined, { signal });
          continue;
        }
        // After a week without updates Telegram may randomize the next id.
        if (Date.now() - advanced > 24*3600_000) offset = 0;
        this.read = new AbortController();
        progress.poll = "polling";
        progress.pollAt = Date.now();
        const updates = await this.bot.api.getUpdates({
          offset, limit: Math.min(100, capacity), timeout: pollSeconds,
          allowed_updates: ["message", "callback_query"],
        }, telegramSignal(this.read.signal));
        if (signal.aborted) break;
        if (updates.length) {
          persistUpdates.immediate(updates, this.owner);
          offset = updates[updates.length-1].update_id + 1;
          advanced = Date.now();
          trace("poll.committed_offset", offset);
        }
        failures = 0;
        this.wake();
      } catch (error) {
        if (signal.aborted) break;
        if (error instanceof GrammyError && [401,409].includes(error.error_code)) throw error;
        const delay = error instanceof GrammyError && error.parameters.retry_after
          ? error.parameters.retry_after * 1000 : Math.min(30_000, 1000 * 2 ** Math.min(5, failures++));
        progress.poll = "backoff";
        progress.retryAt = Date.now() + delay;
        trace("poll.failure");
        trace("poll.backoff", delay);
        await sleep(Math.min(delay, 2147483647), undefined, { signal }).catch(() => {});
      } finally { this.read = undefined; }
    }
    progress.poll = "stopped";
  }
}
