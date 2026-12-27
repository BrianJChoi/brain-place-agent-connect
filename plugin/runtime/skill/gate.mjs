// The /place gate inside the global Codex and Gemini CLI hooks (D-031, agent-skill.md#gate).
// Those hooks run in every session (~/.codex/hooks.json, ~/.gemini/settings.json). Outside the
// runner they do something only for a session switched on with /place. An off session costs one
// look: whether ~/.place-agent/on has anything in it. The one other look is whether this tool
// call runs the /place script itself (then the hook notes that it ran, and for Gemini which session
// this Gemini process runs). The command is only tested, never written anywhere (L-013).
// Only node:fs, node:os and node:path here: the rest is loaded when there is something to do.
import { readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const PLACE_SCRIPT = /[\\/]skill[\\/]place\.mjs\b/;

/** True when this tool call runs the /place script (the command is tested here and dropped). */
export function runsPlace(input) {
  const ti = input?.tool_input;
  if (ti === undefined || ti === null) return false;
  try {
    return PLACE_SCRIPT.test(typeof ti === 'string' ? ti : JSON.stringify(ti));
  } catch {
    return false;
  }
}

function anyIn(env, name) {
  try {
    return readdirSync(join(env.PLACE_AGENT_HOME || join(homedir(), '.place-agent'), name)).length > 0;
  } catch {
    return false;
  }
}
const anythingOn = (env) => anyIn(env, 'on');

/** One hook run outside the runner. Returns what it did (for tests). Never throws. */
export async function skillGate(service, input, env = process.env, makeLine) {
  try {
    const placeCall = runsPlace(input);
    if (!placeCall && !anythingOn(env)) {
      // A Gemini session that ends takes its claim with it (once per session, and only if there are claims).
      if (service === 'gemini' && input?.hook_event_name === 'SessionEnd' && anyIn(env, 'claims')) {
        const { agentAncestor, removeClaim } = await import('../lib/skill-state.mjs');
        const pid = agentAncestor(['gemini', 'gemini.js']);
        if (pid) removeClaim(pid, env);
      }
      return 'off';
    }
    const { handle } = await import('./skill-hook.mjs');
    return await handle(service, input, env, { placeCall, makeLine });
  } catch {
    return 'error';
  }
}
