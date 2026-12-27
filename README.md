# brain-place-agent-connect

[brain_place](https://place.braintrinity.com)의 책상에 지금 일하는 에이전트 세션을 올려 두는 스킬이다. Claude Code, Codex, Gemini CLI에서 쓴다. 방에는 "일하는 중 / 기다림 / 쉼" 같은 상태만 보이고, 프롬프트나 코드는 보내지 않는다.

- brain_place 계정이 있어야 한다. 처음 부를 때 브라우저에서 이 컴퓨터를 허용한다.
- Node.js 18 이상.
- Claude Code는 2.1.132 이상(그보다 낮으면 스킬이 그렇게 말하고 아무것도 올리지 않는다).

English summary at the end.

## 설치

### Claude Code: 플러그인

```sh
claude plugin marketplace add BrianJChoi/brain-place-agent-connect
claude plugin install brain-place@brain-place
```

새 세션을 열고 `/brain-place:place`를 친다. 다른 `place` 스킬이 없으면 `/place`만 쳐도 이 스킬이 불린다.

플러그인에 든 훅은 이 스킬을 부른 세션에서만 돈다. 부르지 않은 세션과 Claude Code 설정(settings.json)은 그대로다.

### 플러그인 없이: Claude Code, Codex, Gemini CLI

```sh
git clone https://github.com/BrianJChoi/brain-place-agent-connect
cd brain-place-agent-connect
./plugin/runtime/place-agent skill install claude    # 또는 codex, gemini, 여럿도 된다
```

무엇을 어느 파일에 쓰는지 먼저 보여 주고 묻는다. 코드는 `~/.place-agent/app`에 복사되므로 받은 폴더는 설치 뒤 지워도 된다. 아무것도 바꾸지 않고 보기만 하려면 `./plugin/runtime/place-agent skill`.

| 도구 | 쓰는 파일 |
|---|---|
| Claude Code | `~/.claude/skills/place/SKILL.md` (훅은 그 안에, `/place`를 부른 세션에서만) |
| Codex | `$CODEX_HOME/skills/place/SKILL.md`, `$CODEX_HOME/hooks.json`에 place 훅 (기본 `~/.codex`) |
| Gemini CLI | `~/.gemini/commands/place.toml`, `~/.gemini/settings.json`의 `"hooks"`에 place 훅 |

다른 스킬, 훅, 설정은 건드리지 않는다. 같은 이름의 남의 `place` 스킬이 있으면 덮어쓰지 않고 멈춘다.

Claude Code에 플러그인과 이 설치를 둘 다 해도 한 세션은 방에 한 번만 보인다. 다만 이름이 둘(`/place`, `/brain-place:place`)이 되니 하나만 쓰기를 권한다.

## 쓰기

| | Claude Code (플러그인) | Claude Code (직접 설치) | Codex | Gemini CLI |
|---|---|---|---|---|
| 책상에 올리기 | `/brain-place:place` | `/place` | `$place` | `/place` |
| 내리기 | `… off` | `/place off` | `$place off` | `/place off` |
| 상태 보기 | `… status` | `/place status` | `$place status` | `/place status` |
| 다른 brain_place에 연결 | `… connect <주소>` | `/place connect <주소>` | `$place connect <주소>` | `/place connect <주소>` |
| 이 컴퓨터의 연결 끊기 | `… disconnect` | `/place disconnect` | `$place disconnect` | `/place disconnect` |

- 처음 부르면 브라우저가 열린다. 화면의 코드가 에이전트가 말한 코드와 같은지 보고 "허용"을 누른다. 그 뒤로는 바로 올라간다.
- 올린 세션은 그 세션이 끝나면 저절로 내려간다. `/clear`, `/resume`(Codex는 `/new`, `/resume`) 뒤에는 새 세션이니 다시 부른다.
- 연결하는 곳은 기본이 `https://place.braintrinity.com`이다. 다른 brain_place 서버라면 `connect <주소>`로 한 번 연결한다.
  - 주소는 `https://`만 받는다. `http://`는 이 컴퓨터 안(`localhost`, `127.0.0.1`)일 때만. 주소에는 글자, 숫자, `. - : / [ ]`만 쓴다(경로나 `?` 없이 서버 주소만).
  - 받은 토큰은 그 주소와 함께 저장되고 그 주소로만 보낸다. 다른 주소로 옮기려면 먼저 `disconnect`하고 새로 연결해 허용받는다.
- 에이전트는 사람이 친 말을 그대로 명령에 넣지 않는다. 정해진 명령(올리기, `off`, `status`, `disconnect`, `todo`, `connect '<주소>'`) 중 하나만 돌린다. Claude Code에서는 스킬의 훅이 그 밖의 모양을 셸이 돌기 전에 거절한다. Codex와 Gemini CLI는 돌리기 전에 명령 전체를 보여 주고 묻는다.

`/place todo`는 직접 연 터미널에서 노트의 미완료 체크박스와 선택적으로 `td`의 오늘 목록을 읽고 가져올 항목을 고른다. 노트 경로와 Todoist 열쇠는 보내지 않으며 선택한 글만 오늘 할 일로 보낸다. 오늘 최대 50개, 꼭 할 것은 최대 3개다. Todoist 오늘 목록에는 연체 항목이 포함될 수 있다.
  - 브라우저로 여는 허용 화면도 늘 그 주소 위의 페이지다.
- `disconnect`는 이 컴퓨터 전체의 연결을 끊는다. 그래서 에이전트가 대신 하지 않는다. 에이전트는 무엇이 지워지는지와 터미널에 칠 명령만 알려 주고, 사람이 그 명령을 직접 쳐서 `y`로 답해야 지워진다. brain_place 웹의 "에이전트 연결"에서 그 토큰을 지우는 것은 따로 한다.

## 보내는 것과 보내지 않는 것

보내는 것은 세션의 상태 신호뿐이다.

```json
{"session":"<불투명 id>","event":"start|prompt|tool|wait|stop|end","service":"claude|codex|gemini","kind":"read|search|edit|run|web|delegate|other"}
```

- `kind`는 `tool`일 때만, 도구 이름을 이 컴퓨터에서 종류로 바꾼 것이다. 도구 이름 자체는 보내지 않는다.
- 세션 id는 이 컴퓨터에만 있는 키로 바꾼 값이라 원래 id를 알 수 없다.
- 보내지 않는 것: 프롬프트, 답, 파일 이름, 명령, 검색어, 주소, 코드, 도구 출력. 이 컴퓨터의 큐 파일에도 적지 않는다.
- 부르지 않은 세션은 아무것도 보내지 않는다.

이 컴퓨터에 남는 것은 `~/.place-agent/`(토큰과 주소, 키, 켜진 세션 표시, 보낼 큐)뿐이다. 폴더 권한은 본인만 읽을 수 있게 둔다.

## Codex를 쓸 때

- **Codex의 훅은 전역이다.** `hooks.json`의 place 훅은 모든 Codex 세션에서 불린다. 켜진 세션이 없으면 폴더 하나만 보고 바로 끝난다(시험에서 한 번에 40ms쯤). 아무것도 출력하지 않으니 Codex의 승인이나 결과를 바꾸지 않는다.
- **설치하거나 판을 올린 뒤에는 Codex에서 `/hooks`를 열어 place 훅을 신뢰해야 한다.** 신뢰하기 전에는 `$place`가 그렇게 말하고 아무것도 올리지 않는다.
- **`$place`는 이 명령 하나만 샌드박스 밖에서 돌리게 해 달라고 묻는다.** Codex 기본 권한에서는 이 요청이 묻지도 않고 거절된다. 그러면 스킬이 두 방법을 알려 준다.
  1. 이 세션에서만: `/permissions`에서 "Ask for approval"을 고르고 `$place`를 다시 부른다.
  2. 앞으로 계속: `$CODEX_HOME/config.toml`에 `approval_policy = "on-request"`를 넣고 Codex를 새로 연다.

Gemini CLI도 훅이 전역(`settings.json`)이다. Gemini는 `/place`의 명령을 돌리기 전에 묻는다. 도구 승인창을 거절하면 다음 프롬프트까지 "기다림"으로 보인다.

## 지우기

1. 연결을 끊는다: 에이전트에서 `disconnect`를 부르면 알려 주는 명령을 터미널에 직접 친다.
2. 스킬을 지운다.
   - 플러그인:
     ```sh
     claude plugin uninstall brain-place@brain-place
     claude plugin marketplace remove brain-place
     ```
   - 직접 설치: 이 저장소를 다시 받아 `./plugin/runtime/place-agent skill remove`. 이 설치기가 쓴 것(스킬 파일, place 훅, `~/.place-agent/app`)만 지운다.
3. 남은 `~/.place-agent` 폴더를 지운다.

## 에이전트에게 설치를 맡길 때

"이 저장소를 읽고 설치해 줘"를 받은 에이전트는 이 순서를 따른다.

1. 어느 도구(Claude Code, Codex, Gemini CLI)에 설치할지 사람에게 묻는다. Claude Code만이면 플러그인을 권한다.
2. 사람의 설정 파일을 바꾸기 전에 무엇이 바뀌는지 보여 주고 허락을 받는다.
   - 플러그인: 위의 두 `claude plugin` 명령.
   - 직접 설치: 저장소를 받아 `./plugin/runtime/place-agent skill`의 출력(세 도구 모두에 무엇을 쓰는지, 아무것도 바꾸지 않는다)에서 고른 도구의 부분을 보여 주고, 허락받으면 `./plugin/runtime/place-agent skill install <도구> --yes`.
3. 하지 않는 것
   - 브라우저의 "허용"을 대신 누르지 않는다.
   - `disconnect`를 대신 하지 않는다.
   - `~/.place-agent`의 파일을 고치지 않는다.
   - 사람이 말하지 않은 주소로 `connect`하지 않는다.
4. 끝나면 사람에게 알린다.
   - 새 세션에서 칠 명령(`/brain-place:place`, `/place` 또는 `$place`).
   - Codex라면 `/hooks`에서 place 훅을 신뢰해야 한다는 것과 위의 두 승인 방법.

## English

A skill that puts the agent session you are working in on your desk in [brain_place](https://place.braintrinity.com). It sends only state (working, waiting, idle, which kind of tool), never prompts, code, file names or commands.

- Claude Code plugin: `claude plugin marketplace add BrianJChoi/brain-place-agent-connect`, then `claude plugin install brain-place@brain-place`; in a new session, `/brain-place:place` (or `/place` when no other `place` skill exists).
- Without the plugin (Claude Code, Codex, Gemini CLI): clone this repository and run `./plugin/runtime/place-agent skill install <claude|codex|gemini>`. It shows what it will change and asks first.
- Commands: on (no word), `off`, `status`, `connect <address>`, `disconnect`.
  - The first call asks you to approve this computer in the browser.
  - The default address is `https://place.braintrinity.com`. Addresses must be `https`, or `http` on this computer only.
  - A token is kept with the address that approved it and is sent nowhere else.
- Codex hooks are global: trust the place hook in `/hooks`, and allow `$place` to run outside the sandbox (`/permissions` → "Ask for approval", or `approval_policy = "on-request"`).
- Removal: run `disconnect` yourself at a terminal, then `claude plugin uninstall brain-place@brain-place` or `place-agent skill remove`, then delete `~/.place-agent`.

License: MIT.
