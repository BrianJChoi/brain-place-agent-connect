// Where place-agent keeps its things, and which place it talks to (D-032).
// ~/.place-agent/ (0700): config.json (0600) {token, key, origin}; queue/ for per-run queue files.
// A token is kept with the address that approved it and is sent nowhere else. With no saved
// connection, a new one goes to the default: the ZIP's place.json when there is one (the server that
// served the ZIP), else https://place.braintrinity.com; `connect <address>` picks another (only while
// not connected). PLACE_AGENT_HOME moves the folder.
import { readFileSync, writeFileSync, mkdirSync, chmodSync, rmSync, existsSync, renameSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes, createHash } from 'node:crypto';

export const PACKAGE_DIR = join(dirname(fileURLToPath(import.meta.url)), '..');
export const TOKEN_RE = /^plc_[A-Za-z0-9_-]{43}$/;

export function homeDir(env = process.env) {
  return env.PLACE_AGENT_HOME || join(homedir(), '.place-agent');
}

export const DEFAULT_ORIGIN = 'https://place.braintrinity.com';

/**
 * A place address as typed: its origin when it is https, or http on this computer only (loopback).
 * Anything else (a path, credentials, another scheme) throws a plain message.
 */
export function checkOrigin(text) {
  let u;
  try {
    u = new URL(String(text));
  } catch {
    throw new Error(`place 주소가 아니에요: ${String(text).slice(0, 80)} (예: https://place.braintrinity.com)`);
  }
  if (u.username || u.password) throw new Error('place 주소에 사용자 이름이나 비밀번호를 넣지 마세요.');
  const loopback = ['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname);
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && loopback)) throw new Error(`place 주소는 https여야 해요(http는 이 컴퓨터 주소만): ${u.origin}`);
  return u.origin;
}

// An address as the skills may pass it to the place command (review 12-10): https://, or http:// on
// this computer, then only letters, digits and . - : / [ ] (no quote, space, $, ` or ; for a shell).
const ADDR = String.raw`(?:https://[A-Za-z0-9.-]+|http://(?:127\.0\.0\.1|localhost|\[::1\]))(?::[0-9]{1,5})?/?`;
export const ADDRESS_RE = new RegExp(`^${ADDR}$`);

/**
 * Whether a shell command that runs the place script is one of its fixed forms, and nothing more:
 * node "<script>" [off | status | disconnect | connect '<address>']. `script` is the path exactly as
 * the skill text writes it (in double quotes; it holds no ", $, ` or \).
 */
export function placeCommandOk(command, script) {
  if (/["$`\\]/.test(script)) return false;
  const head = `node ${JSON.stringify(script)}`;
  const c = String(command).trim();
  if (c === head) return true;
  if (!c.startsWith(head + ' ')) return false;
  const rest = c.slice(head.length + 1);
  return ['off', 'status', 'disconnect', 'todo'].includes(rest) || new RegExp(`^connect (?:'${ADDR}'|${ADDR})$`).test(rest);
}

/** The address in a folder's place.json (a ZIP package or its installed app copy), or null. */
function placeJsonOrigin(dir) {
  try {
    return checkOrigin(JSON.parse(readFileSync(join(dir, 'place.json'), 'utf8')).origin);
  } catch {
    return null;
  }
}

/** Where a new connection goes when no address is given: the ZIP's server, else brain_place. */
export function defaultOrigin(env = process.env) {
  return placeJsonOrigin(PACKAGE_DIR) || placeJsonOrigin(join(homeDir(env), 'app')) || DEFAULT_ORIGIN;
}

export const UNKNOWN_ORIGIN = '이 컴퓨터의 연결은 0.2.0 전에 저장돼서 어느 brain_place의 것인지 확인할 수 없어요. 그 연결은 쓰지 않아요(아무 데도 보내지 않았어요). 에이전트에서 /place(Codex는 $place)를 부르면 브라우저에서 다시 허용받아 연결해요.';

/**
 * For messages only: the saved connection's address, else where a new one would go. Nothing is sent
 * with it: a request takes origin and token from one readConfig (review 12-10). Unknown -> throws.
 * A connection saved before 0.2.0 ({token, key}, no origin) has no address bound to its token, and
 * none is guessed from a place.json (review 12-10): it is never sent; /place sets it aside and asks
 * for a new approval in the browser.
 */
export function placeOrigin(env = process.env) {
  const c = readConfig(env);
  if (!c) return defaultOrigin(env);
  if (!c.origin) throw new Error(UNKNOWN_ORIGIN);
  return c.origin;
}

/** This code's version (package.json; the ZIP's place.json says the same). */
export function packageVersion() {
  for (const f of ['package.json', 'place.json']) {
    try {
      const v = JSON.parse(readFileSync(join(PACKAGE_DIR, f), 'utf8')).version;
      if (typeof v === 'string' && v) return v;
    } catch {}
  }
  return 'dev';
}

function ensureHome(env) {
  const dir = homeDir(env);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  return dir;
}

/**
 * Run fn (synchronous, short) holding the connection lock shared by every process on this
 * computer: the folder ~/.place-agent/connect.lock with an `owner` file ("<pid> <random>"). The
 * /place connect flow checks and writes connect.json and config.json under it, and disconnect
 * removes them under it, so a disconnect is either fully before or fully after each step
 * (review 12-08). Never held across a network wait.
 * - Taken atomically with its owner: a prepared folder is renamed onto connect.lock, which fails
 *   while another (never empty) lock is there.
 * - Taken over only when its owner's process is gone, never for age: a live owner, however slow,
 *   keeps it, and a waiter gives up after 5 s with a message. Taking over goes through a one-time
 *   ticket per dead owner, so two processes that both saw it dead cannot both remove a lock.
 * - Let go only by its owner: removed only while its owner file is still ours.
 */
export function withConnectLock(fn, env = process.env) {
  const dir = ensureHome(env);
  const lock = join(dir, 'connect.lock');
  const me = `${process.pid} ${randomBytes(9).toString('base64url')}`;
  const ownerOf = (d) => {
    try {
      return readFileSync(join(d, 'owner'), 'utf8');
    } catch {
      return null;
    }
  };
  ownerOf.file = (f) => {
    try {
      return readFileSync(f, 'utf8');
    } catch {
      return null;
    }
  };
  const dead = (owner) => {
    const pid = Number(String(owner).split(' ')[0]);
    if (!Number.isInteger(pid) || pid <= 1) return false; // unreadable: not known to be dead
    try {
      process.kill(pid, 0);
      return false;
    } catch (err) {
      return err.code === 'ESRCH';
    }
  };
  const deadline = Date.now() + 5000;
  for (;;) {
    const tmp = `${lock}.new-${randomBytes(6).toString('hex')}`;
    mkdirSync(tmp, { mode: 0o700 });
    writeFileSync(join(tmp, 'owner'), me, { mode: 0o600 });
    try {
      renameSync(tmp, lock);
      break;
    } catch (err) {
      rmSync(tmp, { recursive: true, force: true });
      if (!['ENOTEMPTY', 'EEXIST', 'EISDIR'].includes(err.code)) throw err;
    }
    const owner = ownerOf(lock);
    let stuck = false;
    if (owner !== null && dead(owner)) {
      testPause('reclaim-seen', env);
      // Take over a dead owner's lock with a one-time ticket per owner (exclusive create, holding
      // the taker's "<pid> <random>"): only the ticket's holder may remove that owner's lock, and
      // only after seeing it is still that owner's. A process that saw an older owner never empties
      // the path under a newer one (review 12-08). Tickets stay (one tiny file per crash).
      const ticket = join(dir, `connect.lock.reclaimed-${owner.split(' ')[1] || 'x'}`);
      let mine = false;
      try {
        writeFileSync(ticket, me, { flag: 'wx', mode: 0o600 });
        mine = true;
      } catch {}
      if (mine) {
        if (ownerOf(lock) === owner) {
          testPause('reclaim-remove', env);
          rmSync(lock, { recursive: true, force: true });
        }
        continue;
      }
      // Someone else holds the ticket: wait for them like for any owner. If they died holding it,
      // nobody may take this lock over any more: say so plainly (below) instead of guessing.
      const holder = ownerOf.file(ticket);
      stuck = holder !== null && dead(holder) && ownerOf(lock) === owner;
    }
    if (stuck) throw new Error(`연결 잠금이 남았어요(잠금을 풀던 place-agent가 도중에 끝났어요). 다른 place-agent 창이 없다면 ${lock} 폴더를 지운 뒤 다시 해 보세요.`);
    if (Date.now() > deadline) throw new Error('다른 place-agent가 연결 정보를 바꾸는 중이에요. 잠시 뒤 다시 해 보세요.');
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
  }
  try {
    return fn();
  } finally {
    if (ownerOf(lock) === me) rmSync(lock, { recursive: true, force: true });
  }
}

/**
 * A named point the tests can stop at (tests/agent/pause.mjs, loaded with node --import, sets the
 * hook). Without that preload it does nothing: no variable or flag here changes what the code does.
 */
export function testPause(point, env = process.env) {
  globalThis[Symbol.for('place.testPause')]?.(point, env);
}

/**
 * The saved connection {token, key, origin} in one read, or null. Reads only. origin null = not known
 * (saved before 0.2.0): that token is never sent. Whatever sends uses
 * the origin and token of the same call, never of two.
 */
export function readConfig(env = process.env) {
  let c;
  try {
    c = JSON.parse(readFileSync(join(homeDir(env), 'config.json'), 'utf8'));
  } catch {
    return null;
  }
  if (!c || !TOKEN_RE.test(c.token) || typeof c.key !== 'string') return null;
  let origin = null;
  try {
    if (c.origin) origin = checkOrigin(c.origin);
  } catch {}
  return { token: c.token, key: c.key, origin };
}

/** The key file: the session key before there is a token (the /place skill needs it at once). */
function readKeyFile(env) {
  try {
    const k = readFileSync(join(homeDir(env), 'key'), 'utf8').trim();
    return k.length >= 32 ? k : null;
  } catch {
    return null;
  }
}

/** The key for opaque session ids: the config's, else the key file's, else null. */
export function readKey(env = process.env) {
  return readConfig(env)?.key || readKeyFile(env);
}

/**
 * The key, always also in the key file (0600): the /place skill's hook needs it in a session that
 * starts before a token is saved and after a disconnect (review 12-08). Made when there is none.
 */
export function ensureKey(env = process.env) {
  const file0 = readKeyFile(env);
  if (file0) return file0;
  const dir = ensureHome(env);
  const key = readConfig(env)?.key || randomBytes(32).toString('base64url');
  const file = join(dir, 'key');
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, key + '\n', { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, file);
  return key;
}

/** Save the token with the address that approved it (0600, temp file first). Keeps the session key. */
export function saveToken(token, origin, env = process.env) {
  origin = checkOrigin(origin);
  const dir = ensureHome(env);
  const key = readKey(env) || randomBytes(32).toString('base64url');
  const file = join(dir, 'config.json');
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify({ token, key, origin }) + '\n', { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, file);
  rmSync(join(dir, 'token-refused'), { force: true });
  rmSync(join(dir, 'forgotten'), { force: true });
}

/**
 * Which connection something belongs to (address and token; the same address with another account
 * is another token), as a short hash kept only on this computer: on-markers and queue lines carry it
 * so the sender never sends one connection's sessions with another (review 12-10).
 */
export const connTag = (c) => (c && c.origin && c.token ? createHash('sha256').update(`${c.origin}\n${c.token}`).digest('base64url').slice(0, 16) : null);

const tokenTag = (token) => createHash('sha256').update(token).digest('base64url').slice(0, 16);

/**
 * Forget a token place refused (401/403), and only that one: under the lock, and only if it is still
 * the saved token (a fresh connect from another window stays). The key, the skill and which sessions
 * are on stay, so the next connect picks them up.
 */
export function forgetToken(token, env = process.env) {
  const dir = homeDir(env);
  return withConnectLock(() => {
    if (readConfig(env)?.token !== token) return false;
    rmSync(join(dir, 'config.json'), { force: true });
    rmSync(join(dir, 'token-refused'), { force: true });
    // Note which token this was: only the /place that forgot it connects again; a disconnect
    // meanwhile removes the note (review 12-08).
    writeFileSync(join(dir, 'forgotten'), tokenTag(token) + '\n', { mode: 0o600 });
    return true;
  }, env);
}

/** True when `token` is the one forgetToken put aside last, and no disconnect came after it. */
export function forgottenIs(token, env = process.env) {
  try {
    return readFileSync(join(homeDir(env), 'forgotten'), 'utf8').trim() === tokenTag(token);
  } catch {
    return false;
  }
}

/** The sender got a 401/403 for this token: leave a note for /place and status (no token in it). */
export function markRefused(token, env = process.env) {
  try {
    writeFileSync(join(homeDir(env), 'token-refused'), tokenTag(token) + '\n', { mode: 0o600 });
  } catch {}
}

/** True when the saved token is the one a sender saw refused. */
export function refusedNoted(env = process.env) {
  const c = readConfig(env);
  if (!c) return false;
  try {
    return readFileSync(join(homeDir(env), 'token-refused'), 'utf8').trim() === tokenTag(c.token);
  } catch {
    return false;
  }
}

/**
 * Forget this computer's connection: the token, a connect still waiting (so its late answer is not
 * saved, review 12-08) and what the bridge and the /place skill keep. When the skill is installed
 * (app/), its code and the local key stay, so the next /place can connect again at once: the key
 * only makes session ids opaque and is never sent.
 */
export function removeAll(env = process.env) {
  const dir = homeDir(env);
  if (!existsSync(dir)) return false;
  const had = withConnectLock(() => {
    const was = existsSync(join(dir, 'config.json'));
    for (const name of ['config.json', 'connect.json', 'sender.pid', 'queue', 'on', 'seen', 'token-refused', 'forgotten', 'claims'])
      rmSync(join(dir, name), { recursive: true, force: true });
    return was;
  }, env);
  if (!existsSync(join(dir, 'app'))) rmSync(dir, { recursive: true, force: true });
  return had;
}

/** A new, empty queue file for one Claude Code run. */
export function newQueueFile(env = process.env) {
  const dir = join(ensureHome(env), 'queue');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = join(dir, `${process.pid}-${randomBytes(6).toString('hex')}.jsonl`);
  writeFileSync(file, '', { mode: 0o600 });
  return file;
}
