// Sends the local queue to place (POST /api/agent/events), L-021.
// - Reads queue lines in order; keeps, per session, only the latest state still to send.
// - `end` goes first and replaces anything older for that session, so a slow server never
//   delays a leave behind stale states.
// - `tool_done` (PostToolUse) is sent as `tool` only when the session was last `wait`.
// - One request at a time, short timeout, redirects not followed, token only in Authorization.
// - Failed sends are retried with backoff; 4xx (except 429) drops that state. Nothing is logged.
import { readFileSync, statSync } from 'node:fs';
import { postJson } from './post.mjs';

export const SEND_TIMEOUT_MS = 2000;
const RETRY_MS = [500, 1000, 2000, 5000];

/** Tool kinds the server knows (D-017); anything else is sent as `other`. */
const KINDS = new Set(['read', 'search', 'edit', 'run', 'web', 'delegate', 'other']);

/** service (D-030): which agent this runner shows: 'claude', 'codex' or 'gemini'. */
export function createSender({ origin, token, queuePath, service = 'claude', post = postJson, now = Date.now }) {
  const endpoint = new URL('/api/agent/events', origin).href;
  let offset = 0;
  let carry = '';
  /** session -> pending event (latest wins; end sticks) */
  const pending = new Map();
  /** session -> last state the server accepted */
  const lastSent = new Map();
  const seen = new Set();
  const ended = new Set();
  let busy = false;
  let retryAt = 0;
  let failures = 0;
  const stats = { sent: 0, failed: 0, last: null };

  // A tool state carries its kind: internally `tool:<kind>`, so a new kind is a new state to send
  // and older ones merge away like any other state. On the wire it is {event: 'tool', kind}.
  function enqueue(session, event, kind) {
    if (typeof session !== 'string' || typeof event !== 'string') return;
    seen.add(session);
    if (event === 'end') ended.add(session);
    else ended.delete(session);
    if (event === 'tool_done') {
      // Only a session that is waiting (or about to be) needs to go back to working.
      const latest = pending.get(session) ?? lastSent.get(session);
      if (latest !== 'wait') return;
      event = 'tool';
    }
    if (event === 'tool') event = `tool:${KINDS.has(kind) ? kind : 'other'}`;
    if (pending.get(session) === 'end' && event !== 'start') return; // nothing after an end but a new start
    pending.set(session, event);
  }

  /** Read new complete lines from the queue file. */
  function readQueue() {
    let size;
    try {
      size = statSync(queuePath).size;
    } catch {
      return;
    }
    if (size <= offset) return;
    const buf = readFileSync(queuePath);
    const text = carry + buf.subarray(offset).toString('utf8');
    offset = buf.length;
    const lines = text.split('\n');
    carry = lines.pop();
    for (const line of lines) {
      if (!line) continue;
      try {
        const { session, event, kind } = JSON.parse(line);
        enqueue(session, event, kind);
      } catch {
        // skip a broken line
      }
    }
  }

  /** Next to send: any end first, then the oldest-touched session. */
  function pick() {
    for (const [s, e] of pending) if (e === 'end') return [s, e];
    return pending.entries().next().value;
  }

  async function sendOne(session, state) {
    // service (D-030, bridge 0.1.3): every signal says which agent it is.
    const body = state.startsWith('tool:') ? { session, event: 'tool', kind: state.slice(5), service } : { session, event: state, service };
    const status = await post(endpoint, { Authorization: `Bearer ${token}` }, body, SEND_TIMEOUT_MS);
    stats.last = status;
    return status;
  }

  /** Send whatever is pending, one at a time. Returns when nothing is left or a send failed. */
  async function flush() {
    if (busy) return;
    busy = true;
    try {
      readQueue();
      while (pending.size && now() >= retryAt) {
        const [session, event] = pick();
        const status = await sendOne(session, event);
        if (status === 204) {
          stats.sent++;
          failures = 0;
          if (pending.get(session) === event) pending.delete(session);
          lastSent.set(session, event);
          if (event === 'end') lastSent.delete(session);
        } else if (status !== null && status >= 400 && status < 500 && status !== 429) {
          // Bad token (401) or bad request: retrying will not help; drop this state.
          stats.failed++;
          if (pending.get(session) === event) pending.delete(session);
        } else {
          // Network error, timeout, redirect, 429 or 5xx: keep it (a newer state may replace it).
          stats.failed++;
          retryAt = now() + RETRY_MS[Math.min(failures, RETRY_MS.length - 1)];
          failures++;
          break;
        }
        readQueue();
      }
    } finally {
      busy = false;
    }
  }

  /**
   * After Claude Code or Codex exits: make sure every session we saw gets an `end` (SessionEnd does not
   * run on a crash), then try to send everything until the deadline.
   */
  async function finish(deadlineMs = 3000) {
    readQueue();
    for (const s of seen) if (!ended.has(s)) enqueue(s, 'end');
    const stop = now() + deadlineMs;
    retryAt = 0;
    while (pending.size && now() < stop) {
      await flush();
      if (pending.size) await new Promise((r) => setTimeout(r, Math.max(10, Math.min(retryAt, stop) - now())));
    }
    return { left: pending.size, ...stats };
  }

  return { flush, finish, readQueue, pending, stats };
}
