// Registers place's Codex hook in $CODEX_HOME/hooks.json (default ~/.codex/hooks.json), L-031.
// - Everything already there stays as it was: other top-level keys, other events, other groups.
//   Codex remembers trust per "<file>:<event>:<group>:<hook>" position with a hash of the
//   definition (codex-cli 0.174.0 writes [hooks.state."…"] in config.toml), so place's groups
//   always go at the END of each event's list and the person's own hooks keep their positions.
// - place's groups are recognised by their exact shape: {hooks: [{type: 'command', command:
//   'node "<folder>/codex/place-codex-hook.mjs"', timeout: 2}]} and nothing else, wherever the package
//   folder is. A hook of the person's own that only looks similar stays. Installing again replaces
//   place's groups, so running it twice adds nothing.
// - The file is written only if it is still byte for byte what the person was shown.
// - Nothing else in CODEX_HOME is touched (not config.toml: Codex asks for review in /hooks).
import { readFileSync, writeFileSync, renameSync, existsSync, mkdirSync, copyFileSync, chmodSync, statSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { PACKAGE_DIR } from './config.mjs';

export const HOOK_FILE = 'place-codex-hook.mjs';
export const HOOK_PATH = join(PACKAGE_DIR, 'codex', HOOK_FILE);
/** Codex hook events place listens to (see codex/place-codex-hook.mjs). */
export const CODEX_EVENTS = ['SessionStart', 'UserPromptSubmit', 'PreToolUse', 'PermissionRequest', 'PostToolUse', 'Stop', 'Interrupt', 'SessionEnd'];
/** Seconds. The hook only appends one line; SessionEnd and Interrupt allow at most 3. */
export const HOOK_TIMEOUT = 2;

export function codexHome(env = process.env) {
  return env.CODEX_HOME || join(homedir(), '.codex');
}

export function hookCommand(hookPath = HOOK_PATH) {
  return `node "${hookPath}"`;
}

const PLACE_COMMAND = /^node "[^"]*\/codex\/place-codex-hook\.mjs"$/;
const sameKeys = (o, keys) => o && typeof o === 'object' && !Array.isArray(o) && Object.keys(o).sort().join() === [...keys].sort().join();
// The timeout too: the same command with a timeout the person chose is theirs (review 12-08).
const isPlaceHook = (h) => sameKeys(h, ['type', 'command', 'timeout']) && h.type === 'command' && h.timeout === HOOK_TIMEOUT && typeof h.command === 'string' && PLACE_COMMAND.test(h.command);
/** Only a group exactly as withPlace writes it. */
const isPlaceGroup = (g) => sameKeys(g, ['hooks']) && Array.isArray(g.hooks) && g.hooks.length === 1 && isPlaceHook(g.hooks[0]);

/** The file's bytes as text, or null when there is no file. */
export function rawHooksFile(file) {
  try {
    return readFileSync(file, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
}

/** The file's current object: {} when absent. Throws (with a plain message) when it is not a JSON object with an object `hooks`. */
export function readHooksFile(file, raw = rawHooksFile(file)) {
  if (raw === null) return {};
  let data;
  try {
    data = JSON.parse(raw);
  } catch {
    throw new Error(`${file}이 올바른 JSON이 아니에요. 아무것도 바꾸지 않았어요.`);
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error(`${file}의 모양이 예상과 달라요(객체가 아님). 아무것도 바꾸지 않았어요.`);
  if (data.hooks !== undefined && (!data.hooks || typeof data.hooks !== 'object' || Array.isArray(data.hooks)))
    throw new Error(`${file}의 hooks 모양이 예상과 달라요. 아무것도 바꾸지 않았어요.`);
  for (const [ev, list] of Object.entries(data.hooks || {}))
    if (!Array.isArray(list)) throw new Error(`${file}의 hooks.${ev}가 목록이 아니에요. 아무것도 바꾸지 않았어요.`);
  return data;
}

/** data without place's groups (events left empty by that are dropped only if place made them). */
export function withoutPlace(data) {
  const out = { ...data };
  if (!data.hooks) return out;
  const hooks = {};
  for (const [ev, list] of Object.entries(data.hooks)) {
    const kept = list.filter((g) => !isPlaceGroup(g));
    if (kept.length || list.length === kept.length) hooks[ev] = kept;
  }
  out.hooks = hooks;
  return out;
}

/** data with place's groups at the end of each of CODEX_EVENTS. */
export function withPlace(data, hookPath = HOOK_PATH) {
  const out = withoutPlace(data);
  const hooks = { ...(out.hooks || {}) };
  for (const ev of CODEX_EVENTS) hooks[ev] = [...(hooks[ev] || []), { hooks: [{ type: 'command', command: hookCommand(hookPath), timeout: HOOK_TIMEOUT }] }];
  out.hooks = hooks;
  return out;
}

/** Is place's hook registered for every event, pointing at this package? */
export function installedHere(data, hookPath = HOOK_PATH) {
  const cmd = hookCommand(hookPath);
  return CODEX_EVENTS.every((ev) => (data.hooks?.[ev] || []).some((g) => isPlaceGroup(g) && g.hooks.some((h) => h.command === cmd)));
}

export function hasPlace(data) {
  return Object.values(data.hooks || {}).some((list) => list.some(isPlaceGroup));
}

const text = (data) => JSON.stringify(data, null, 2) + '\n';

export class ChangedMeanwhile extends Error {}

/**
 * Remove only place's groups whose command is exactly the hook at hookPath, in every event, as they
 * are now: other hooks and place groups pointing at another folder (the runner's) stay (review 12-08).
 * {file, raw, before, after, changed}. Reads only.
 */
export function planRemoveCommand(env = process.env, hookPath = HOOK_PATH) {
  const file = join(codexHome(env), 'hooks.json');
  const raw = rawHooksFile(file);
  const before = readHooksFile(file, raw);
  const cmd = hookCommand(hookPath);
  const mine = (g) => isPlaceGroup(g) && g.hooks.every((h) => h.command === cmd);
  let changed = false;
  const after = { ...before };
  if (before.hooks) {
    const hooks = {};
    for (const [ev, list] of Object.entries(before.hooks)) {
      const kept = list.filter((g) => !mine(g));
      if (kept.length !== list.length) changed = true;
      if (kept.length || list.length === kept.length) hooks[ev] = kept;
    }
    after.hooks = hooks;
  }
  return { file, raw, before, after, changed };
}

/**
 * Write `next` to file: a temp file then rename, same mode as before. The first time place changes
 * an existing file, its original is kept next to it as hooks.json.before-place.
 * `expectRaw` (from plan): the file must still be exactly that (null: still absent), checked again
 * right before the rename; otherwise nothing is written and ChangedMeanwhile is thrown.
 */
export function writeHooksFile(file, next, expectRaw) {
  const changed = () => expectRaw !== undefined && rawHooksFile(file) !== expectRaw;
  if (changed()) throw new ChangedMeanwhile(`${file}이 그사이 바뀌었어요. 아무것도 바꾸지 않았어요. 다시 실행해 바뀐 내용으로 확인하세요.`);
  const dir = join(file, '..');
  mkdirSync(dir, { recursive: true });
  let mode = 0o644;
  if (existsSync(file)) {
    mode = statSync(file).mode & 0o777;
    const backup = `${file}.before-place`;
    if (!existsSync(backup)) copyFileSync(file, backup);
  }
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, text(next), { mode });
  chmodSync(tmp, mode);
  if (changed()) {
    rmSync(tmp, { force: true });
    throw new ChangedMeanwhile(`${file}이 그사이 바뀌었어요. 아무것도 바꾸지 않았어요. 다시 실행해 바뀐 내용으로 확인하세요.`);
  }
  renameSync(tmp, file);
}

/** {file, raw, before, after, changed} for install ('install') or removal ('remove'). Reads only. */
export function plan(action, env = process.env, hookPath = HOOK_PATH) {
  const file = join(codexHome(env), 'hooks.json');
  const raw = rawHooksFile(file);
  const before = readHooksFile(file, raw);
  const after = action === 'install' ? withPlace(before, hookPath) : withoutPlace(before);
  const changed = raw !== null ? text(after) !== text(before) : action === 'install';
  return { file, raw, before, after, changed };
}
