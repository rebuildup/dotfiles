import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// bun test runs every file in one process with a shared env, so any file
// that mutates AGENT_STATE_DIR mid-run makes agentStateDir() resolve
// differently for stores constructed before vs. after the flip. Pin the
// state root once for the whole suite: deterministic roots and no writes
// into the operator's real ~/.local/state/agent.
process.env.AGENT_STATE_DIR = mkdtempSync(join(tmpdir(), "dotfiles-agent-state-"));
