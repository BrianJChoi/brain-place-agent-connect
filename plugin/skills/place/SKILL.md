---
name: place
description: Put this Claude Code session on your desk in brain_place, or take it off (/brain-place:place, /brain-place:place off, /brain-place:place status, /brain-place:place disconnect, /brain-place:place connect ADDRESS). Only when the person types /brain-place:place.
disable-model-invocation: true
argument-hint: "[off | status | disconnect | todo | connect ADDRESS]"
allowed-tools: Bash(node "${CLAUDE_PLUGIN_ROOT}/runtime/skill/place.mjs"), Bash(node "${CLAUDE_PLUGIN_ROOT}/runtime/skill/place.mjs" off), Bash(node "${CLAUDE_PLUGIN_ROOT}/runtime/skill/place.mjs" status), Bash(node "${CLAUDE_PLUGIN_ROOT}/runtime/skill/place.mjs" disconnect), Bash(node "${CLAUDE_PLUGIN_ROOT}/runtime/skill/place.mjs" todo), Bash(node "${CLAUDE_PLUGIN_ROOT}/runtime/skill/place.mjs" connect:*)
hooks: {"UserPromptSubmit":[{"hooks":[{"type":"command","command":"node \"${CLAUDE_PLUGIN_ROOT}/runtime/skill/skill-hook.mjs\" claude","timeout":2}]}],"PreToolUse":[{"hooks":[{"type":"command","command":"node \"${CLAUDE_PLUGIN_ROOT}/runtime/skill/skill-hook.mjs\" claude","timeout":2}]}],"PostToolUse":[{"hooks":[{"type":"command","command":"node \"${CLAUDE_PLUGIN_ROOT}/runtime/skill/skill-hook.mjs\" claude","timeout":2}]}],"PermissionRequest":[{"hooks":[{"type":"command","command":"node \"${CLAUDE_PLUGIN_ROOT}/runtime/skill/skill-hook.mjs\" claude","timeout":2}]}],"Notification":[{"matcher":"permission_prompt|elicitation_dialog|elicitation_url_dialog|agent_needs_input","hooks":[{"type":"command","command":"node \"${CLAUDE_PLUGIN_ROOT}/runtime/skill/skill-hook.mjs\" claude","timeout":2}]}],"Stop":[{"hooks":[{"type":"command","command":"node \"${CLAUDE_PLUGIN_ROOT}/runtime/skill/skill-hook.mjs\" claude","timeout":2}]}],"SessionEnd":[{"hooks":[{"type":"command","command":"node \"${CLAUDE_PLUGIN_ROOT}/runtime/skill/skill-hook.mjs\" claude","timeout":2}]}]}
---

What the person typed after /brain-place:place: $ARGUMENTS

Run exactly one of these commands with the Bash tool, character for character, and nothing else:

- nothing, or on: `node "${CLAUDE_PLUGIN_ROOT}/runtime/skill/place.mjs"`
- off: `node "${CLAUDE_PLUGIN_ROOT}/runtime/skill/place.mjs" off`
- status: `node "${CLAUDE_PLUGIN_ROOT}/runtime/skill/place.mjs" status`
- disconnect: `node "${CLAUDE_PLUGIN_ROOT}/runtime/skill/place.mjs" disconnect`
- todo: `node "${CLAUDE_PLUGIN_ROOT}/runtime/skill/place.mjs" todo`
- connect and one address: `node "${CLAUDE_PLUGIN_ROOT}/runtime/skill/place.mjs" connect 'ADDRESS'`, with that address in place of ADDRESS, only when it starts with https:// (or http://localhost, http://127.0.0.1, http://[::1]) and has nothing but letters, digits and . - : / [ ] in it; otherwise run nothing and say why
- anything else: run nothing, and tell the person: /brain-place:place [off | status | disconnect | connect ADDRESS]

Then tell the person what it printed, in the person's language, without adding to it. Do not run it again,
do not open or change any file it mentions, and do not send anything about this conversation anywhere.
The session indicator never shares prompts, code or output. For todo, only lines selected in the terminal are sent.
