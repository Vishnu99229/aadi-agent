import {
  completeWithCreditFallback,
  type CompleteParams,
  type CompleteResult,
} from "./llm.js";

/** A big-job model call, on the job's own role (planning or steps). */
export async function completeForJob(
  params: Omit<CompleteParams, "role" | "route">,
  role: string,
): Promise<CompleteResult> {
  return completeWithCreditFallback({
    ...params,
    role,
  });
}
