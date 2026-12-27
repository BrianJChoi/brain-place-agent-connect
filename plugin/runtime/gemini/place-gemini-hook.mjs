// place-agent Gemini CLI hook (L-031, http-api #agent-gemini). Gemini CLI runs it for each hook
// that `place-agent gemini-hooks install` registered in ~/.gemini/settings.json. It appends one line
// {"session":"<opaque>","event":"<place event>"[,"kind":"<tool kind>"]} to the local queue and exits
// at once. It never sends anything over the network and never writes the prompt, commands, file
// paths, tool names, tool input or output anywhere: it reads only hook_event_name, session_id,
// tool_name and notification_type, and turns tool_name into a kind right here.
// It does something only inside `place-agent gemini` (which sets PLACE_AGENT_QUEUE and
// PLACE_AGENT_KEY); in any other Gemini session it does nothing. It prints nothing (no output and
// exit 0 means "no decision": Gemini's approvals and tool results stay as they are) and always exits 0.
import { createHmac } from 'node:crypto';
import { appendFileSync, readFileSync, realpathSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

// Seen in gemini-cli 0.66.0's interactive screen (12-08): BeforeTool comes before the approval
// prompt, then Notification (ToolPermission) as it shows. After "allow" come AfterTool (back to
// working) and AfterAgent. After a refusal (Esc or "No") no hook comes at all, so the session stays
// `waiting` until its next prompt or its end (lead 12-08: no guessing by time). /clear is
// SessionEnd then a new SessionStart; /quit, Ctrl-C and a closed window give SessionEnd.
export const HOOK_EVENT = {
  SessionStart: 'start',
  BeforeAgent: 'prompt',
  BeforeTool: 'tool',
  AfterTool: 'tool_done', // place-agent sends it only to leave `wait` (back to working)
  Notification: 'wait', // only notification_type ToolPermission
  AfterAgent: 'stop',
  SessionEnd: 'end',
};
// Gemini CLI built-in tool names (0.66.0) -> kind. A shell command is `run` whatever it does; its
// arguments are never opened. Anything else, MCP tools included, is `other`.
const TOOL_KIND = {
  run_shell_command: 'run',
  write_file: 'edit',
  replace: 'edit',
  read_file: 'read',
  read_many_files: 'read',
  list_directory: 'read',
  glob: 'search',
  grep_search: 'search',
  google_web_search: 'web',
  web_fetch: 'web',
  invoke_agent: 'delegate',
};
export function geminiToolKind(name) {
  return typeof name === 'string' && Object.hasOwn(TOOL_KIND, name) ? TOOL_KIND[name] : 'other';
}

/** The queue line for one hook input, or null. Only these three fields ever leave this function. */
export function geminiLine(input, key) {
  const event = HOOK_EVENT[input?.hook_event_name];
  const session = input?.session_id;
  if (!event || typeof session !== 'string' || session.length === 0) return null;
  if (event === 'wait' && input.notification_type !== 'ToolPermission') return null;
  // Its own prefix, so a Gemini session never shares an id with a Claude or Codex one.
  const line = { session: createHmac('sha256', key).update(`gemini:${session}`).digest('base64url'), event };
  if (event === 'tool' || event === 'tool_done') line.kind = geminiToolKind(input.tool_name);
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
    const line = geminiLine(JSON.parse(readFileSync(0, 'utf8')), key);
    if (line) appendFileSync(queue, JSON.stringify(line) + '\n', { mode: 0o600 });
  } catch {
    // Presence is best effort: a broken hook must never disturb the Gemini session.
  }
}
// Outside the runner: the /place skill's gate (D-031). An off session costs one look at
// ~/.place-agent/on (skill/gate.mjs); nothing is loaded or written for it.
else if (main) {
  try {
    const { skillGate } = await import('../skill/gate.mjs');
    await skillGate('gemini', JSON.parse(readFileSync(0, 'utf8')), process.env, geminiLine);
  } catch {
    // best effort: never disturb the Gemini session
  }
}
