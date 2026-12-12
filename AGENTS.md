# Agent guidance

This repository is built by agents working with the operator, and this file is what every session is
expected to know before it touches anything. Read [docs/north-star.md](docs/north-star.md) for what the
product is, [docs/architecture.md](docs/architecture.md) for how it is put together, and
[docs/decisions/](docs/decisions/) for the choices already made.

**Core components are decided by the operator, not by an agent.** The relay, hostd, the event log,
sessions, a harness translator, the memory graph and the client's data flow each start from a short
written proposal — the shape, the alternatives, what it locks in — and wait for a decision. Scoped
work inside a decided shape is delegated. This is published work: every core choice has to be one
somebody can stand behind, not one that was convenient at the time.

## Words

- **Harness**, not runtime or adapter: the thing that wraps a model into an agent (Pi, Claude Code,
  OpenCode). Stigmergy is a meta-harness: it spawns harnesses and never runs the loop.
- **Session** is incidental; the **work item** is the atom.
- **The trace** is the event log plus the graph. **Stigmergy holds the map**; the agent is a row in it.

## The invariants

These are not preferences. Changing one means changing
[docs/architecture.md](docs/architecture.md) in a pull request first, not working around it.

**Transcript and state**

- The hub's `event` table is the only transcript: no in-memory ring, no trimming, no history fill, no
  re-fetch from the agent. Clients page through `events(after | before, limit)` and nothing else.
- The relay's raw log is append-only, and the hub's position in it is `raw_offset`. Translation is a
  pure function of raw frames, so `reindex` must always reproduce the same events.
- Durable state lives in SQLite on the hub, or on disk next to the relay. Never only in memory.
- The hub mints session ids (`<host>:<uuid>`). Nothing durable is keyed by a harness's id or a host's
  local id.

**Hub and host**

- hostd exposes only the operations in [docs/architecture.md](docs/architecture.md#hostd-the-fixed-basic-operations).
  A harness, forge, tracker or recipe that wants a new host operation means the design is wrong: raise
  it, don't add it.
- Anything that can run on the hub does. Host-side is the relay, hostd and harness companions.
- hostd and companions are versioned by content hash, and the hub supports protocol N and N-1. No
  change may require restarting a running session.

**Slots**

- Harnesses share only `@stigmergy-dev/protocol` and the capability list. No base class, no shared
  "agent" abstraction: parity is each harness's own work.
- The client never branches on a harness, forge or tracker name. It branches on capabilities and on
  event and tool shape.
- Write an interface after two implementations, not before; the third one is expected to change it.

**Product**

- Work items are derived, never entered: branch, ticket reference, pull request. No UI asks the
  operator to link things by hand.
- A memory write passes the three-part test — expensive to rediscover, true until a named condition
  changes, likely to matter beyond this task — and a finding carries its conditions.
- Anything a harness cannot bridge is "reported, not answerable". Show it honestly; never fake it and
  never hide it.
- Every default works on a fresh machine. If it only works on the machine it was written on, it does
  not belong here.

**This is a public repository from its first commit.** No personal paths, hostnames, domains, handles,
mailboxes or real session screenshots. `pnpm guards` fails on the shapes it knows — a home directory, a
personal checkout directory, one personal handle, consumer mailbox domains — and it reads text files, so
a screenshot is never scanned. Treat it as a backstop for an accidental `git add`, not as review:
whatever it does not cover is still yours to check. A guard failure is a real failure.

## Commands

```sh
pnpm install --frozen-lockfile
pnpm check          # typecheck, the root TypeScript (e2e), Biome, Vitest
pnpm test:e2e       # Playwright; needs `pnpm build:web` and Docker
pnpm guards         # the denylist over tracked files
pnpm format         # Biome --write, before `pnpm check`
```

- Node 26 is the floor (`.nvmrc` and `engines`), and CI runs it: it is the only supported line until
  another LTS lands, and every line in the matrix has to pass. pnpm's version comes from
  `packageManager`.
- **Biome formats Markdown too, including code fences.** Run `pnpm format` before `pnpm check`, or the
  lint step will fail on a file you only edited by hand.
- Lint fails on warnings. That is deliberate; fix it rather than narrowing the check.

## Tests

- **Never drive a real agent in a test.** `@stigmergy-dev/testing` has fake harnesses (`pi`,
  `claude-host`, and a `claude` CLI that refuses everything), an
  in-process fake hostd, and `isolate()` /
  `useIsolation()`, which gives a test a private `HOME` and XDG directories plus an environment with
  the fakes first on `PATH`.
- Anything that starts a process or reads Stigmergy state uses isolation. A test that shares a state
  directory interferes with another one, and the log never says who did it.
- e2e runs the built web package against a real hub started by `scripts/serve-e2e.mjs`, on a fake
  host with a seeded transcript, at 390×844 and 1536×960, in a container with no `~/.config/stigmergy`.
  It asserts that absence, so a default that only works on a set-up machine cannot pass.
- If the guard trips on something legitimate, rename the thing. Widening the rule is how the guard
  stops being worth having.

## Repo map

```
packages/     the workspace: protocol, hub, hostd, memory, web, harnesses, forges, trackers, testing
docs/         north star, architecture, decisions (one numbered record per choice)
e2e/          Playwright specs
scripts/      the guard and the e2e hub launcher
```

A decision changes through a new record that supersedes the old one, never by editing it. Add
`docs/decisions/NNNN-slug.md` with the next number.

## LEARNINGS.md

[LEARNINGS.md](LEARNINGS.md) holds what a session learned that the next one should not have to work out
again — but only when it passes the three-part test. Treat it as a rail: a prose condition and a link
are discipline, not a mechanism, because nothing reads them, nothing records which session or commit an
entry came from, and nothing ever says whether it worked. The trace in
[architecture § Memory](docs/architecture.md#memory) is where this belongs, with provenance the hub
fills in and conditions it can check, and this file goes away once that lands. Do not build anything
that depends on it.
