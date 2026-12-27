// State of the /place skill (D-031, agent-skill.md#gate), all under ~/.place-agent (0700):
//   on/<sid>.json      this session is on the desk: {service, pid, at}. <sid> is the opaque session
//                      id (HMAC with the local key), never the agent's own session id.
//   seen/<sid>         touched by the skill's hook; /place uses it to see that the hooks run here.
//   queue/skill-<service>.jsonl   lines {session, event[, kind]} written by hooks and /place.
//   sender.pid         the background sender while it runs (created with O_EXCL: one at a time).
//   connect.json       a browser connect still waiting (device code), 0600, at most 10 minutes.
// Every function here is quick and never throws on a missing or unwritable folder: a hook must
// never disturb the agent session.
import { createHmac } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { appendFileSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync, openSync, closeSync, statSync, utimesSync, chmodSync } from 'node:fs';
import { join } from 'node:path';
import { homeDir, readKey } from './config.mjs';

export const SERVICES = ['claude', 'codex', 'gemini'];

export const paths = (env = process.env) => {
  const home = homeDir(env);
  return {
    home,
    app: join(home, 'app'),
    on: join(home, 'on'),
    seen: join(home, 'seen'),
    queue: join(home, 'queue'),
    pid: join(home, 'sender.pid'),
    connect: join(home, 'connect.json'),
  };
};

/** The opaque id of a session for this computer's key: same as the bridge hooks write. */
export function opaqueSession(key, service, sessionId) {
  return createHmac('sha256', key).update(`${service}:${sessionId}`).digest('base64url');
}

const dir = (d) => {
  mkdirSync(d, { recursive: true, mode: 0o700 });
  return d;
};

export function queueFile(service, env = process.env) {
  return join(paths(env).queue, `skill-${service}.jsonl`);
}

/** Append one queue line. Returns false if it could not be written. */
export function appendLine(service, line, env = process.env) {
  try {
    dir(paths(env).queue);
    appendFileSync(queueFile(service, env), JSON.stringify(line) + '\n', { mode: 0o600 });
    return true;
  } catch {
    return false;
  }
}

export function markerFile(sid, env = process.env) {
  return join(paths(env).on, `${sid}.json`);
}

export function readMarker(sid, env = process.env) {
  try {
    return JSON.parse(readFileSync(markerFile(sid, env), 'utf8'));
  } catch {
    return null;
  }
}

export function writeMarker(sid, data, env = process.env) {
  dir(paths(env).on);
  writeFileSync(markerFile(sid, env), JSON.stringify(data) + '\n', { mode: 0o600 });
}

export function removeMarker(sid, env = process.env) {
  try {
    rmSync(markerFile(sid, env), { force: true });
  } catch {}
}

/** [{sid, service, pid, at}] for every session that is on. */
export function listMarkers(env = process.env) {
  let names = [];
  try {
    names = readdirSync(paths(env).on);
  } catch {
    return [];
  }
  const out = [];
  for (const n of names) {
    if (!n.endsWith('.json')) continue;
    const sid = n.slice(0, -5);
    const m = readMarker(sid, env);
    if (m) out.push({ sid, ...m });
  }
  return out;
}

export function touchSeen(sid, env = process.env) {
  try {
    const f = join(dir(paths(env).seen), sid);
    const t = new Date();
    try {
      utimesSync(f, t, t);
    } catch {
      closeSync(openSync(f, 'a', 0o600));
    }
  } catch {}
}

/** Milliseconds since the skill's hook last ran in this session, or null if never. */
export function seenAgo(sid, now = Date.now(), env = process.env) {
  try {
    return now - statSync(join(paths(env).seen, sid)).mtimeMs;
  } catch {
    return null;
  }
}

export function alive(pid) {
  if (!Number.isInteger(pid) || pid <= 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
}

/** The running sender's pid, or null. */
export function senderPid(env = process.env) {
  try {
    const pid = Number(readFileSync(paths(env).pid, 'utf8').trim());
    return alive(pid) ? pid : null;
  } catch {
    return null;
  }
}

/** Take the sender lock for this process. False if another live sender has it. */
export function takeSenderLock(env = process.env) {
  const p = paths(env);
  dir(p.home);
  for (let i = 0; i < 2; i++) {
    try {
      const fd = openSync(p.pid, 'wx', 0o600);
      writeFileSync(fd, String(process.pid));
      closeSync(fd);
      return true;
    } catch (err) {
      if (err.code !== 'EEXIST') return false;
      if (senderPid(env) !== null) return false;
      rmSync(p.pid, { force: true }); // stale: its process is gone
    }
  }
  return false;
}

export function dropSenderLock(env = process.env) {
  try {
    if (Number(readFileSync(paths(env).pid, 'utf8').trim()) === process.pid) rmSync(paths(env).pid, { force: true });
  } catch {}
}

/** The local key (for opaque ids), or null before install. */
export function localKey(env = process.env) {
  return readKey(env);
}

export function ensureHomeMode(env = process.env) {
  try {
    chmodSync(paths(env).home, 0o700);
  } catch {}
}

/**
 * The nearest ancestor process (from `from` upward) whose command line has a word whose file name
 * is one of `names`: the Codex or Gemini CLI process a hook or a command runs under. Read with ps,
 * at most 20 levels; null when not found. Used only on the /place path, never in an off session.
 */
export function agentAncestor(names, from = process.ppid) {
  let pid = from;
  for (let i = 0; i < 20 && pid > 1; i++) {
    let line = '';
    try {
      line = execFileSync('ps', ['-o', 'ppid=,command=', '-p', String(pid)], { encoding: 'utf8', timeout: 1000 }).trim();
    } catch {
      return null;
    }
    const m = /^(\d+)\s+(.*)$/.exec(line);
    if (!m) return null;
    // The program itself, or the script a node runs (`node …/gemini`): never another argument.
    const base = (w = '') => w.replace(/^["']|["']$/g, '').split('/').pop();
    const words = m[2].split(/\s+/);
    const prog = base(words[0]);
    const script = words.slice(1).find((w) => !w.startsWith('-')); // node flags come first (Gemini relaunches itself so)
    if (names.includes(prog) || (/^node(\d+)?$/.test(prog) && names.includes(base(script)))) return pid;
    pid = Number(m[1]);
  }
  return null;
}

/** claims/<agent pid>.json: which session (opaque id) the Gemini process `pid` runs (written by its hook). */
export function writeClaim(pid, sid, at = Date.now(), env = process.env) {
  try {
    const d = join(paths(env).home, 'claims');
    mkdirSync(d, { recursive: true, mode: 0o700 });
    writeFileSync(join(d, `${pid}.json`), JSON.stringify({ sid, at }) + '\n', { mode: 0o600 });
    // claims of Gemini processes that are gone (closed without SessionEnd) go now
    for (const f of readdirSync(d)) {
      const p = Number(f.replace(/\.json$/, ''));
      if (f.endsWith('.json') && p !== pid && !alive(p)) rmSync(join(d, f), { force: true });
    }
  } catch {}
}

export function removeClaim(pid, env = process.env) {
  try {
    rmSync(join(paths(env).home, 'claims', `${pid}.json`), { force: true });
  } catch {}
}

export function readClaim(pid, env = process.env) {
  try {
    return JSON.parse(readFileSync(join(paths(env).home, 'claims', `${pid}.json`), 'utf8'));
  } catch {
    return null;
  }
}
