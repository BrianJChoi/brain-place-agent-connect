// place-agent Codex hook (L-031, http-api #agent-codex). Codex runs it for each lifecycle hook
// that `place-agent codex-hooks install` registered in $CODEX_HOME/hooks.json. It appends one line
// {"session":"<opaque>","event":"<place event>"[,"kind":"<tool kind>"]} to the local queue and
// exits at once. It never sends anything over the network and never writes the prompt, commands,
// file paths, tool names, tool input or output anywhere: it reads only hook_event_name,
// session_id and tool_name, and turns tool_name into a kind right here.
// It does something only inside `place-agent codex` (which sets PLACE_AGENT_QUEUE and
// PLACE_AGENT_KEY); in any other Codex session it does nothing. It prints nothing (no output and
// exit 0 means "no decision": Codex's approvals and tool results stay as they are) and always exits 0.
import { createHmac } from 'node:crypto';
import { appendFileSync, readFileSync, realpathSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

// Seen in codex-cli 0.174.0's TUI (12-08): PermissionRequest fires as the approval prompt shows;
// after "yes" comes PostToolUse (back to working), after "no"/Esc comes Interrupt (the turn ends).
export const HOOK_EVENT = {
  SessionStart: 'start',
  UserPromptSubmit: 'prompt',
  PreToolUse: 'tool',
  PostToolUse: 'tool_done', // place-agent sends it only to leave `wait` (back to working)
  PermissionRequest: 'wait',
  Stop: 'stop',
  Interrupt: 'stop',
  SessionEnd: 'end',
};
// Codex tool names (hooks docs, 12-08) -> kind. A shell command is `run` whatever it does; its
// arguments are never opened. Anything else, MCP tools included, is `other`.
const TOOL_KIND = {
  Bash: 'run',
  exec_command: 'run',
  apply_patch: 'edit',
  Edit: 'edit',
  Write: 'edit',
  spawn_agent: 'delegate',
  Agent: 'delegate',
};
export function codexToolKind(name) {
  return typeof name === 'string' && Object.hasOwn(TOOL_KIND, name) ? TOOL_KIND[name] : 'other';
}

/** The queue line for one hook input, or null. Only these three fields ever leave this function. */
export function codexLine(input, key) {
  const event = HOOK_EVENT[input?.hook_event_name];
  const session = input?.session_id;
  if (!event || typeof session !== 'string' || session.length === 0) return null;
  // Its own prefix, so a Codex session never shares an id with a Claude one.
  const line = { session: createHmac('sha256', key).update(`codex:${session}`).digest('base64url'), event };
  if (event === 'tool' || event === 'tool_done') line.kind = codexToolKind(input.tool_name);
  return line;
}

const { PLACE_AGENT_QUEUE: queue, PLACE_AGENT_KEY: key } = process.env;
// Run as a hook (not imported by a test).
const main = (() => {
  try {
    return import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href;
  } catch {
    return false;
  }
})();
if (main && queue && key) {
  try {
    const line = codexLine(JSON.parse(readFileSync(0, 'utf8')), key);
    if (line) appendFileSync(queue, JSON.stringify(line) + '\n', { mode: 0o600 });
  } catch {
    // Presence is best effort: a broken hook must never disturb the Codex session.
  }
}
// Outside the runner: the /place skill's gate (D-031). An off session costs one look at
// ~/.place-agent/on (skill/gate.mjs); nothing is loaded or written for it.
else if (main) {
  try {
    const { skillGate } = await import('../skill/gate.mjs');
    await skillGate('codex', JSON.parse(readFileSync(0, 'utf8')), process.env, codexLine);
  } catch {
    // best effort: never disturb the Codex session
  }
}
