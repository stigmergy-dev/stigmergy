# The claude harness

Two halves, sharing nothing with pi beyond `@stigmergy-dev/protocol` (G8).
[`src/hub/`](../../packages/harnesses/claude/src/hub) holds the capability list, the spawn, the
command mapping and the translator from the companion's frames;
[`src/host/`](../../packages/harnesses/claude/src/host) holds the companion — the Agent SDK's
`query()`, owned by a process under a relay instead of by the hub (ADR 0032).

## The hub half

- **Thirteen capabilities, and the evidence for each is in ADR 0032.** `thinkingLevels` is absent on
  purpose: effort levels exist per model, but nothing in this build can produce the list a picker
  would show, and a control that cannot fill itself is worse than no control.
- **`spawn()` returns the companion's argv and never a companion hash.** The hub is the only party
  holding the bytes it installed, so it attaches `companion: {name, hash}` to the spec itself; a
  harness naming a hash it could not check would be a version string with no meaning.
- **The hub builds the bundle and installs it by hash.** `pnpm build:companions` writes one file
  (`dist/claude.mjs`, tsdown, ADR 0003 and 0033); the harness hands the hub its bytes, the hub hashes
  them, `companion.install`s them and names the hash on the spawn. A build that has not run is refused
  with the command that fixes it, and the harness is not offered to a client until it has — a harness
  that only works after someone runs a build is not installed.
- **The operator's own turn is read from the `in` side of the log.** A prompt is a record the hub
  wrote, and the CLI's echo of it is not the transcript's source (ADR 0023): the words survive a
  reindex because they were never taken from the agent.
- **`steer` is `interrupt`, then the prompt** — a new turn, and the client's copy says so. The CLI has
  no way to fold a message into a running turn, so claiming otherwise in the UI would be a lie about
  what happened.
- **A question's answer travels by index.** The hub's card carries no question text (its answers are
  keyed by question and option index), so the command sends `{answers: {q0: "o1"}}` and the
  companion — which holds the questions — rewrites it into the CLI's `{question text: label}`.
- **The translator uses the ids the frames carry** (a permission's uuid, a tool call's `toolu_…`, a
  message's `msg_…`) and mints from the record offset where none exists, which is what makes a
  reindex reproduce a transcript rather than resemble one. It adds a `mode` event for the permission
  mode's two writers, and one named notice per record type it cannot draw.

## Installing the Agent SDK

A claude session needs the **Agent SDK**, not the `claude` CLI — the SDK runs its own vendored CLI, so
a host can have either without the other (ADR 0034). This repository never depends on the SDK and
never installs it: one copy per host, by a recipe, into the path both halves of this harness derive
(`packages/harnesses/claude/src/shared/sdk.ts`):

```sh
npm install --prefix "${XDG_DATA_HOME:-$HOME/.local/share}/stigmergy/harnesses/claude/sdk" \
  @anthropic-ai/claude-agent-sdk
```

- **The hub's probe answers for that package.** It is an argv hostd runs on the host, computing the
  path from that host's own environment and printing the SDK's version; when it resolves nothing the
  harness is not offered at all, instead of offered and then refused.
- **The companion loads it from the same path**, `createRequire(<base>)` first and its own neighbours
  second (a checkout with the SDK in its `node_modules`), and an unresolvable SDK is one `host_error`
  naming both places and the command above.
- **Authentication is the host's**: `ANTHROPIC_API_KEY` in the relay's environment — which is hostd's
  — or the CLI's stored login. A key is never passed on a command line, and the hub never holds one.

## The companion

Its frames are the vocabulary in `CLAUDE_FRAME_TYPES`
([`packages/testing/src/fake-claude/env.ts`](../../packages/testing/src/fake-claude/env.ts)), and the
fake companion the hub's tests drive writes the same ones. A new frame is a change to that list, the
fake, this companion and the translator in one pull request.

Rules carried over from v0.1, each with the test that now holds it:

- **The first prompt goes straight in.** In streaming-input mode the CLI emits `system/init` only
  after it holds a user record, so gating the first prompt on the id init carries is a deadlock that
  costs the first turn its whole timeout. Frames before init carry an empty `session_id`.
  (`host.test.ts` § a turn)
- **A permission is settled before it resolves.** The `canUseTool` closure waits; the settlement
  frame is written first, then the SDK's promise resolves, so a client attaching later drops a card
  nothing waits on. Every path settles: the operator's answer, the CLI aborting the request, an
  interrupt, a shutdown, and the exit. (`host.test.ts` § a permission)
- **A skill's expansion is waited for at most two seconds.** The expanded `SKILL.md` is written only
  to the CLI's transcript, so the companion reads a 2 MB tail on a 100 ms poll behind a deadline; the
  lookup is a promise in the output queue, raced with the deadline, so a wedged lookup costs its own
  slot and not the deltas behind it. A miss writes no frame. (`host.test.ts`,
  `transcript.test.ts`)
- **Busy is counted, not toggled.** A message sent while a turn runs is queued by the CLI for the
  next turn, so one prompt is one `result`; the companion stays busy between them rather than
  reporting idle in the gap the relay's reap and the hub's idle sweep watch. (`host.test.ts`)
- **Nothing leaves early.** stdout under the relay is a pipe, so every exit waits for the writes to
  drain, and a stop waits for the query to finish before it exits: the `host_error` that says the SDK
  is missing and the `host_exit` that ends the transcript are written this way and would otherwise be
  lost. (`main.ts`)
- **The MCP config is a path.** The SDK's `mcpServers` option becomes an inline `--mcp-config '<json>'`
  and prints the bearer token in `ps`; the file refers to `${STIGMERGY_MCP_TOKEN}` and
  `strictMcpConfig` is not set, so the operator's own servers still load. (`host.test.ts` § starting
  the query)
- **The deferred-builtins line is this harness's.** Tool search defers `Agent`, `AskUserQuestion` and
  `ListAgents` without listing them as deferred, so the model concludes it cannot spawn a subagent.

## What this harness does not build

- **A desk prompt.** Headless claude has no dialog on the host's screen. The SDK's
  `request_user_dialog` is the opposite: the CLI asks _us_ to render it, and fails closed on absence,
  so a `dialogKind` we do not declare is never emitted and its flow takes its own default.
- **Thinking levels.** Effort levels exist per model, but nothing in this build can produce the
  list the picker would show, so the capability waits for its own slice (ADR 0032 § the choices).

## What it reuses instead of inventing

- **The protocol's own question card.** `AskUserQuestion` reaches `canUseTool` like any other tool, so
  its card is a `question` event and its answer travels as `permission_response` with
  `updatedInput`, which merges over the tool's input — `{...input, answers}` is exactly what the CLI
  reads. `annotations` (a note attached to a preview selection) are not sent: this build's card has
  no field to type one into.
- **hostd's companion install.** The bundle goes in with `companion.install` and is named on the
  spawn spec, which is all hostd grows for it (G5): adoption, reindex, `relay.read`, the exit record
  and `stop` work untouched, because the relay sees a process and not a harness.
