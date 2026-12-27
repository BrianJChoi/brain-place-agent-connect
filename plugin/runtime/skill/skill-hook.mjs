// The /place skill's hook (D-031, agent-skill.md#gate). Claude Code runs it only in a session where
// /place was called (hooks in the skill's frontmatter start when the skill is invoked and are
// dropped at exit, /clear and /resume). Even there it writes a queue line only while the session is
// on (a marker under ~/.place-agent/on, named by the opaque session id); after /place off it only
// notes that it ran. Reads only hook_event_name, session_id, notification_type and tool_name; the
// tool name becomes a kind here and is not written (and, in Claude Code, the Bash command only to
// check a call of the place script itself: guard below). Prints nothing except that refusal, always
// exits 0, never waits for the network: the background sender sends.
import { readFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { localKey, opaqueSession, touchSeen, readMarker, removeMarker, appendLine, senderPid, agentAncestor, writeClaim, removeClaim, SERVICES } from '../lib/skill-state.mjs';
import { ensureKey, placeCommandOk } from '../lib/config.mjs';

/** Process names of the agents whose process a command or hook runs under. */
export const CODEX_NAMES = ['codex'];
export const GEMINI_NAMES = ['gemini', 'gemini.js'];

const CLAUDE_EVENT = {
  UserPromptSubmit: 'prompt',
  PreToolUse: 'tool',
  PostToolUse: 'tool_done', // sent only to leave `wait` (back to working)
  Notification: 'wait',
  // Comes as the approval prompt appears; the permission_prompt Notification only ~6 s later
  // (Claude Code 2.1.339, seen directly), so a quick approval would never show `wait` without it.
  // The hook prints nothing, so it never answers the request.
  PermissionRequest: 'wait',
  Stop: 'stop',
  SessionEnd: 'end',
};
// Notifications that mean "the person must answer".
const WAITING = new Set(['permission_prompt', 'elicitation_dialog', 'elicitation_url_dialog', 'agent_needs_input']);
const TOOL_KIND = {
  Read: 'read',
  Glob: 'search',
  Grep: 'search',
  Edit: 'edit',
  Write: 'edit',
  MultiEdit: 'edit',
  NotebookEdit: 'edit',
  Bash: 'run',
  WebFetch: 'web',
  WebSearch: 'web',
  Task: 'delegate',
  Agent: 'delegate',
};
export const claudeKind = (name) => (typeof name === 'string' && Object.hasOwn(TOOL_KIND, name) ? TOOL_KIND[name] : 'other');

/** The place event for one Claude Code hook input, or null. */
export function claudeEvent(input) {
  const event = CLAUDE_EVENT[input?.hook_event_name];
  if (!event) return null;
  if (input.hook_event_name === 'Notification' && !WAITING.has(input.notification_type)) return null;
  return event;
}

export const SENDER = join(dirname(fileURLToPath(import.meta.url)), 'skill-sender.mjs');

/** Start the background sender unless one runs. Detached: the hook does not wait for it. */
export function ensureSender(env = process.env) {
  if (senderPid(env) !== null) return;
  try {
    const child = spawn(process.execPath, [SENDER], { detached: true, stdio: 'ignore', env });
    child.unref();
  } catch {}
}

/** The queue line ({session, event[, kind]}) for one hook input of `service`, or null. */
// Codex and Gemini pass their own line maker (codexLine / geminiLine): this module never imports
// their hook files, which are the running main module then (a dynamic import of it would wait on itself).
async function lineFor(service, input, key, sid, makeLine) {
  if (makeLine) return makeLine(input, key);
  const event = claudeEvent(input);
  if (!event) return null;
  const line = { session: sid, event };
  if (event === 'tool' || event === 'tool_done') line.kind = claudeKind(input.tool_name);
  return line;
}

/**
 * One hook run. Returns what it did (for tests): 'runner' | 'no-key' | 'off' | 'skip' | 'queued'.
 * Claude Code: runs only in sessions that called /place (skill hooks), so it always notes that it
 * ran. Codex / Gemini CLI (global hooks, through gate.mjs): it notes that only for the call that
 * runs the /place script (placeCall), and for Gemini also which session this Gemini process runs
 * (claims/<pid>.json), since Gemini gives its commands no session id.
 */
export async function handle(service, input, env = process.env, { placeCall = service === 'claude', makeLine } = {}) {
  // A session opened with `place-agent claude|codex|gemini` already shows through the runner: not twice.
  if (env.PLACE_AGENT_QUEUE) return 'runner';
  const sessionId = input?.session_id;
  if (typeof sessionId !== 'string' || !sessionId) return 'skip';
  // The first call on a computer where no installer ran (the Claude Code plugin, D-032) has no key
  // yet: make it here, only for the place call itself (Claude: a session that called the skill).
  const key = localKey(env) || (placeCall ? ensureKey(env) : null);
  if (!key) return 'no-key';
  const sid = opaqueSession(key, service, sessionId);
  if (placeCall) {
    touchSeen(sid, env);
    if (service === 'gemini') {
      const pid = agentAncestor(GEMINI_NAMES);
      if (pid) writeClaim(pid, sid, Date.now(), env);
    }
  }
  if (service === 'gemini' && input.hook_event_name === 'SessionEnd') {
    const pid = agentAncestor(GEMINI_NAMES);
    if (pid) removeClaim(pid, env);
  }
  const marker = readMarker(sid, env);
  if (!marker) return 'off';
  const line = await lineFor(service, input, key, sid, makeLine);
  if (!line) return 'skip';
  // the connection this session was switched on with (local only; the sender drops other ones)
  appendLine(service, { ...line, conn: marker.conn ?? null }, env);
  if (line.event === 'end') removeMarker(sid, env);
  ensureSender(env);
  return 'queued';
}

/**
 * Claude Code, before a Bash call: a command that runs this place script must be one of its fixed
 * forms and nothing more (review 12-10). The skill text builds it from what the person typed, so a
 * `;`, `$(...)` or a quote in an address could otherwise reach a shell. Returns the hook's answer
 * (deny, with the reason) or null for anything else (then the hook prints nothing, as always).
 * `scripts`: this script's path as the skill text writes it (argv[1]'s folder, symlinks kept) and
 * with symlinks resolved.
 */
export function guard(input, scripts) {
  if (input?.hook_event_name !== 'PreToolUse' || input.tool_name !== 'Bash') return null;
  const command = String(input.tool_input?.command ?? '');
  const script = scripts.find((x) => command.includes(x));
  if (!script || placeCommandOk(command, script)) return null;
  return {
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'deny',
      permissionDecisionReason: 'place: 이 명령은 place의 정해진 모양(/place, off, status, disconnect, connect 주소)이 아니어서 돌리지 않았어요. 주소에는 https://로 시작하는 주소만 쓰세요.',
    },
  };
}

// Run as a command (not imported by place.mjs or a test). By name: import.meta.url has symlinks
// resolved (/var -> /private/var on macOS) and argv[1] does not.
if (process.argv[1]?.endsWith('/skill-hook.mjs')) {
  try {
    const service = SERVICES.includes(process.argv[2]) ? process.argv[2] : 'claude';
    const input = JSON.parse(readFileSync(0, 'utf8'));
    if (service === 'claude') {
      const scripts = [...new Set([dirname(process.argv[1]), dirname(fileURLToPath(import.meta.url))].map((d) => join(d, 'place.mjs')))];
      const answer = guard(input, scripts);
      if (answer) process.stdout.write(JSON.stringify(answer) + '\n');
    }
    await handle(service, input);
  } catch {
    // best effort: never disturb the agent session
  }
}
