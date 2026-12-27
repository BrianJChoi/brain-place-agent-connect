// The /place skill's background sender (D-031, agent-skill.md#gate). Started by /place or by the
// skill's hook when none runs; one at a time (sender.pid, O_EXCL). It:
// - takes the lines the hooks queued (queue/skill-<service>.jsonl, renamed away before reading, so
//   hooks always append to a fresh file) and sends them like the runner does (latest state per
//   session, `end` first, retries; lib/sender.mjs);
// - watches the agent process of every session that is on: when it is gone (exit, Ctrl-C, a closed
//   window, a crash: Claude Code's skill hooks get no SessionEnd then), it queues `end` and takes
//   the session off;
// - ends by itself when no session is on and nothing is left to send.
// Nothing is printed or logged. The token is read from config.json and sent only as Authorization.
import { readFileSync, renameSync, appendFileSync, rmSync, readdirSync, writeFileSync, statSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { readConfig, markRefused, connTag, testPause } from '../lib/config.mjs';
import { createSender } from '../lib/sender.mjs';
import { paths, queueFile, listMarkers, removeMarker, appendLine, alive, removeClaim, takeSenderLock, dropSenderLock, SERVICES } from '../lib/skill-state.mjs';

const TICK_MS = 200;
const QUIET_MS = 2000;

export async function runSender({ env = process.env, now = Date.now, tick = TICK_MS, quiet = QUIET_MS, post } = {}) {
  if (!takeSenderLock(env)) return 'busy';
  const p = paths(env);
  // token and address from one read, and only together (review 12-10); unknown address -> no sender
  const c0 = readConfig(env);
  let token = c0?.token ?? null;
  let origin = c0?.origin ?? null;
  const inflight = (svc) => join(p.queue, `inflight-${svc}-${process.pid}.jsonl`);
  let senders = {};
  const makeSenders = () => {
    senders = {};
    if (token && origin) for (const svc of SERVICES) senders[svc] = createSender({ origin, token, queuePath: inflight(svc), service: svc, ...(post ? { post } : {}) });
  };
  mkdirSync(p.queue, { recursive: true, mode: 0o700 }); // hooks normally made it; not when started first
  for (const svc of SERVICES) writeFileSync(inflight(svc), '', { mode: 0o600 });
  makeSenders();
  /**
   * The saved token changed (/place connected again after place dropped the old one): send with the
   * new one. A new sender reads this run's files from the start, so each session's latest state is
   * sent again and the sessions that are on show again at once.
   */
  function followToken() {
    const c = readConfig(env);
    const t = c?.token ?? null;
    const o = c?.origin ?? null;
    if (t === token && o === origin) return;
    token = t;
    origin = o; // a token goes only to its own address (D-032)
    // What was taken for the old connection is never sent with the new one (review 12-10): its
    // files start empty, and sessions switched on with the new one are shown by their own start.
    for (const svc of SERVICES) writeFileSync(inflight(svc), '', { mode: 0o600 });
    makeSenders();
  }
  /** place refused the token (deleted in "에이전트 연결", or the account is no longer approved): leave a note. */
  let noted = null;
  function noteRefused() {
    if (!token || noted === token) return;
    if (Object.values(senders).some((x) => x.stats.last === 401 || x.stats.last === 403)) {
      markRefused(token, env);
      noted = token;
    }
  }

  /**
   * Move what hooks queued into this sender's own files. Returns the number of bytes taken. The
   * connection is read after the files are taken (review 12-10): a line is written only after the
   * connection it belongs to was saved, so this read knows every connection a taken line can carry.
   * Lines of other (older) connections are dropped; nothing of the current one is.
   */
  function claim() {
    let taken = 0;
    const mine = {};
    for (const svc of SERVICES) {
      const shared = queueFile(svc, env);
      const f = `${shared}.${process.pid}.claim`;
      try {
        renameSync(shared, f);
        mine[svc] = f;
      } catch {}
    }
    if (!Object.keys(mine).length) return 0;
    followToken();
    const conn = connTag({ origin, token });
    for (const [svc, f] of Object.entries(mine)) {
      try {
        const text = readFileSync(f, 'utf8');
        taken += text.length;
        const keep = text
          .split('\n')
          .filter((l) => {
            try {
              return l && conn && JSON.parse(l).conn === conn;
            } catch {
              return false;
            }
          })
          .map((l) => l + '\n')
          .join('');
        if (senders[svc] && keep) appendFileSync(inflight(svc), keep, { mode: 0o600 });
      } catch {}
      rmSync(f, { force: true });
    }
    return taken;
  }

  /** Sessions whose agent process is gone: `end`, and off. */
  function reap() {
    for (const m of listMarkers(env)) {
      if (alive(m.pid)) continue;
      appendLine(SERVICES.includes(m.service) ? m.service : 'claude', { session: m.sid, event: 'end', conn: m.conn ?? null }, env);
      removeMarker(m.sid, env);
      if (m.service === 'gemini') removeClaim(m.pid, env); // its Gemini is gone
    }
  }

  const pendingCount = () => Object.values(senders).reduce((n, s) => n + s.pending.size, 0);
  let lastActivity = now();
  let lastReap = 0;
  try {
    for (;;) {
      if (now() - lastReap >= 1000) {
        reap();
        lastReap = now();
      }
      followToken();
      testPause('sender-before-claim', env); // tests only (tests/agent/pause.mjs); nothing otherwise
      if (claim() > 0) lastActivity = now();
      for (const s of Object.values(senders)) await s.flush();
      noteRefused();
      const idle = listMarkers(env).length === 0 && pendingCount() === 0 && now() - lastActivity >= quiet;
      if (idle) {
        // Let go first, then look once more: a hook that found no sender starts a new one.
        dropSenderLock(env);
        reap();
        const late = claim();
        for (const s of Object.values(senders)) await s.flush();
        if (late === 0 && listMarkers(env).length === 0 && pendingCount() === 0) break;
        if (!takeSenderLock(env)) {
          // Another sender took over: hand what is left back to the shared queue for it.
          for (const svc of SERVICES) {
            try {
              const rest = readFileSync(inflight(svc), 'utf8');
              if (rest) appendFileSync(queueFile(svc, env), rest, { mode: 0o600 });
            } catch {}
          }
          break;
        }
        lastActivity = now();
      }
      await new Promise((r) => setTimeout(r, tick));
    }
  } finally {
    for (const s of Object.values(senders)) if (s.pending.size) await s.finish(2000);
    for (const svc of SERVICES) rmSync(inflight(svc), { force: true });
    dropSenderLock(env);
  }
  return 'done';
}

/** "The hooks ran here" notes of sessions not seen for 7 days. */
export function pruneSeen(env = process.env, now = Date.now()) {
  const d = paths(env).seen;
  let names = [];
  try {
    names = readdirSync(d);
  } catch {
    return;
  }
  for (const n of names) {
    try {
      if (now - statSync(join(d, n)).mtimeMs > 7 * 24 * 3600 * 1000) rmSync(join(d, n), { force: true });
    } catch {}
  }
}

/** Leftovers of a sender that died (kill -9): its own files are handed back to the shared queue. */
export function adoptOrphans(env = process.env) {
  const p = paths(env);
  let names = [];
  try {
    names = readdirSync(p.queue);
  } catch {
    return;
  }
  for (const n of names) {
    const m = /^inflight-(\w+)-(\d+)\.jsonl$/.exec(n) || /^skill-(\w+)\.jsonl\.(\d+)\.claim$/.exec(n);
    if (!m || alive(Number(m[2])) || !SERVICES.includes(m[1])) continue;
    try {
      const text = readFileSync(join(p.queue, n), 'utf8');
      if (text) appendFileSync(queueFile(m[1], env), text, { mode: 0o600 });
    } catch {}
    rmSync(join(p.queue, n), { force: true });
  }
}

if (process.argv[1]?.endsWith('/skill-sender.mjs')) {
  process.on('SIGHUP', () => {});
  adoptOrphans();
  pruneSeen();
  runSender().catch(() => {}).finally(() => process.exit(0));
}
