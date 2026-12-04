import { progress } from "./runtime_progress.js";
import { Api, type Transformer } from "grammy";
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
export const transport: Transformer = async (prev, method, payload, parent) => {
  const scope = executionBudget();
  scope?.check();
  if (method === "getUpdates") return prev(method, payload, parent);
  const send = method.startsWith("send") && method !== "sendChatAction";
  const budget = new ExecutionBudget(Math.min(deliveryMs, scope ? Math.max(1, scope.end-Date.now()) : deliveryMs));
  const cancel = () => budget.expire();
  parent?.addEventListener("abort", cancel);
  scope?.controller.signal.addEventListener("abort", cancel, { once: true });
  if (parent?.aborted) cancel();
  try {
    budget.check();
    if (send) { trace("delivery.start"); markDelivery("sending"); }
    const signal = budget.controller.signal;
    const timeout = new Promise<never>((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), {once:true}));
    const result = await Promise.race([prev(method, payload, telegramSignal(signal)), timeout]);
    if (send) {
      trace(result.ok ? "delivery.ack" : "delivery.rejected");
      if (result.ok) progress.deliveredAt = Date.now();
      markDelivery(result.ok ? "delivered" : "failed");
    }
    return result;
  } catch (error) {
    if (send) { trace("delivery.uncertain"); markDelivery("uncertain"); throw new DeliveryUncertain(); }
    throw error;
  } finally {
    parent?.removeEventListener("abort", cancel);
    scope?.controller.signal.removeEventListener("abort", cancel);
    budget.close();
  }
};
export function deliveryApi(token: string): Api {
  const api = new Api(token);
  api.config.use(transport);
  return api;
}
