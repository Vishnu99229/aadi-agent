import { progress } from "./runtime_progress.js";
import { GrammyError, type Bot } from "grammy";
import { setTimeout as sleep } from "node:timers/promises";
import { ExecutionBudget, NO_DEADLINE } from "./execution_budget.js";
import { trace, withCorrelation } from "./execution_trace.js";
import { availableCapacity, finishReply, finishUpdate, inUpdate, isVoiceRow, persistUpdates, queuedFormat, pruneInbox, recoverInbox, rowCorrelation, takeReply, takeUpdate, type InboxRow } from "./telegram_inbox.js";
import { neverConnected, telegramSignal, deliveryMs, pollTransportMs, pollSeconds, responseTtl } from "./telegram_transport.js";
import { splitForTelegramSpans } from "./telegram_io.js";
import { entitiesInRange } from "./provenance.js";
import { recordReceiptPresentation } from "./db.js";
import { handleStopTap } from "./turn_progress.js";

// The only calls that acknowledge Telegram batches are made here. Never call
// Bot.stop(): its final offset is based on attempted middleware dispatch.
export class TelegramRuntime {
  private stopSignal = new AbortController();
  private worker?: Promise<void>;
  private sender?: Promise<void>;
  private read?: AbortController;
  private lastPrune = 0;
  private initialized = false;
  constructor(private bot: Bot, private owner: number, private recycle: () => void, private pollCommitted: () => void = () => {},
    /** Answers a request from one of his phone calls, which waits its turn in the same queue. */
    private voice?: (row: InboxRow) => Promise<void>) {}

  stop(): void { this.stopSignal.abort(); this.read?.abort(); }
  reconnect(): void {
    if (progress.poll === "polling") this.read?.abort();
  }
  work(): Promise<unknown>[] { return [this.worker, this.sender].filter((p): p is Promise<void> => Boolean(p)); }
  /** A phone call has queued a request (voice_webhook.ts). Before Telegram has started nothing is
   *  taken from the queue: a message of his in it could not be answered yet. start() wakes it then. */
  notify(): void {
    if (this.initialized) this.wake();
  }
  private wake(): void {
    this.launch("worker");
    this.launch("sender");
  }
  private launch(kind: "worker" | "sender"): void {
    if (this.stopSignal.signal.aborted) return;
    if (this[kind]) {
      this.pendingWake.add(kind);
      return;
    }
    const run = async () => {
      do {
        this.pendingWake.delete(kind);
        if (kind === "worker") await this.drain();
        else await this.deliver();
      } while (this.pendingWake.has(kind) && !this.stopSignal.signal.aborted);
    };
    this[kind] = run().catch(() => {
      // A claim or settlement could not be committed. Preserve it for recovery.
      trace("worker.storage_failure");
      this.stop();
      this.recycle();
    }).finally(() => {
      this[kind] = undefined;
      if (this.pendingWake.delete(kind)) this.launch(kind);
    });
  }
  private pendingWake = new Set<"worker" | "sender">();
  private async drain(): Promise<void> {
    while (!this.stopSignal.signal.aborted) {
      const row = takeUpdate();
      if (!row) return;
      progress.activeUpdate = row.update_id;
      progress.activeSince = Date.now();
      progress.activePhase = "executing";
      // No overall limit: every request in it has its own timeout, and his Stop button ends it.
      // Closed when it is over, so nothing it left behind can still act for it.
      const budget = new ExecutionBudget(NO_DEADLINE);
      try {
        await inUpdate(row, () => budget.run(async () => {
          trace("update.start");
          if (!isVoiceRow(row)) await this.bot.handleUpdate(JSON.parse(row.payload));
          else if (this.voice) await this.voice(row);
          else throw new Error("No handler for phone requests");
          trace("update.complete");
        }));
        finishUpdate(row.seq, "completed");
      } catch {
        inUpdate(row, () => trace("update.failed"));
        finishUpdate(row.seq, "failed");
      } finally {
        budget.close();
        progress.activeUpdate = 0;
        progress.activeSince = 0;
        progress.activePhase = "idle";
      }
      this.launch("sender");
    }
  }
  private async deliver(): Promise<void> {
    while (!this.stopSignal.signal.aborted) {
      const row = takeReply();
      if (!row) return;
      if (Date.now() - row.generated >= responseTtl) { finishReply(row, "expired"); continue; }
      const budget = new ExecutionBudget(deliveryMs);
      // Receipt formatting saved with this exact reply (queueReply). Anything that does not
      // fit the stored text is dropped, and the reply goes plain.
      const format = queuedFormat(row);
      const entities = format?.entities ?? [];
      try {
        await withCorrelation(rowCorrelation(row), () => budget.run(async () => {
          for (const { start, end } of splitForTelegramSpans(row.response)) {
            budget.check();
            const chunk = row.response.slice(start, end);
            const part = entitiesInRange(entities, start, end);
            const signal = telegramSignal(budget.controller.signal);
            if (!part.length) {
              await this.bot.api.raw.sendMessage({ chat_id: row.chat_id, text: chunk }, signal);
              continue;
            }
            // Only the executions whose receipts are in this part, recorded once it was sent.
            const receipts = format?.receiptsIn(start, end) ?? [];
            const presented = (formatting: "formatted" | "plain_fallback", id: number) => recordReceiptPresentation({
              surface: "queued", chatId: row.chat_id, telegramMessageId: id, messageRowId: row.message_id ?? null,
              originId: format?.origin ?? null, text: chunk, entities: formatting === "formatted" ? part : [],
              receipts, formatting,
            });
            try {
              const sent = await this.bot.api.raw.sendMessage({ chat_id: row.chat_id, text: chunk, entities: part }, signal);
              presented("formatted", sent.message_id);
            } catch (error) {
              // Telegram answered and refused it, so nothing was shown: once more, plain.
              if (!(error instanceof GrammyError) || error.error_code !== 400) throw error;
              console.error("Receipt formatting refused by Telegram; queued reply part sent as plain text.");
              const sent = await this.bot.api.raw.sendMessage({ chat_id: row.chat_id, text: chunk }, signal);
              presented("plain_fallback", sent.message_id);
            }
          }
        }));
        finishReply(row, "delivered");
        progress.deliveredAt = Date.now();
      } catch (error) {
        finishReply(row, error instanceof GrammyError || neverConnected(error) ? "failed" : "uncertain");
      } finally { budget.close(); }
    }
  }

  async start(ready: () => Promise<void>): Promise<void> {
    const signal = this.stopSignal.signal;
    recoverInbox();
    progress.pollTimeoutMs = pollTransportMs;
    let offset = 0;
    let advanced = 0;
    let failures = 0;
    while (!signal.aborted) {
      try {
        if (!this.initialized) {
          await this.bot.init(telegramSignal(signal));
          await this.bot.api.deleteWebhook({ drop_pending_updates: false }, telegramSignal(signal));
          await ready();
          this.initialized = true;
          if (signal.aborted) break;
        }
        this.wake();
        if (Date.now() - this.lastPrune > 3600_000) { pruneInbox(); this.lastPrune = Date.now(); }
        const capacity = availableCapacity();
        // After a week without updates Telegram may randomize the next id.
        if (Date.now() - advanced > 24*3600_000) offset = 0;
        this.read = new AbortController();
        progress.poll = capacity ? "polling" : "backpressure";
        progress.pollAt = Date.now();
        trace("poll.start", offset);
        const updates = await this.bot.api.getUpdates({
          offset, limit: capacity ? Math.min(100, capacity) : 100, timeout: pollSeconds,
          allowed_updates: ["message", "callback_query"],
        }, telegramSignal(this.read.signal));
        if (signal.aborted) break;
        trace("poll.complete");
        if (!capacity) {
          // The inbox is full, so nothing is taken in: the offset stays, and Telegram gives all of
          // these again later. Only a Stop tap acts now, on the turn that everything waits for.
          for (const update of updates) handleStopTap(this.bot.api, update, this.owner);
          failures = 0;
          progress.failuresSince = 0;
          if (updates.length) await sleep(1_000, undefined, { signal });
          continue;
        }
        if (updates.length) {
          for (const u of updates) withCorrelation(`telegram:${u.update_id}`, () => trace("update.received"));
          // A Stop tap acts now, on the turn that is running. Everything else waits its turn.
          const queued = updates.filter((update) => !handleStopTap(this.bot.api, update, this.owner));
          const accepted = persistUpdates.immediate(queued, this.owner);
          for (const id of accepted) withCorrelation(`telegram:${id}`, () => {
            trace("update.persisted");
            trace("update.queued");
          });
          trace("poll.persisted_batch", updates.length);
          offset = updates[updates.length-1].update_id + 1;
          advanced = Date.now();
          trace("poll.committed_offset", offset);
        }
        this.pollCommitted();
        failures = 0;
        progress.failuresSince = 0;
        this.wake();
      } catch (error) {
        if (signal.aborted) break;
        const unavailable = error instanceof GrammyError && [401,409].includes(error.error_code);
        const delay = error instanceof GrammyError && error.parameters.retry_after
          ? error.parameters.retry_after * 1000 : Math.min(30_000, 1000 * 2 ** Math.min(5, failures++));
        if (!progress.failuresSince) progress.failuresSince = Date.now();
        progress.poll = "backoff";
        const backoff = unavailable ? Math.max(delay, 60_000) : delay;
        progress.retryAt = Date.now() + backoff;
        trace("poll.failure");
        trace("poll.backoff", backoff);
        await sleep(Math.min(backoff, 2147483647), undefined, { signal }).catch(() => {});
      } finally { this.read = undefined; }
    }
    progress.poll = "stopped";
  }
}
