import { setTimeout as sleep } from "node:timers/promises";
import { progress } from "./runtime_progress.js";
import { Api, HttpError, type Transformer } from "grammy";
import { ExecutionBudget, executionBudget, milliseconds } from "./execution_budget.js";
import { trace } from "./execution_trace.js";
import { markDelivery } from "./telegram_inbox.js";

// grammY types its signal against the Node abort-controller shim. Its client
// consumes only aborted and the abort event, both implemented by Node's signal.
type TelegramSignal = NonNullable<Parameters<Api["getMe"]>[0]>;
export function telegramSignal(signal: AbortSignal): TelegramSignal {
  return signal as unknown as TelegramSignal;
}

export const pollSeconds = 30;
export const pollTransportMs = Math.max((pollSeconds + 5) * 1000, milliseconds("TELEGRAM_POLL_TIMEOUT_MS", 45_000));
export const deliveryMs = milliseconds("TELEGRAM_DELIVERY_TIMEOUT_MS", 10_000);
export const responseTtl = milliseconds("TELEGRAM_RESPONSE_TTL_MS", 120_000);
export class DeliveryUncertain extends Error {
  constructor() { super("Telegram delivery acknowledgement missing"); }
}
/** DNS and connect failures happen before an HTTP request can reach Telegram. */
export function neverConnected(error: unknown): boolean {
  if (!(error instanceof HttpError)) return false;
  const code = (error.error as NodeJS.ErrnoException | undefined)?.code;
  return ["ENOTFOUND", "EAI_AGAIN", "ECONNREFUSED", "ENETUNREACH", "EHOSTUNREACH"].includes(code ?? "");
}

export const transport: Transformer = async (prev, method, payload, parent) => {
  const owner = executionBudget();
  owner?.check();
  if (method === "getUpdates") return prev(method, payload, parent);
  const posting = (method.startsWith("send") && method !== "sendChatAction") || method.startsWith("editMessage");
  const remaining = owner ? owner.end - Date.now() : deliveryMs;
  const budget = new ExecutionBudget(Math.max(1, Math.min(deliveryMs, remaining)));
  const cancel = () => budget.expire();
  const signal = budget.controller.signal;
  parent?.addEventListener("abort", cancel);
  owner?.controller.signal.addEventListener("abort", cancel, { once: true });
  if (parent?.aborted) cancel();
  try {
    budget.check();
    if (posting) {
      trace("delivery.start");
      markDelivery("sending");
    }
    const timeout = new Promise<never>((_, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    });
    const attempt = () => Promise.race([prev(method, payload, telegramSignal(signal)), timeout]);
    let result = await attempt();
    if (posting && !result.ok && result.error_code === 429) {
      const delay = (result.parameters?.retry_after ?? 1) * 1000;
      if (delay >= 0 && delay < budget.end - Date.now()) {
        trace("delivery.backoff", delay);
        await sleep(delay, undefined, { signal });
        budget.check();
        result = await attempt();
      }
    }
    if (posting && !result.ok && (result.error_code >= 500 || result.error_code === 408)) {
      throw new DeliveryUncertain();
    }
    if (posting) {
      trace(result.ok ? "delivery.ack" : "delivery.rejected");
      if (result.ok) progress.deliveredAt = Date.now();
      markDelivery(result.ok ? "delivered" : "failed");
    }
    return result;
  } catch (error) {
    if (posting) {
      if (neverConnected(error)) {
        trace("delivery.offline");
        markDelivery("failed");
        throw error;
      }
      trace("delivery.uncertain");
      markDelivery("uncertain");
      throw new DeliveryUncertain();
    }
    throw error;
  } finally {
    parent?.removeEventListener("abort", cancel);
    owner?.controller.signal.removeEventListener("abort", cancel);
    budget.close();
  }
};
export function deliveryApi(token: string): Api {
  const api = new Api(token);
  api.config.use(transport);
  return api;
}
