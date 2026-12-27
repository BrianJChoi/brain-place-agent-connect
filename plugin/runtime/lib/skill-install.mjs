// Installs the /place skill (D-031, agent-skill.md#install): `place-agent skill install|remove`.
// - The code the skill runs is copied to ~/.place-agent/app (so the downloaded folder can go).
// - Claude Code: $CLAUDE_CONFIG_DIR/skills/place/SKILL.md (default ~/.claude/skills/place/). Its
//   frontmatter carries the hooks, so they run only in sessions where /place was called; the
//   person's settings.json is not touched.
// - Codex: $CODEX_HOME/skills/place/SKILL.md (Codex 0.174 reads that folder and ~/.agents/skills;
//   seen in a real run), called as $place. Codex has no skill hooks, so the global hook in
//   $CODEX_HOME/hooks.json is pointed at the app copy; outside the runner it does something only for
//   sessions switched on with $place (skill/gate.mjs). Codex asks to trust it again in /hooks.
// - Gemini CLI: ~/.gemini/commands/place.toml (/place), and the global hook in ~/.gemini/settings.json
//   pointed at the app copy, gated the same way.
// - One place hook per agent: the app copy's hook serves the runner (place-agent codex|gemini) too.
// - Same rules as the Codex and Gemini hook installers: show, then ask; written only if the skill
//   file is still what was shown; a `place` skill that is not ours is never replaced; remove takes
//   away only a skill file exactly as this installer writes it.
import { readFileSync, writeFileSync, mkdirSync, rmSync, renameSync, existsSync, cpSync, readdirSync, chmodSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, dirname } from 'node:path';
import { PACKAGE_DIR, packageVersion, ensureKey } from './config.mjs';
import { rawHooksFile as rawFile, ChangedMeanwhile, codexHome, writeHooksFile, installedHere as codexHere, HOOK_FILE as CODEX_HOOK } from './codex-hooks.mjs';
import * as codexHooks from './codex-hooks.mjs';
import * as gemHooks from './gemini-hooks.mjs';
import { paths } from './skill-state.mjs';

export { ChangedMeanwhile };
export const MARK = '<!-- place-agent skill:';
/** What the app copy holds (relative to the package folder). */
const APP_FILES = (dir) => [
  'package.json',
  'place.json',
  ...readdirSync(join(dir, 'lib')).filter((f) => f.endsWith('.mjs')).map((f) => `lib/${f}`),
  ...readdirSync(join(dir, 'skill')).filter((f) => f.endsWith('.mjs')).map((f) => `skill/${f}`),
  `codex/${CODEX_HOOK}`,
  `gemini/${gemHooks.HOOK_FILE}`,
];
export const AGENTS = ['claude', 'codex', 'gemini'];
export const appHook = (appDir, agent) => join(appDir, agent, agent === 'codex' ? CODEX_HOOK : gemHooks.HOOK_FILE);

export function codexSkillFile(env = process.env) {
  return join(codexHome(env), 'skills', 'place', 'SKILL.md');
}
export function geminiCommandFile(env = process.env) {
  return join(env.GEMINI_CLI_HOME || homedir(), '.gemini', 'commands', 'place.toml');
}

export function claudeSkillFile(env = process.env) {
  return join(env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'), 'skills', 'place', 'SKILL.md');
}

const q = (p) => JSON.stringify(p);
/** The one address form the skill texts allow (config.mjs ADDRESS_RE says the same). */
const ADDRESS_RULE = 'only when it starts with https:// (or http://localhost, http://127.0.0.1, http://[::1]) and has nothing but letters, digits and . - : / [ ] in it; otherwise run nothing and say why'; // a path in double quotes, as a shell and the permission rule read it

/** The SKILL.md this installer writes for an app folder. */
export function claudeSkill(appDir, version = packageVersion()) {
  return claudeSkillText({
    script: q(join(appDir, 'skill', 'place.mjs')),
    hook: q(join(appDir, 'skill', 'skill-hook.mjs')),
    name: '/place',
    mark: `${MARK} ${version}. Written by place-agent skill install; place-agent skill remove takes it away. -->`,
  });
}

/**
 * The SKILL.md of the brain-place Claude Code plugin (D-032): the same skill, its code under the
 * plugin's runtime/ (${CLAUDE_PLUGIN_ROOT}, filled in by Claude Code). Called /brain-place:place.
 */
export function claudePluginSkill() {
  return claudeSkillText({
    script: '"${CLAUDE_PLUGIN_ROOT}/runtime/skill/place.mjs"',
    hook: '"${CLAUDE_PLUGIN_ROOT}/runtime/skill/skill-hook.mjs"',
    name: '/brain-place:place',
    mark: null,
  });
}

function claudeSkillText({ script, hook: hookScript, name, mark }) {
  const hook = `node ${hookScript} claude`;
  const group = (matcher) => ({ ...(matcher ? { matcher } : {}), hooks: [{ type: 'command', command: hook, timeout: 2 }] });
  const hooks = {
    UserPromptSubmit: [group()],
    PreToolUse: [group()],
    PostToolUse: [group()],
    PermissionRequest: [group()],
    Notification: [group('permission_prompt|elicitation_dialog|elicitation_url_dialog|agent_needs_input')],
    Stop: [group()],
    SessionEnd: [group()],
  };
  return [
    '---',
    'name: place',
    `description: Put this Claude Code session on your desk in brain_place, or take it off (${name}, ${name} off, ${name} status, ${name} disconnect, ${name} connect ADDRESS). Only when the person types ${name}.`,
    'disable-model-invocation: true',
    'argument-hint: "[off | status | disconnect | todo | connect ADDRESS]"',
    // exactly the fixed forms (review 12-10); a connect address is checked again by the skill's hook
    `allowed-tools: ${['', ' off', ' status', ' disconnect', ' todo', ' connect:*'].map((w) => `Bash(node ${script}${w})`).join(', ')}`,
    // JSON is YAML: the hooks block in the same shape as settings.json.
    `hooks: ${JSON.stringify(hooks)}`,
    '---',
    ...(mark ? [mark] : []),
    '',
    `What the person typed after ${name}: $ARGUMENTS`,
    '',
    'Run exactly one of these commands with the Bash tool, character for character, and nothing else:',
    '',
    `- nothing, or on: \`node ${script}\``,
    `- off: \`node ${script} off\``,
    `- status: \`node ${script} status\``,
    `- disconnect: \`node ${script} disconnect\``,
    `- todo: \`node ${script} todo\``,
    `- connect and one address: \`node ${script} connect 'ADDRESS'\`, with that address in place of ADDRESS, ${ADDRESS_RULE}`,
    `- anything else: run nothing, and tell the person: ${name} [off | status | disconnect | connect ADDRESS]`,
    '',
    "Then tell the person what it printed, in the person's language, without adding to it. Do not run it again,",
    'do not open or change any file it mentions, and do not send anything about this conversation anywhere.',
    'The session indicator never shares prompts, code or output. For todo, only lines selected in the terminal are sent.',
    '',
  ].join('\n');
}

/** The Codex SKILL.md ($place). Codex skills take no arguments: the model picks one word from the message. */
export function codexSkill(appDir, version = packageVersion()) {
  const script = join(appDir, 'skill', 'place.mjs');
  return [
    '---',
    'name: place',
    'description: Put this Codex session on your desk in brain_place, or take it off ($place, $place off, $place status, $place disconnect, $place connect ADDRESS). Only when the person types $place.',
    '---',
    `${MARK} ${version}. Written by place-agent skill install; place-agent skill remove takes it away. -->`,
    '',
    'Run exactly one shell command and nothing else:',
    '',
    `\`node ${q(script)} WORD\``,
    '',
    'WORD comes from what the person wrote after $place:',
    '- off (or 끄기, 꺼, 내려, 내리기, stop) → `off`',
    '- status (or 상태) → `status`',
    '- disconnect (or 연결 해제) → `disconnect`',
    '- todo (or 할 일) → `todo`',
    `- connect followed by an address → \`connect 'ADDRESS'\`, with that address in single quotes, ${ADDRESS_RULE}`,
    '- nothing after $place, or on → leave WORD out',
    '- anything else → do not run it; ask which of on, off, status, disconnect they mean',
    '',
    'The command writes ~/.place-agent and talks to brain_place, so run it outside the sandbox: ask for escalated',
    'permissions for this one command only, with the justification "place: show or hide this session in brain_place".',
    'Do not suggest a prefix_rule: the approval is for this exact command. Ask for no other permission and run no other command. If running it outside the sandbox is refused (for',
    'example, the approval policy does not allow asking), run the same command once more without asking for',
    'escalation: in the sandbox it changes nothing and prints the two ways the person can allow it.',
    'For disconnect it only says what disconnecting would remove and how the person does it at a terminal.',
    '',
    "Then tell the person what it printed, in the person's language, without adding to it. Its first sentence says",
    'what it did (올렸어요 / 내렸어요 / ...). Do not run it again, do not open or change any file it mentions, and do',
    'not send anything about this conversation anywhere. This skill only shows that this session is working, waiting',
    'or idle; it never shares prompts, code or output. For todo, only lines selected in the terminal are sent.',
    '',
  ].join('\n');
}

/** The Gemini CLI custom command (/place [off|status|disconnect]). */
export function geminiCommand(appDir, version = packageVersion()) {
  const script = join(appDir, 'skill', 'place.mjs');
  const prompt = [
    'Run exactly one shell command with the shell tool and nothing else:',
    '',
    `node ${q(script)} WORD`,
    '',
    'WORD is the first word of: "{{args}}" when it is off, status, disconnect or todo; when it is connect followed by an',
    `address, WORD is connect 'ADDRESS' (that address in single quotes, ${ADDRESS_RULE}); when it is empty or on,`,
    'leave WORD out; for anything else do not run it and ask which of on, off, status, disconnect, connect they mean.',
    '',
    "Then tell the person what it printed, in the person's language, without adding to it. Its first sentence says",
    'what it did. Do not run it again, do not open or change any file it mentions, and do not send anything about',
    'this conversation anywhere. The session indicator never shares prompts, code or output.',
    'For todo, only lines selected in the terminal are sent.',
  ].join('\n');
  return [
    `# ${MARK} ${version}. Written by place-agent skill install; place-agent skill remove takes it away. -->`,
    `description = ${JSON.stringify('Put this Gemini CLI session on your desk in brain_place, or take it off (/place, /place off, /place status, /place disconnect, /place connect ADDRESS).')}`,
    `prompt = ${JSON.stringify(prompt)}`,
    '',
  ].join('\n');
}

/** One file that is wholly ours (a skill or command file): {kind, agent, file, raw, text, changed}. */
function filePart(agent, file, want, action) {
  const raw = rawFile(file);
  const ours = raw !== null && raw.includes(MARK);
  if (action === 'install') {
    if (raw !== null && !ours) throw new Error(`${file}에 place라는 다른 ${agent === 'gemini' ? '명령' : '스킬'}이 있어요. 아무것도 바꾸지 않았어요.`);
    return { kind: 'file', agent, file, raw, text: want, changed: raw !== want };
  }
  if (raw === null) return { kind: 'file', agent, file, raw, text: null, changed: false };
  // Not ours (someone's own /place or $place for a tool this installer was not used for): left as it is.
  if (!ours) return { kind: 'file', agent, file, raw, text: null, changed: false, notOurs: true };
  if (raw !== want) throw new Error(`${file}이 place-agent가 쓴 것과 달라요(고쳤거나 다른 판이에요). 지우지 않았어요. 직접 지우려면 그 파일을 지우세요.`);
  return { kind: 'file', agent, file, raw, text: null, changed: true };
}

/**
 * The global hook of Codex or Gemini, pointed at the app copy's hook. On remove, place's hooks are
 * taken out only when they point at the app copy (the runner's hooks from a downloaded folder stay).
 */
function hookPart(agent, appDir, action, env) {
  const hookPath = appHook(appDir, agent);
  if (action === 'remove') {
    // Exactly the groups that point at the app copy, wherever they are; nothing else (review 12-08).
    const p = agent === 'codex' ? codexHooks.planRemoveCommand(env, hookPath) : gemHooks.planRemoveCommand(env, hookPath);
    return { kind: 'hook', agent, file: p.file, raw: p.raw, after: p.after, text: p.text, changed: p.changed };
  }
  if (agent === 'codex') {
    const raw = rawFile(join(codexHome(env), 'hooks.json'));
    const p = codexHooks.plan(action === 'install' ? 'install' : 'remove', env, hookPath);
    if (action === 'remove' && !codexHere(p.before, hookPath)) return { kind: 'hook', agent, file: p.file, raw, changed: false };
    return { kind: 'hook', agent, file: p.file, raw, after: p.after, changed: p.changed, replaced: action === 'install' && codexHooks.hasPlace(p.before) && !codexHere(p.before, hookPath) };
  }
  const p = gemHooks.plan(action === 'install' ? 'install' : 'remove', env, hookPath);
  if (action === 'remove' && !gemHooks.installedHere(p.before, hookPath)) return { kind: 'hook', agent, file: p.file, raw: p.raw, changed: false };
  return { kind: 'hook', agent, file: p.file, raw: p.raw, text: p.text, changed: p.changed, replaced: action === 'install' && gemHooks.hasPlace(p.before) && !gemHooks.installedHere(p.before, hookPath) };
}

/**
 * What install or remove would do, for the agents asked (default: all three). Reads only.
 * {appDir, agents, parts: [...], appChanged, changed}. Throws a plain message when something
 * that is not ours is in the way.
 * Remove always covers all three and the app copy (the hooks would otherwise point at nothing).
 */
export function plan(action, env = process.env, pkgDir = PACKAGE_DIR, agents = AGENTS) {
  const appDir = paths(env).app;
  const v = packageVersion();
  const which = action === 'install' ? agents : AGENTS;
  const parts = [];
  for (const a of which) {
    if (a === 'claude') parts.push(filePart('claude', claudeSkillFile(env), claudeSkill(appDir, v), action));
    if (a === 'codex') parts.push(filePart('codex', codexSkillFile(env), codexSkill(appDir, v), action), hookPart('codex', appDir, action, env));
    if (a === 'gemini') parts.push(filePart('gemini', geminiCommandFile(env), geminiCommand(appDir, v), action), hookPart('gemini', appDir, action, env));
  }
  const appChanged = action === 'install' ? !sameApp(pkgDir, appDir) : existsSync(appDir);
  return { appDir, agents: which, parts, appChanged, changed: appChanged || parts.some((x) => x.changed) };
}

/** The app copy is exactly this package's files: the same ones, none more (e.g. an old place.json). */
function sameApp(pkgDir, appDir) {
  try {
    const want = APP_FILES(pkgDir).filter((f) => rawFile(join(pkgDir, f)) !== null);
    const have = [];
    const walk = (d, rel) => {
      for (const n of readdirSync(d, { withFileTypes: true })) {
        if (n.isDirectory()) walk(join(d, n.name), `${rel}${n.name}/`);
        else have.push(`${rel}${n.name}`);
      }
    };
    walk(appDir, '');
    return have.length === want.length && want.every((f) => rawFile(join(pkgDir, f)) === rawFile(join(appDir, f)));
  } catch {
    return false;
  }
}

/** Copy the package's code to appDir (a fresh folder, swapped in). */
function writeApp(pkgDir, appDir) {
  const next = `${appDir}.new-${process.pid}`;
  rmSync(next, { recursive: true, force: true });
  for (const f of APP_FILES(pkgDir)) {
    if (!existsSync(join(pkgDir, f))) continue;
    mkdirSync(dirname(join(next, f)), { recursive: true, mode: 0o700 });
    cpSync(join(pkgDir, f), join(next, f));
  }
  const old = `${appDir}.old-${process.pid}`;
  if (existsSync(appDir)) renameSync(appDir, old);
  renameSync(next, appDir);
  rmSync(old, { recursive: true, force: true });
}

/** Carry out a plan: only if every file is still what was shown (checked before anything is written). */
export function apply(action, p, env = process.env, pkgDir = PACKAGE_DIR) {
  for (const x of p.parts) {
    if (rawFile(x.file) !== x.raw) throw new ChangedMeanwhile(`${x.file}이 그사이 바뀌었어요. 아무것도 바꾸지 않았어요. 다시 실행해 바뀐 내용으로 확인하세요.`);
  }
  if (action === 'install') {
    ensureKey(env);
    writeApp(pkgDir, p.appDir);
    for (const x of p.parts.filter((y) => y.changed)) {
      if (x.kind === 'hook') {
        if (x.agent === 'codex') writeHooksFile(x.file, x.after, x.raw);
        else gemHooks.writeSettings(x.file, x.text, x.raw);
        continue;
      }
      mkdirSync(dirname(x.file), { recursive: true });
      const tmp = `${x.file}.${process.pid}.tmp`;
      writeFileSync(tmp, x.text, { mode: 0o644 });
      if (rawFile(x.file) !== x.raw) {
        rmSync(tmp, { force: true });
        throw new ChangedMeanwhile(`${x.file}이 그사이 바뀌었어요. 다시 실행해 바뀐 내용으로 확인하세요.`);
      }
      renameSync(tmp, x.file);
    }
    return;
  }
  // remove: hooks first (so no hook points at a missing app copy), then files, then the app copy
  for (const x of p.parts.filter((y) => y.changed && y.kind === 'hook')) {
    if (x.agent === 'codex') writeHooksFile(x.file, x.after, x.raw);
    else gemHooks.writeSettings(x.file, x.text, x.raw);
  }
  for (const x of p.parts.filter((y) => y.changed && y.kind === 'file')) {
    rmSync(x.file, { force: true });
    try {
      if (readdirSync(dirname(x.file)).length === 0 && x.agent !== 'gemini') rmSync(dirname(x.file), { recursive: true });
    } catch {}
  }
  rmSync(p.appDir, { recursive: true, force: true });
}

export function chmodQuiet(f, m) {
  try {
    chmodSync(f, m);
  } catch {}
}
