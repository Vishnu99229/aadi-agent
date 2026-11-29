/**
 * Sets one model role exactly as Settings → Models does: validated, logged,
 * and used from the next call with no restart. Run it in the folder Aadi runs
 * in, so it writes Aadi's own database.
 *
 *   npx tsx scripts/set-model.ts <role> <exact-id> [--provider <provider>]
 *   npx tsx scripts/set-model.ts --list
 *
 * The id is saved exactly as given. Without --provider, the role's only
 * provider is used, or the one provider whose live model list has this id.
 */
import "dotenv/config";

const { getRoleModel, MODEL_PROVIDER_LABELS, MODEL_ROLES } = await import("../src/model_settings.ts");
const { setModelFromCommand } = await import("../src/set_model.ts");

const args = process.argv.slice(2);
const positional: string[] = [];
let provider: string | undefined;
for (let index = 0; index < args.length; index += 1) {
  if (args[index] === "--provider") {
    provider = args[index + 1];
    index += 1;
  } else {
    positional.push(args[index]!);
  }
}

if (positional[0] === "--list") {
  for (const role of MODEL_ROLES) {
    const model = getRoleModel(role.id);
    console.log(`${role.id}\t${role.label}\t${model ? `set: ${MODEL_PROVIDER_LABELS[model.provider]} / ${model.modelId}` : `empty — ${role.empty}`}`);
  }
  process.exit(0);
}

const [role, modelId] = positional;
if (!role || modelId === undefined || positional.length !== 2) {
  console.error("Usage: npx tsx scripts/set-model.ts <role> <exact-id> [--provider <provider>]   (or --list)");
  process.exit(2);
}
const result = await setModelFromCommand(role, modelId, { ...(provider !== undefined ? { provider } : {}), source: "set-model" });
if (!result.ok) {
  console.error(`Nothing was saved: ${result.text}`);
  process.exit(1);
}
console.log(result.text);
process.exit(0);
