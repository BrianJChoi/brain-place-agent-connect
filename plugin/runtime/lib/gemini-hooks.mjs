// Registers place's Gemini CLI hook in the user settings file (L-031, http-api #agent-gemini):
// $GEMINI_CLI_HOME/.gemini/settings.json, or ~/.gemini/settings.json (gemini-cli 0.66.0).
// That file holds the person's other settings too, and may hold // and /* */ comments, so:
// - Only the text of the top-level "hooks" value changes. Every other byte (other settings,
//   comments, layout) stays exactly as it was. If there is no "hooks" yet, it is added after the
//   last setting (or first in an object with no settings, its comments kept). Removing place's
//   groups never takes "hooks" itself out: an empty "hooks": {} may be the person's own (review 12-08).
// - A file whose "hooks" value holds comments is not changed (the comments would be lost), nor one
//   that is not JSON with comments (trailing commas, for example): the person is told, nothing is written.
// - place's groups are recognised by their exact shape: {hooks: [{type: 'command', command:
//   'node "<folder>/gemini/place-gemini-hook.mjs"', timeout: 2000}]} and nothing else: the same
//   command with another timeout is the person's own. Look-alikes stay.
//   They go at the END of each event's list; installing again replaces them.
// - The file is written only if it is still byte for byte what the person was shown.
// Login and other files under .gemini are never read or written.
import { writeFileSync, renameSync, existsSync, mkdirSync, copyFileSync, chmodSync, statSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { PACKAGE_DIR } from './config.mjs';
import { rawHooksFile, ChangedMeanwhile } from './codex-hooks.mjs';

export { ChangedMeanwhile };
export const HOOK_FILE = 'place-gemini-hook.mjs';
export const HOOK_PATH = join(PACKAGE_DIR, 'gemini', HOOK_FILE);
/** Gemini hook events place listens to (see gemini/place-gemini-hook.mjs). */
export const GEMINI_EVENTS = ['SessionStart', 'BeforeAgent', 'BeforeTool', 'AfterTool', 'Notification', 'AfterAgent', 'SessionEnd'];
/** Milliseconds (Gemini's unit). The hook only appends one line. */
export const HOOK_TIMEOUT = 2000;

export function settingsFile(env = process.env) {
  return join(env.GEMINI_CLI_HOME || homedir(), '.gemini', 'settings.json');
}

export function hookCommand(hookPath = HOOK_PATH) {
  return `node "${hookPath}"`;
}

const PLACE_COMMAND = /^node "[^"]*\/gemini\/place-gemini-hook\.mjs"$/;
const sameKeys = (o, keys) => o && typeof o === 'object' && !Array.isArray(o) && Object.keys(o).sort().join() === [...keys].sort().join();
const isPlaceHook = (h) => sameKeys(h, ['type', 'command', 'timeout']) && h.type === 'command' && h.timeout === HOOK_TIMEOUT && typeof h.command === 'string' && PLACE_COMMAND.test(h.command);
/** Only a group exactly as withPlace writes it. */
const isPlaceGroup = (g) => sameKeys(g, ['hooks']) && Array.isArray(g.hooks) && g.hooks.length === 1 && isPlaceHook(g.hooks[0]);

// ---- JSON with comments: positions -------------------------------------------------------------

/** text with comments blanked to spaces (newlines kept), so positions match; and which chars were comment. */
function blankComments(text) {
  const out = text.split('');
  const comment = new Uint8Array(text.length);
  let i = 0;
  while (i < text.length) {
    const c = text[i];
    if (c === '"') {
      i++;
      while (i < text.length && text[i] !== '"') i += text[i] === '\\' ? 2 : 1;
      i++;
    } else if (c === '/' && text[i + 1] === '/') {
      while (i < text.length && text[i] !== '\n') {
        out[i] = ' ';
        comment[i++] = 1;
      }
    } else if (c === '/' && text[i + 1] === '*') {
      const end = text.indexOf('*/', i + 2);
      const stop = end < 0 ? text.length : end + 2;
      for (; i < stop; i++) {
        if (text[i] !== '\n') out[i] = ' ';
        comment[i] = 1;
      }
    } else i++;
  }
  return { clean: out.join(''), comment };
}

/** End (exclusive) of the JSON value starting at i in clean text (already known to parse). */
function valueEnd(s, i) {
  if (s[i] === '"') {
    i++;
    while (s[i] !== '"') i += s[i] === '\\' ? 2 : 1;
    return i + 1;
  }
  if (s[i] === '{' || s[i] === '[') {
    let depth = 0;
    for (; i < s.length; i++) {
      const c = s[i];
      if (c === '"') i = valueEnd(s, i) - 1;
      else if (c === '{' || c === '[') depth++;
      else if (c === '}' || c === ']') {
        depth--;
        if (depth === 0) return i + 1;
      }
    }
    return s.length;
  }
  while (i < s.length && !/[\s,}\]]/.test(s[i])) i++;
  return i;
}

const skipWs = (s, i) => {
  while (i < s.length && /\s/.test(s[i])) i++;
  return i;
};

/** Top-level members of the object in clean text: {key, keyStart, valueStart, valueEnd}, and the braces. */
function topMembers(clean) {
  let i = skipWs(clean, 0);
  const open = i;
  i++;
  const members = [];
  for (;;) {
    i = skipWs(clean, i);
    if (clean[i] === '}') return { open, close: i, members };
    if (clean[i] === ',') {
      i++;
      continue;
    }
    const keyStart = i;
    const keyEnd = valueEnd(clean, i);
    const key = JSON.parse(clean.slice(keyStart, keyEnd));
    i = skipWs(clean, keyEnd) + 1; // past ':'
    const vs = skipWs(clean, i);
    const ve = valueEnd(clean, vs);
    members.push({ key, keyStart, valueStart: vs, valueEnd: ve });
    i = ve;
  }
}

const lineStart = (s, i) => s.lastIndexOf('\n', i - 1) + 1;
const indentAt = (s, i) => /^[ \t]*/.exec(s.slice(lineStart(s, i)))[0];
const render = (value, indent) => JSON.stringify(value, null, 2).replace(/\n/g, '\n' + indent);

// ---- reading -----------------------------------------------------------------------------------

/** {data, raw, ...positions} for the file; data {} when absent. Throws a plain message when it cannot be changed safely. */
export function readSettings(file, raw = rawHooksFile(file)) {
  if (raw === null) return { raw, data: {} };
  const { clean, comment } = blankComments(raw);
  let data;
  try {
    data = JSON.parse(clean);
  } catch {
    throw new Error(`${file}을 읽지 못했어요(JSON과 주석 말고 다른 것이 있어요, 예: 끝의 쉼표). 아무것도 바꾸지 않았어요.`);
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error(`${file}의 모양이 예상과 달라요(객체가 아님). 아무것도 바꾸지 않았어요.`);
  if (data.hooks !== undefined && (!data.hooks || typeof data.hooks !== 'object' || Array.isArray(data.hooks)))
    throw new Error(`${file}의 hooks 모양이 예상과 달라요. 아무것도 바꾸지 않았어요.`);
  for (const [ev, list] of Object.entries(data.hooks || {}))
    if (!Array.isArray(list)) throw new Error(`${file}의 hooks.${ev}가 목록이 아니에요. 아무것도 바꾸지 않았어요.`);
  const top = topMembers(clean);
  const hooksMembers = top.members.filter((m) => m.key === 'hooks');
  if (hooksMembers.length > 1) throw new Error(`${file}에 hooks가 두 번 있어요. 아무것도 바꾸지 않았어요.`);
  const hm = hooksMembers[0];
  if (hm && comment.subarray(hm.valueStart, hm.valueEnd).some((x) => x))
    throw new Error(`${file}의 hooks 안에 주석이 있어요. 주석을 지키려고 아무것도 바꾸지 않았어요. 직접 넣으려면 README의 Gemini 절을 보세요.`);
  return { raw, data, clean, comment, top, hm };
}

// ---- changing ----------------------------------------------------------------------------------

/** hooks without place's groups (events left empty by that are dropped only if place made them). */
export function hooksWithoutPlace(hooks = {}) {
  const out = {};
  for (const [ev, list] of Object.entries(hooks)) {
    const kept = list.filter((g) => !isPlaceGroup(g));
    if (kept.length || list.length === kept.length) out[ev] = kept;
  }
  return out;
}

export function hooksWithPlace(hooks = {}, hookPath = HOOK_PATH) {
  const out = hooksWithoutPlace(hooks);
  for (const ev of GEMINI_EVENTS) out[ev] = [...(out[ev] || []), { hooks: [{ type: 'command', command: hookCommand(hookPath), timeout: HOOK_TIMEOUT }] }];
  return out;
}

export function installedHere(data, hookPath = HOOK_PATH) {
  const cmd = hookCommand(hookPath);
  return GEMINI_EVENTS.every((ev) => (data.hooks?.[ev] || []).some((g) => isPlaceGroup(g) && g.hooks[0].command === cmd));
}

export function hasPlace(data) {
  return Object.values(data.hooks || {}).some((list) => list.some(isPlaceGroup));
}

/** The new file text with `hooks` set to next. Everything else stays. */
/**
 * Remove only place's groups whose command is exactly the hook at hookPath, in every event, as they
 * are now: other hooks and place groups pointing at another folder stay (review 12-08). Only the
 * "hooks" value changes; comments and other settings stay. {file, raw, text, changed}. Reads only.
 */
export function planRemoveCommand(env = process.env, hookPath = HOOK_PATH) {
  const file = settingsFile(env);
  const s = readSettings(file);
  const cmd = hookCommand(hookPath);
  const mine = (g) => isPlaceGroup(g) && g.hooks[0].command === cmd;
  let changed = false;
  const next = {};
  for (const [ev, list] of Object.entries(s.data.hooks || {})) {
    const kept = list.filter((g) => !mine(g));
    if (kept.length !== list.length) changed = true;
    if (kept.length || list.length === kept.length) next[ev] = kept;
  }
  return { file, raw: s.raw, text: changed ? withHooks(s, next) : s.raw, changed };
}

function withHooks(s, next) {
  if (s.raw === null) return `{\n  "hooks": ${render(next, '  ')}\n}\n`;
  const { raw, comment, top, hm } = s;
  if (hm) return raw.slice(0, hm.valueStart) + render(next, indentAt(raw, hm.keyStart)) + raw.slice(hm.valueEnd);
  // No hooks yet.
  const last = top.members[top.members.length - 1];
  if (!last) {
    // No settings at all: first thing after `{`; whatever was inside (comments) stays after it.
    const inner = raw.slice(top.open + 1, top.close);
    return raw.slice(0, top.open + 1) + `\n  "hooks": ${render(next, '  ')}` + (inner === '' ? '\n' : '') + raw.slice(top.open + 1);
  }
  const indent = indentAt(raw, last.keyStart);
  // The comma right after the value; the new member after the rest of that line, so comments there
  // stay put. A line break inside a /* */ comment is not the end of the line (review 12-08).
  const lineEnd = (i) => raw[i] === '\n' && !comment[i];
  let eol = last.valueEnd;
  while (eol < raw.length && !lineEnd(eol) && (comment[eol] || /\s/.test(raw[eol]))) eol++;
  if (!lineEnd(eol)) eol = last.valueEnd; // something else on the line: put it right after the value
  const member = `\n${indent}"hooks": ${render(next, indent)}`;
  return raw.slice(0, last.valueEnd) + ',' + raw.slice(last.valueEnd, eol) + member + raw.slice(eol);
}

/**
 * {file, raw, before, after, text, changed} for 'install' or 'remove'. Reads only.
 * text is the whole new file; after is its data.
 */
export function plan(action, env = process.env, hookPath = HOOK_PATH) {
  const file = settingsFile(env);
  const s = readSettings(file);
  const before = s.data;
  const next = action === 'install' ? hooksWithPlace(before.hooks, hookPath) : hooksWithoutPlace(before.hooks);
  const unchanged = action === 'install' ? installedHere(before, hookPath) && JSON.stringify(next) === JSON.stringify(before.hooks) : !hasPlace(before);
  if (unchanged) return { file, raw: s.raw, before, after: before, text: s.raw, changed: false };
  const text = withHooks(s, next);
  const after = readSettings(file, text).data;
  return { file, raw: s.raw, before, after, text, changed: text !== s.raw };
}

/**
 * Write text to file: a temp file then rename, same mode as before. The first time place changes
 * an existing file, its original is kept next to it as settings.json.before-place.
 * expectRaw (from plan): the file must still be exactly that (null: still absent), checked again
 * right before the rename; otherwise nothing is written and ChangedMeanwhile is thrown.
 */
export function writeSettings(file, text, expectRaw) {
  const msg = `${file}이 그사이 바뀌었어요. 아무것도 바꾸지 않았어요. 다시 실행해 바뀐 내용으로 확인하세요.`;
  const changed = () => rawHooksFile(file) !== expectRaw;
  if (changed()) throw new ChangedMeanwhile(msg);
  mkdirSync(join(file, '..'), { recursive: true });
  let mode = 0o644;
  if (existsSync(file)) {
    mode = statSync(file).mode & 0o777;
    const backup = `${file}.before-place`;
    if (!existsSync(backup)) copyFileSync(file, backup);
  }
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, text, { mode });
  chmodSync(tmp, mode);
  if (changed()) {
    rmSync(tmp, { force: true });
    throw new ChangedMeanwhile(msg);
  }
  renameSync(tmp, file);
}
