#!/usr/bin/env node
// The e2e launcher: the hub, on a fake host, with a transcript already in it (ADR 0014).
//
// Playwright starts this as its `webServer`. It seeds first and binds second, so the `url` check
// only succeeds once the events exist: there is no window in which a spec could attach to a
// session nothing has written to yet. Everything it runs is real except the machine — the fake
// hostd, the fake pi, and the hub's own translator and server.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { claudeHarness } from "@stigmergy-dev/harness-claude";
import { piArgv, piHarness } from "@stigmergy-dev/harness-pi";
import {
  adoptSessions,
  createHubServer,
  createSession,
  EventLog,
  HarnessRegistry,
  MAX_PAGE,
  openDatabase,
  setSessionStatus,
} from "@stigmergy-dev/hub";
import {
  FakeHost,
  fakeClaudeCompanion,
  fakePiEnv,
  HostdClient,
  isolate,
} from "@stigmergy-dev/testing";
import { SEED_DIR, SEED_HARNESS, SEED_HOST, SEED_TURNS, seedPrompt } from "../e2e/seed.ts";

const PORT = 4173;
/** What the page presents in its `hello`. Fixed, so a failing run can be poked by hand. */
const TOKEN = "e2e";
const WEB_ROOT = resolve(import.meta.dirname, "..", "packages", "web", "build");

const page = join(WEB_ROOT, "200.html");
if (!existsSync(page)) {
  console.error(`serve-e2e: no ${page}. Run \`pnpm build:web\` first.`);
  process.exit(1);
}

// A private HOME and XDG dirs, and the fake harnesses first on PATH: the run must not read a
// machine's own Stigmergy state, and `pi` here is always the fake (ADR 0012).
const iso = isolate();
const cwd = join(iso.dir, SEED_DIR);
mkdirSync(cwd, { recursive: true });

const host = new FakeHost({
  stateDir: join(iso.dir, "hostd"),
  roots: [iso.home],
  env: iso.env,
  cwd: iso.home,
  stopGraceMs: 500,
});
const hostd = await HostdClient.open(host.connect());
const db = openDatabase(join(iso.dir, "hub.db"));
const log = new EventLog(db);

// The claude harness ships the SDK companion, which needs a build and the Agent SDK on the host; a
// spec drives the fake companion instead (ADR 0012), installed by the hub's own path so the install,
// the hash and the spawn are the real ones. `detect` is overridden with it: the probe answers for the
// Agent SDK (ADR 0034), so a fake host states what that probe would have said rather than running it.
const claudeBundle = join(iso.dir, "claude-fake.mjs");
writeFileSync(claudeBundle, fakeClaudeCompanion());
const registry = new HarnessRegistry([
  piHarness,
  {
    ...claudeHarness,
    detect: () => ({ installed: true, version: "0.0.0-fake-sdk" }),
    companion: { name: "claude", bundle: () => readFileSync(claudeBundle) },
  },
]);

const session = createSession(db, { host: SEED_HOST, harness: SEED_HARNESS, cwd });
await hostd.call("relay.spawn", {
  sessionId: session.id,
  argv: piArgv(),
  cwd,
  env: fakePiEnv(iso.dir),
});

/** Poll until `test` answers something, which is how this script waits on the log. */
async function until(test) {
  for (let attempt = 0; attempt < 500; attempt += 1) {
    const found = test();
    if (found !== undefined) return found;
    await new Promise((done) => setTimeout(done, 20));
  }
  throw new Error(`serve-e2e: nothing landed after ${SEED_TURNS} seeded turns`);
}

/** The events of this session after `seq`, read the way a client reads them. */
function since(seq) {
  return log.page({ sessionId: session.id, after: seq, limit: MAX_PAGE }).events;
}

// Seed with a driver of its own, not with the server's: the server is not listening yet, and the
// transcript has to be there before it does (ADR 0025). The driver persists its raw offset with
// every batch, so the server's adoption picks the log up exactly where this one stopped.
const drivers = adoptSessions({ db, log, relay: hostd, registry });
for (let turn = 1; turn <= SEED_TURNS; turn += 1) {
  const from = log.tail(session.id);
  await hostd.call("relay.input", {
    sessionId: session.id,
    frame: JSON.stringify({ type: "prompt", message: seedPrompt(turn) }),
  });
  // The fake pi's turn answers "Hello world" and then holds a `select` card until it is answered.
  const card = await until(() => since(from).find((event) => event.type === "permission"));
  await hostd.call("relay.input", {
    sessionId: session.id,
    frame: JSON.stringify({
      type: "extension_ui_response",
      id: card.id,
      value: card.options?.[0]?.value ?? "Allow",
    }),
  });
  await until(() =>
    since(card.seq).find((event) => event.type === "status" && event.status === "idle"),
  );
}
for (const driver of drivers.values()) await driver.stop();
// The row is live state the server broadcasts, and the seeding driver had no server to broadcast
// to: say what the sessions are doing now, which is nothing.
setSessionStatus(db, session.id, "idle");

const hub = await createHubServer({
  db,
  log,
  host: hostd,
  registry,
  hostName: SEED_HOST,
  token: TOKEN,
  webRoot: WEB_ROOT,
  bind: process.env.BIND ?? "127.0.0.1",
  port: PORT,
});

console.log(`serve-e2e: ${hub.url}, one session, ${log.tail(session.id)} events`);

let closing;
function close() {
  closing ??= (async () => {
    await hub.close();
    hostd.close();
    await host.close();
    db.close();
    await iso.cleanup();
  })();
  return closing;
}

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => {
    void close().then(
      () => process.exit(0),
      (error) => {
        console.error(`serve-e2e: ${error instanceof Error ? error.message : String(error)}`);
        process.exit(1);
      },
    );
  });
}
