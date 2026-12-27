// What /place runs (D-031, agent-skill.md#use). The agent only runs this and relays what it prints.
//   place.mjs [on]       put this session on the desk; connect first if this computer is not connected
//   place.mjs off        take this session off the desk
//   place.mjs status     connected? this session on?
//   place.mjs connect <address>  connect this computer to that brain_place (only while not connected), then on
//   place.mjs disconnect forget the token on this computer (every session leaves)
// The token is never printed: it is kept in ~/.place-agent/config.json (0600) only. Nothing about
// the conversation is read or sent: only which session this is, from the agent's environment.
import { spawn } from 'node:child_process';
import { readFileSync, writeFileSync, rmSync, chmodSync, existsSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { defaultOrigin, checkOrigin, ADDRESS_RE, UNKNOWN_ORIGIN, connTag, readConfig, saveToken, removeAll, ensureKey, packageVersion, withConnectLock, testPause, forgetToken, refusedNoted, forgottenIs, PACKAGE_DIR } from '../lib/config.mjs';
import { postJson, postForJson } from '../lib/post.mjs';
import { paths, opaqueSession, readMarker, writeMarker, removeMarker, listMarkers, appendLine, seenAgo, alive, agentAncestor, readClaim } from '../lib/skill-state.mjs';
import { ensureSender, CODEX_NAMES, GEMINI_NAMES } from './skill-hook.mjs';

/**
 * Lowest Claude Code this works with (agent/README.md): hooks in skill frontmatter came in 2.1.0,
 * CLAUDE_CODE_SESSION_ID in the Bash tool's environment in 2.1.132 (Claude Code CHANGELOG).
 */
export const MIN_CLAUDE = '2.1.132';
const OLD_CLAUDE = OLD_CLAUDE_TEXT();
const POLL_BUDGET_MS = 100_000; // stay well inside the agent's two-minute command limit
/**
 * How long ago the hook may have seen this very command. Claude Code runs it without asking
 * (allowed-tools); Codex asks to run it outside the sandbox and Gemini asks before a shell command,
 * and their hooks fire before that question: a person may take a while to answer.
 */
const SEEN_WINDOW = { claude: 60_000, codex: 600_000, gemini: 600_000 };
const NO_ZONE = '이 계정에는 구역(책상)이 없어서 에이전트를 올릴 수 없어요. 구역이 있는 계정으로 연결하세요(/place disconnect 뒤 /place, 브라우저에서 그 계정으로 허용).';
const AGAIN = '/clear나 /resume 뒤에는 새 세션이 되니 /place를 다시 부르세요.';
/** Per agent: the label of a browser connect, how /place is called, what starts a new session, and why the hooks may not have run. */
/**
 * How the person calls this skill in Claude Code: /brain-place:place when this code is the
 * brain-place plugin (the plugin's name comes first), /place when installed by place-agent skill install.
 */
export function claudeCommand(dir = PACKAGE_DIR) {
  try {
    return JSON.parse(readFileSync(join(dir, '..', '.claude-plugin', 'plugin.json'), 'utf8')).name === 'brain-place' ? '/brain-place:place' : '/place';
  } catch {
    return '/place';
  }
}
const AGENT = {
  claude: { label: 'Claude Code', cmd: claudeCommand(), again: AGAIN, noHook: OLD_CLAUDE_TEXT() },
  codex: {
    label: 'Codex',
    cmd: '$place',
    again: '/new나 /resume 뒤에는 새 세션이 되니 $place를 다시 부르세요.',
    noHook: 'Codex의 place 훅이 이 명령을 보지 못했어요. place-agent skill install codex 뒤 Codex를 새로 열고, /hooks에서 place 훅을 검토해 신뢰하세요(훅이 바뀌면 다시 물어요). (책상에 올리지 않았어요.)',
  },
  gemini: {
    label: 'Gemini CLI',
    cmd: '/place',
    again: '/clear나 /chat resume 뒤에는 새 세션이 되니 /place를 다시 부르세요.',
    noHook: 'Gemini CLI의 place 훅이 이 명령을 보지 못했어요. place-agent skill install gemini 뒤 Gemini를 새로 여세요. (책상에 올리지 않았어요.)',
  },
};
/** The command as the person calls it in this agent (for messages before the session is known). */
function agentCmd(env) {
  if (env.CODEX_SESSION_ID || env.CODEX_THREAD_ID) return '$place';
  if (env.GEMINI_CLI === '1') return '/place';
  return AGENT.claude.cmd;
}

function OLD_CLAUDE_TEXT() {
  return `이 Claude Code에서는 /place가 돌 수 없어요. Claude Code ${MIN_CLAUDE} 이상이 필요해요. claude update로 올린 뒤 새 세션에서 /place를 다시 부르세요. (책상에 올리지 않았어요.)`;
}

/**
 * Which agent session runs this script: {service, id | sid, pid}, {runner: true}, {unknown: service}
 * or null. pid is the agent's process (the sender ends the session when it is gone).
 * - Claude Code: CLAUDE_CODE_SESSION_ID (2.1.132+), CLAUDE_PID.
 * - Codex: CODEX_SESSION_ID / CODEX_THREAD_ID (same as the hooks' session_id, seen in 0.174.0);
 *   the nearest `codex` process above.
 * - Gemini CLI gives commands no session id (0.66: GEMINI_CLI=1 only). Its BeforeTool hook, seeing
 *   this very call, wrote which session the nearest `gemini` process above runs (claims/<pid>.json,
 *   at most 60 s old). No claim, no session: never a guess (another Gemini could be switched on).
 */
export function currentSession(env = process.env, now = Date.now()) {
  if (env.PLACE_AGENT_QUEUE) return { runner: true };
  if (env.CLAUDE_CODE_SESSION_ID) {
    const pid = Number(env.CLAUDE_PID);
    return { service: 'claude', id: env.CLAUDE_CODE_SESSION_ID, pid: alive(pid) ? pid : process.ppid };
  }
  const codexId = env.CODEX_SESSION_ID || env.CODEX_THREAD_ID;
  if (codexId) {
    const pid = agentAncestor(CODEX_NAMES);
    return pid ? { service: 'codex', id: codexId, pid } : { unknown: 'codex' };
  }
  if (env.GEMINI_CLI === '1') {
    const pid = agentAncestor(GEMINI_NAMES);
    const claim = pid ? readClaim(pid, env) : null;
    if (!claim || typeof claim.sid !== 'string' || !(now - claim.at < SEEN_WINDOW.gemini)) return { unknown: 'gemini' };
    return { service: 'gemini', sid: claim.sid, pid };
  }
  return null;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** PLACE_NO_BROWSER=1: only print the address (a computer reached over ssh, or tests). */
function openBrowser(url, env) {
  if (env.PLACE_NO_BROWSER === '1') return;
  const cmd = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'explorer' : 'xdg-open';
  try {
    const c = spawn(cmd, [url], { detached: true, stdio: 'ignore' });
    c.on('error', () => {});
    c.unref();
  } catch {}
}

/**
 * Connect this computer through the browser (agent-skill #connect). Returns true when a token is
 * saved; otherwise prints what to do and returns false. A request still waiting is picked up again.
 *
 * Every attempt has an id, written to connect.json before the first request. /place disconnect
 * (any session) removes connect.json, which cancels the attempt: after /start, on each poll, and
 * around saving the token, the attempt goes on only while connect.json still carries its id
 * (review 12-08). An attempt that is no longer current never removes a newer attempt's file or token.
 */
export async function connectFlow(origin, label, { env = process.env, out, now = Date.now, budget = POLL_BUDGET_MS, allowed = () => true } = {}) {
  const p = paths(env);
  const read = () => {
    try {
      return JSON.parse(readFileSync(p.connect, 'utf8'));
    } catch {
      return null;
    }
  };
  const write = (req) => {
    writeFileSync(p.connect, JSON.stringify(req) + '\n', { mode: 0o600 });
    chmodSync(p.connect, 0o600);
  };
  const current = (id) => read()?.attempt === id;
  // Each step below that looks at connect.json and then changes something runs under the lock
  // that disconnect also takes: the attempt is current for the whole step, or the step does nothing.
  const locked = (fn) => withConnectLock(fn, env);
  const dropIfMine = (id) => locked(() => current(id) && rmSync(p.connect, { force: true }));

  ensureKey(env);
  let req;
  const begun = locked(() => {
    if (!allowed()) return 'gone';
    req = read();
    if (req && !(req.expiresAt > now())) req = null;
    if (req && req.origin !== origin) req = null; // a wait for another address: this one starts afresh
    if (req && !req.device_code) {
      if (now() - (req.at || 0) < 15_000) return 'busy'; // another session is starting one now
      req = null;
    }
    if (req) return 'resume';
    req = { attempt: randomBytes(12).toString('base64url'), origin, at: now(), expiresAt: now() + 60_000 };
    write(req);
    return 'new';
  });
  if (begun === 'gone') {
    out('그사이 이 컴퓨터의 연결을 해제했어요(/place disconnect). 다시 연결하지 않았어요. 연결하려면 /place를 다시 부르세요.');
    return false;
  }
  if (begun === 'busy') {
    out('다른 세션에서 연결을 시작하고 있어요. 잠시 뒤 /place를 다시 부르세요.');
    return false;
  }
  const id = req.attempt;
  if (begun === 'new') {
    const r = await postForJson(new URL('/api/agent/connect/start', origin).href, { label }, 5000);
    if (r.status !== 201 || !r.json?.device_code) {
      dropIfMine(id);
      out(r.status === 429 ? 'brain_place가 잠시 쉬래요(요청이 많아요). 1분쯤 뒤 /place를 다시 부르세요.' : r.status === null ? `brain_place에 닿지 않아요(${origin}). 인터넷 연결을 확인하고 다시 해 보세요.` : `연결을 시작하지 못했어요(${r.status}). 잠시 뒤 다시 해 보세요.`);
      return false;
    }
    // The page opened is always on the address being connected (D-032): built here from that address
    // and the code, never taken from the answer (a server's verify_url is not opened).
    const userCode = String(r.json.user_code || '');
    if (!/^[A-Z0-9-]{4,16}$/.test(userCode)) {
      dropIfMine(id);
      out(`brain_place(${origin})의 답이 연결 코드 모양이 아니에요. 연결하지 않았어요.`);
      return false;
    }
    const verifyUrl = `${origin}/agent/connect?code=${encodeURIComponent(userCode)}`;
    const next = { attempt: id, origin, at: now(), device_code: r.json.device_code, user_code: userCode, verify_url: verifyUrl, interval: r.json.interval || 2, expiresAt: now() + (r.json.expires_in || 600) * 1000 };
    testPause('before-write', env);
    const ok = locked(() => {
      if (!current(id)) return false;
      testPause('in-write', env);
      write(next);
      return true;
    });
    if (!ok) return cancelled(out);
    req = next;
    openBrowser(req.verify_url, env);
    out(`이 컴퓨터를 brain_place에 연결해요. 브라우저에서 코드가 ${req.user_code}인지 확인하고 "허용"을 누르세요.`);
    out(`브라우저가 열리지 않으면 이 주소를 여세요: ${req.verify_url}`);
  } else {
    out(`기다리던 연결(코드 ${req.user_code})을 이어서 확인해요.`);
  }
  const until = now() + budget;
  for (;;) {
    if (!current(id)) return cancelled(out);
    const r = await postForJson(new URL('/api/agent/connect/poll', origin).href, { device_code: req.device_code }, 5000);
    if (r.status === 200 && r.json?.status === 'approved' && typeof r.json.token === 'string') {
      testPause('before-save', env);
      // Save and finish the attempt in one locked step: a disconnect is wholly before (nothing is
      // saved) or wholly after (it removes what was saved, as for any connection).
      const saved = locked(() => {
        if (!current(id)) return false;
        saveToken(r.json.token, origin, env);
        rmSync(p.connect, { force: true });
        return true;
      });
      if (!saved) return cancelled(out);
      out('연결됐어요.');
      return true;
    }
    if (!current(id)) return cancelled(out);
    if (r.status === 200 && r.json?.status === 'denied') {
      dropIfMine(id);
      out('브라우저에서 거절했어요. 연결하지 않았어요.');
      return false;
    }
    if (r.status === 410) {
      dropIfMine(id);
      out('연결 요청 시간이 지났어요. /place를 다시 부르면 새 코드로 시작해요.');
      return false;
    }
    if (now() + req.interval * 1000 > until) {
      out(`아직 허용을 기다리고 있어요(코드 ${req.user_code}). 브라우저에서 허용한 뒤 /place를 다시 부르세요.`);
      return false;
    }
    await sleep(req.interval * 1000);
  }
}

function cancelled(out) {
  out('기다리는 동안 이 컴퓨터의 연결을 해제했어요(/place disconnect). 연결하지 않았어요. brain_place의 "에이전트 연결"에 방금 허용한 연결이 보이면 지워도 돼요.');
  return false;
}

/** Ask place whether the token works without showing anything: an `end` for a session that never started. */
async function checkToken(origin, token) {
  return postJson(new URL('/api/agent/events', origin).href, { Authorization: `Bearer ${token}` }, { session: `check-${randomBytes(12).toString('base64url')}`, event: 'end' }, 4000);
}

/**
 * The command as this agent writes it ($place for Codex): only "/place" standing as a command, never
 * inside an address or a path such as https://place.… or …/place-agent (real Codex run 12-08).
 */
export function forAgent(text, cmd) {
  return cmd === '/place' ? text : text.replace(/(?<![\w/:.~-])\/place(?![\w/-]|\.\w)/g, cmd);
}

/** Whether this process may write ~/.place-agent (Codex's sandbox refuses it). Leaves nothing behind. */
function canWriteHome(env) {
  const home = paths(env).home;
  const probe = join(home, `.write-${process.pid}`);
  try {
    mkdirSync(home, { recursive: true, mode: 0o700 });
    writeFileSync(probe, '');
    rmSync(probe, { force: true });
    return true;
  } catch {
    return false;
  }
}

const CODEX_SANDBOXED = (env) =>
  [
    'Codex의 샌드박스 안에서 돌아서 이 세션을 책상에 올리거나 내릴 수 없어요(샌드박스는 ~/.place-agent에 쓰기와 brain_place 연결을 막아요). 아무것도 바꾸지 않았어요. 둘 중 하나를 하세요.',
    '1) 이 세션에서만: /permissions에서 "Ask for approval"을 고른 뒤 $place를 다시 부르세요. place 명령 하나를 샌드박스 밖에서 돌려도 되냐고 물으면 허용하세요.',
    `2) 앞으로 계속: ${join(env.CODEX_HOME || '~/.codex', 'config.toml')}에 approval_policy = "on-request" 한 줄을 넣고 Codex를 새로 연 뒤 $place를 부르세요. 그 뒤로는 place 명령을 돌릴 때마다 허용할지 물어요.`,
  ].join('\n');

/** Set by the agents in the commands their tools run (seen: CLAUDECODE, CODEX_THREAD_ID/CODEX_SESSION_ID,
 * GEMINI_CLI). Codex can give a command a TTY and type into it, so a TTY alone is not a person. */
export const AGENT_ENV = ['CLAUDECODE', 'CODEX_THREAD_ID', 'CODEX_SESSION_ID', 'CODEX_SANDBOX', 'GEMINI_CLI'];
const underAgent = (env) => AGENT_ENV.some((k) => env[k]);

/**
 * The whole computer, not one session (review 12-08): every session on leaves, the saved token and any
 * waiting connection go. An agent never does it for the person: only a person at a terminal answers y
 * (no flag skips it); from an agent's tool call it only says what it would do. The one path for both
 * entries, /place disconnect and ./place-agent disconnect (`how` is the command to type).
 */
export async function disconnect({ env = process.env, out, io = TERMINAL, origin, how }) {
  const p = paths(env);
  const c = readConfig(env);
  origin = c?.origin || null; // the end goes only to the address the token belongs to
  const n = listMarkers(env).length;
  const waiting = () => existsSync(p.connect) || existsSync(join(p.home, 'connect.lock'));
  if (!c && n === 0 && !waiting()) {
    out('이 컴퓨터는 연결돼 있지 않아요. 지울 것이 없어요.');
    return 0;
  }
  const scope = `이 컴퓨터 전체의 brain_place 연결을 지워요: 책상에 올라가 있는 세션 ${n}개가 모두 내려가고, 저장된 연결과 기다리는 연결이 지워져요(이 세션만이 아니에요).`;
  if (!(io.stdin.isTTY && io.stdout.isTTY) || underAgent(env)) {
    out(`${scope}${c?.origin ? ` (연결된 곳: ${c.origin})` : ''} 에이전트가 대신 지우지는 않아요. 아무것도 바꾸지 않았어요. 지우려면 직접 연 터미널에서 다음을 치고 y로 답하세요: ${how}`);
    return 1;
  }
  if (!(await io.ask(`${scope}\n지울까요? [y/N] `))) {
    out('지우지 않았어요.');
    return 1;
  }
  // Everyone on leaves now (best effort), then this computer forgets the token and any waiting connect.
  const on = listMarkers(env);
  // Only what brain_place answered with 2xx counts as taken off (review 12-08): no answer, 401, 503 ->
  // this computer still forgets everything, but the answer says the room was not confirmed.
  let left = 0;
  const unsure = [];
  if (c && origin)
    for (const m of on) {
      // only sessions switched on with this connection are ended with its token (review 12-10)
      if (m.conn !== connTag(c)) {
        unsure.push('다른 연결');
        continue;
      }
      const st = await postJson(new URL('/api/agent/events', origin).href, { Authorization: `Bearer ${c.token}` }, { session: m.sid, event: 'end', service: m.service }, 3000);
      if (st >= 200 && st < 300) left++;
      else unsure.push(st === null ? '닿지 않음' : `응답 ${st}`);
    }
  const wasWaiting = waiting();
  const had = removeAll(env);
  const done = [];
  if (had) done.push('저장된 연결을 지웠어요');
  if (wasWaiting) done.push('기다리던 연결을 취소했어요(브라우저에서 승인해도 저장되지 않아요)');
  if (left) done.push(`올라가 있던 세션 ${left}개는 내려갔어요`);
  if (unsure.length)
    done.push(`세션 ${unsure.length}개는 방에서 내려갔는지 확인하지 못했어요(brain_place ${[...new Set(unsure)].join(', ')}). brain_place의 방에서 보이면 그곳에서 확인하세요`);
  if (!done.length) done.push('지울 것이 남아 있지 않았어요');
  out(`이 컴퓨터에서 ${done.join('. ')}.${had ? ' brain_place의 "에이전트 연결"에서 그 토큰도 지우면 완전히 끊겨요.' : ''}`);
  return 0;
}

const TERMINAL = {
  stdin: process.stdin,
  stdout: process.stdout,
  ask: async (question) => {
    process.stdout.write(question);
    process.stdin.setEncoding('utf8');
    process.stdin.resume();
    const line = await new Promise((resolve) => process.stdin.once('data', resolve));
    process.stdin.pause();
    return /^\s*y(es)?\s*$/i.test(line);
  },
};

export async function main(args, { env = process.env, out = (s) => process.stdout.write(s + '\n'), now = Date.now, io = TERMINAL } = {}) {
  const action = (args[0] || 'on').toLowerCase();
  const usage = '쓰는 법: /place (이 세션 올리기) · /place off · /place status · /place disconnect · /place todo · /place connect <주소>(처음 연결할 brain_place가 다를 때)';
  if (!['on', 'off', 'status', 'disconnect', 'connect', 'todo'].includes(action) || (action === 'connect' ? args.length !== 2 : args.length > 1)) {
    out(forAgent(usage, agentCmd(env)));
    return 2;
  }
  let target = null; // connect <address>: the address asked for
  if (action === 'connect') {
    try {
      // only the address form the skills pass (no quotes or shell characters), then a real origin
      if (!ADDRESS_RE.test(String(args[1]))) throw new Error(`place 주소는 https://로 시작하고 글자·숫자·. - : / [ ]만 써요(http는 이 컴퓨터 주소만): ${String(args[1]).slice(0, 80)}`);
      target = checkOrigin(args[1]);
    } catch (err) {
      out(err.message);
      return 2;
    }
  }
  // Codex runs this in its sandbox unless the person allowed this one command outside it. In the
  // sandbox nothing can be written or sent: say so, with the two ways to allow it (lead 12-08).
  // Codex marks a sandboxed command with CODEX_SANDBOX (seatbelt on macOS, 0.174.0, seen directly).
  if ((env.CODEX_SESSION_ID || env.CODEX_THREAD_ID) && !env.PLACE_AGENT_QUEUE && (env.CODEX_SANDBOX || !canWriteHome(env))) {
    out(CODEX_SANDBOXED(env));
    return 1;
  }
  if (action === 'disconnect') return disconnect({ env, out, io, how: `node ${JSON.stringify(process.argv[1] || 'place.mjs')} disconnect` });
  if (action === 'todo') {
    const {runTodo}=await import('./todo.mjs');
    return runTodo({env,stdin:io.stdin,stdout:io.stdout,out});
  }
  // The address: the saved connection's (its token goes nowhere else), else the one asked for, else
  // the default. Every request below takes origin and token from one readConfig (review 12-10).
  const saved0 = readConfig(env);
  // Saved before 0.2.0: no address is bound to that token, so it is never sent (review 12-10). /place
  // and connect set it aside below and ask for a new approval; status and off just say so.
  const legacy = saved0 && !saved0.origin ? saved0 : null;
  if (target && saved0 && !legacy && saved0.origin !== target) {
    // Moving a connected computer to another place is a whole-computer change: it goes through the
    // person's own disconnect first (review 12-08), and the saved token is never sent to the new address.
    out(forAgent(`이 컴퓨터는 이미 ${saved0.origin}에 연결돼 있어요. 아무것도 바꾸지 않았어요. ${target}로 바꾸려면 직접 연 터미널에서 연결을 지운 뒤(/place disconnect가 방법을 알려 줘요) /place connect ${target}를 부르세요.`, agentCmd(env)));
    return 1;
  }
  // where this /place connects if it has to: never used with a saved token of another address
  const origin = saved0 && !legacy ? saved0.origin : target || defaultOrigin(env);
  const s = currentSession(env);

  if (s?.runner) {
    out(action === 'off' ? '이 세션은 place-agent로 열어서 책상에 올라가 있어요. 내리려면 이 세션을 닫으세요.' : '이 세션은 place-agent로 열어서 이미 책상에 올라가 있어요.');
    return 0;
  }
  if (s?.unknown) {
    out(`이 세션을 알아내지 못했어요. ${s.unknown === 'gemini' ? 'Gemini CLI의 place 훅이 이 명령을 보지 못했어요(./place-agent skill install을 했는지, Gemini를 그 뒤에 새로 열었는지 보세요).' : 'Codex 프로세스를 찾지 못했어요.'} 책상에 올리지 않았어요.`);
    return 1;
  }
  if (!s && env.CLAUDECODE === '1') {
    out(forAgent(OLD_CLAUDE, AGENT.claude.cmd));
    return 1;
  }
  if (!s) {
    out('이 에이전트에서는 지금 세션을 알아낼 수 없어요. Claude Code에서 /place를 쓰거나, place-agent로 여세요.');
    return 1;
  }
  const a = AGENT[s.service];
  // Codex calls the skill $place; the lines say so. Every answer starts with what was done.
  const say = (t) => out(forAgent(t, a.cmd));
  const key = ensureKey(env);
  const sid = s.sid ?? opaqueSession(key, s.service, s.id);
  const on = readMarker(sid, env);

  if (action === 'status') {
    const c = readConfig(env);
    let shown = false;
    if (!c) say(`이 컴퓨터는 아직 brain_place에 연결하지 않았어요. /place를 부르면 ${origin}에 연결부터 해요(다른 곳이면 /place connect <주소>).`);
    else if (!c.origin) say(`${UNKNOWN_ORIGIN} 연결할 곳: ${origin}(다른 곳이면 /place connect <주소>).`);
    else {
      const st = await checkToken(c.origin, c.token);
      // on with another connection than the saved one: nothing of it shows there (review 12-10)
      shown = st === 204 && (!on || on.conn === connTag(c));
      say(st === 204 ? `brain_place에 연결돼 있어요(${c.origin}).` : st === 409 ? `brain_place에 연결돼 있어요(${c.origin}). 그런데 ${NO_ZONE}` : st === 401 || st === 403 ? '저장된 연결이 더는 맞지 않아요(brain_place에서 연결을 지웠거나 계정이 승인 상태가 아니에요). /place를 부르면 다시 연결해요.' : `brain_place에 닿지 않아요(${c.origin}${st ? `, ${st}` : ''}). 연결 정보는 그대로예요.`);
      if (st === 204 && refusedNoted(env)) say('(앞서 보내다가 연결이 맞지 않다는 답을 받은 적이 있어요. 지금은 다시 맞아요.)');
    }
    const otherConn = on && c && on.conn !== connTag(c);
    say(on ? (otherConn ? '이 세션은 이 컴퓨터의 지금 연결이 아닌 다른 연결로 켜져 있어서 지금 책상에 보이지 않아요. /place를 다시 부르면 지금 연결로 올라가요. 내리려면 /place off.' : shown ? '이 세션은 책상에 올라가 있어요. 내리려면 /place off.' : '이 세션은 켜져 있지만 지금은 책상에 보이지 않아요. 내리려면 /place off.') : '이 세션은 책상에 올라가 있지 않아요. 올리려면 /place.');
    say(a.again);
    say(`place-agent ${packageVersion()}`);
    return 0;
  }

  if (action === 'off') {
    if (!on) {
      say('이 세션은 책상에 올라가 있지 않아요.');
      return 0;
    }
    removeMarker(sid, env);
    appendLine(s.service, { session: sid, event: 'end', conn: on.conn ?? null }, env);
    ensureSender(env);
    say('이 세션을 책상에서 내렸어요. 다시 올리려면 /place.');
    return 0;
  }

  // on
  // The skill's hook ran for this very command (PreToolUse) if this Claude Code runs skill hooks.
  const ago = seenAgo(sid, now(), env);
  if (ago === null || ago > SEEN_WINDOW[s.service]) {
    say(a.noHook);
    return 1;
  }
  // A saved token is asked first: place may have dropped it (deleted in "에이전트 연결", or the account
  // is no longer approved). Then it is forgotten and the browser connect starts at once (lead 12-08).
  let reach = 204;
  let renewed = false;
  // Changed by another window since this /place began (disconnected and connected elsewhere): stop.
  const moved = (c) => c && c.origin !== origin;
  const MOVED = '이 사이에 다른 창에서 이 컴퓨터의 연결이 바뀌었어요. 아무것도 올리지 않았어요. /place를 다시 부르세요.';
  if (legacy) {
    say(`이 컴퓨터의 연결은 0.2.0 전에 저장돼서 어느 brain_place의 것인지 확인할 수 없어요. 그 연결은 쓰지 않고(아무 데도 보내지 않았어요) 브라우저에서 다시 허용받아 ${origin}에 연결해요.`);
    forgetToken(legacy.token, env);
  }
  const saved = readConfig(env);
  if (moved(saved)) {
    say(MOVED);
    return 1;
  }
  // The connection whose answer decides what happens below (address and token: the same address
  // with another account is another token). Switching on later requires exactly this one.
  let checked = saved;
  if (saved) {
    reach = await checkToken(saved.origin, saved.token);
    testPause('after-check', env);
    if (reach === 401 || reach === 403) {
      say('저장된 연결이 더는 맞지 않아 다시 연결해요(brain_place에서 연결을 지웠거나 계정이 승인 상태가 아니에요).');
      forgetToken(saved.token, env);
      checked = null;
      reach = 204;
      renewed = true;
    }
  }
  if (!readConfig(env)) {
    // A /place that began with a saved token connects again only after forgetting that token itself:
    // a disconnect while it was asking place ends it here (review 12-08), checked under the lock.
    const allowed = saved ? () => forgottenIs(saved.token, env) : undefined;
    const ok = await connectFlow(origin, a.label, { env, out: say, now, allowed });
    if (!ok) return 1;
    // A fresh token works, but the account it belongs to may have no desk: ask once more.
    const fresh = readConfig(env);
    if (moved(fresh)) {
      say(MOVED);
      return 1;
    }
    checked = fresh;
    if (fresh) reach = await checkToken(fresh.origin, fresh.token);
    testPause('after-fresh-check', env);
  }
  // No zone (desk) on this account (409 no_zone, e.g. the first admin, L-024): nowhere to stand, so
  // never 올렸어요 and never on; a session that was on goes off.
  if (reach === 409) {
    if (on) {
      removeMarker(sid, env);
      appendLine(s.service, { session: sid, event: 'end', conn: on.conn ?? null }, env);
      ensureSender(env);
    }
    say(`${NO_ZONE} 책상에 올리지 않았어요.${on ? ' 이 세션은 껐어요.' : ''}`);
    return 1;
  }
  /** Under the lock: the saved connection is still the very one checked above (review 12-10). */
  const stillChecked = () => {
    const c = readConfig(env);
    return { ok: !!(c && checked && c.origin === checked.origin && c.token === checked.token), gone: !c };
  };
  // Not reached (no answer, or place answered 429/5xx): stay on, and say so instead of 올렸어요.
  const unreachable = reach !== 204;
  const notYet =
    reach === null || reach === 429 || reach >= 500
      ? `지금은 brain_place에 닿지 않아요(${origin}${reach ? `, ${reach}` : ''}). 이 세션은 켜 두었으니 닿으면 책상에 올라가요. 내리려면 /place off.`
      : `brain_place가 지금 받아 주지 않아요(${reach}). 이 세션은 켜 두었지만 책상에 보이지 않을 수 있어요. /place status로 확인하세요. 내리려면 /place off.`;
  // On, but with another connection than the one checked now (a renewed token, or reconnected in
  // another window): shown again with this one, so its lines carry this connection.
  const rebind = on && on.conn !== connTag(checked);
  if (on) {
    if (renewed || rebind) {
      // Shown again with the new token at once, only while still connected and still on: checked
      // under the lock disconnect takes, after the last wait (review 12-08).
      const still = withConnectLock(() => {
        if (!readMarker(sid, env)) return 'gone';
        const now0 = stillChecked();
        if (!now0.ok) return now0.gone ? 'gone' : 'moved';
        writeMarker(sid, { ...readMarker(sid, env), conn: connTag(checked) }, env);
        appendLine(s.service, { session: sid, event: 'start', conn: connTag(checked) }, env);
        return 'ok';
      }, env);
      if (still === 'moved') {
        say(MOVED);
        return 1;
      }
      if (still !== 'ok') {
        say('그사이 이 컴퓨터의 연결을 해제했어요(/place disconnect). 이 세션은 책상에 올리지 않았어요. 연결하려면 /place를 다시 부르세요.');
        return 1;
      }
      ensureSender(env);
    }
    say(unreachable ? notYet : renewed ? `다시 연결해서 이 세션을 책상에 다시 올렸어요. 내리려면 /place off. ${a.again}` : rebind ? `이 세션을 지금 연결로 책상에 다시 올렸어요. 내리려면 /place off. ${a.again}` : `이 세션은 이미 책상에 올라가 있어요. 내리려면 /place off. ${a.again}`);
    return 0;
  }
  // Switch on only while connected, in one locked step with the check (disconnect takes the lock).
  testPause('before-on', env);
  // The marker and the first event are written in the same locked step as the check.
  const switched = withConnectLock(() => {
    const now0 = stillChecked();
    if (!now0.ok) return now0.gone ? 'gone' : 'moved';
    writeMarker(sid, { service: s.service, pid: s.pid, at: now(), conn: connTag(checked) }, env);
    appendLine(s.service, { session: sid, event: 'start', conn: connTag(checked) }, env);
    return 'ok';
  }, env);
  if (switched === 'moved') {
    say(MOVED);
    return 1;
  }
  if (switched !== 'ok') {
    say('이 컴퓨터의 연결을 방금 해제했어요. 책상에 올리지 않았어요. 다시 연결하려면 /place.');
    return 1;
  }
  ensureSender(env);
  say(unreachable ? notYet : `이 세션을 책상에 올렸어요. 이 세션이 끝나면 내려가요. 내리려면 /place off. ${a.again}`);
  return 0;
}

if (process.argv[1]?.endsWith('/place.mjs')) {
  let code;
  try {
    code = await main(process.argv.slice(2));
  } catch (err) {
    process.stdout.write(`${err.message}\n`); // e.g. the connection lock stayed busy: nothing changed
    code = 1;
  }
  process.exit(code);
}
