import {
  completeWithCreditFallback,
  type CompleteParams,
  type CompleteResult,
} from "./llm.js";

/** Job steps read documents, so they run on the documents role's model. */
export async function completeForJob(
  params: Omit<CompleteParams, "role" | "route">,
): Promise<CompleteResult> {
  return completeWithCreditFallback({
    ...params,
    role: "documents",
  });
}
