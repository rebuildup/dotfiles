import { readFileSync } from "node:fs";
import { join } from "node:path";
import { AgentError, EXIT_RUNTIME } from "./errors.ts";
import { IS_WINDOWS } from "./util.ts";

const UUID_PATTERN = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;

/**
 * Resolve the Mace participant for one routed harness.
 *
 * An explicit environment value wins. Otherwise, the user's config directory
 * may contain a plain UUID at dotfiles/mace/participants/<harness>.id. These
 * files hold identifiers only, never credentials.
 */
export function resolveMaceParticipantId(
  harness: string,
  env: Record<string, string>,
): string | undefined {
  const explicit = env["MACE_PARTICIPANT_ID"]?.trim();
  if (explicit) return validateParticipantId(explicit, "MACE_PARTICIPANT_ID");

  const configHome =
    env["XDG_CONFIG_HOME"] ||
    (IS_WINDOWS ? env["APPDATA"] : undefined) ||
    (env["HOME"] ? join(env["HOME"], ".config") : undefined);
  if (!configHome) return undefined;

  const path = join(configHome, "dotfiles", "mace", "participants", `${harness}.id`);
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return undefined;
    throw new AgentError(`could not read Mace participant ID from ${path}`, EXIT_RUNTIME);
  }

  return validateParticipantId(raw.trim(), path);
}

function validateParticipantId(value: string, source: string): string {
  if (!UUID_PATTERN.test(value)) {
    throw new AgentError(`invalid Mace participant ID in ${source}; expected a UUID`, EXIT_RUNTIME);
  }
  return value;
}