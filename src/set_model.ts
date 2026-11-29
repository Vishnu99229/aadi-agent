import { listProviderModels, providerHasKey } from "./model_catalog.js";
import {
  EMBEDDINGS_ROLE,
  isModelProvider,
  MODEL_PROVIDER_LABELS,
  MODEL_ROLES,
  roleDef,
  roleModelProblem,
  seedModelSettingsFromEnv,
  setRoleModel,
  type ModelProvider,
} from "./model_settings.js";

export type SetModelResult =
  | { ok: true; text: string; role: string; provider: ModelProvider; modelId: string }
  | { ok: false; text: string };

/**
 * One role set to an exact model id from the command line (scripts/set-model.ts),
 * through the same validated, logged write as Settings → Models. The id is saved
 * as given (trimmed, as a typed id is); there is no alias table. The provider is
 * the one named with --provider, the role's only provider, or the one provider
 * whose live model list has exactly this id.
 */
export async function setModelFromCommand(
  role: string,
  rawId: string,
  options: { provider?: string; source?: string } = {},
): Promise<SetModelResult> {
  const def = roleDef(role);
  if (!def) {
    return { ok: false, text: `Unknown role "${role}". Roles: ${MODEL_ROLES.map((item) => item.id).join(", ")}` };
  }
  const modelId = rawId.trim();
  if (!modelId) {
    return { ok: false, text: "A model id is required." };
  }
  // The one-time .env seed always comes first, so it can never land after this.
  seedModelSettingsFromEnv();
  let provider: ModelProvider;
  if (options.provider !== undefined) {
    if (!isModelProvider(options.provider) || !def.providers.includes(options.provider)) {
      return { ok: false, text: `${def.label} takes ${def.providers.join(", ")}, not "${options.provider}".` };
    }
    provider = options.provider;
  } else if (def.providers.length === 1) {
    provider = def.providers[0]!;
  } else {
    const kind = role === EMBEDDINGS_ROLE ? "embedding" : "chat";
    const holders: ModelProvider[] = [];
    const errors: string[] = [];
    for (const candidate of def.providers.filter(providerHasKey)) {
      const listed = await listProviderModels(candidate, kind, { refresh: true });
      if (listed.error) {
        errors.push(`${candidate}: ${listed.error}`);
      }
      if (listed.models.includes(modelId)) {
        holders.push(candidate);
      }
    }
    if (holders.length !== 1) {
      return {
        ok: false,
        text:
          holders.length === 0
            ? `No provider's live list has "${modelId}"${errors.length > 0 ? ` (${errors.join("; ")})` : ""}. Name it with --provider ${def.providers.join("|")}.`
            : `"${modelId}" is listed by ${holders.join(" and ")}. Name one with --provider.`,
      };
    }
    provider = holders[0]!;
  }
  const problem = roleModelProblem(def.id, provider, modelId);
  if (problem) {
    return { ok: false, text: problem };
  }
  setRoleModel(def.id, provider, modelId, options.source ?? "set-model");
  return {
    ok: true,
    role: def.id,
    provider,
    modelId,
    text: `Saved: ${def.label} → ${MODEL_PROVIDER_LABELS[provider]} / ${modelId}. It applies from the next call.`,
  };
}
