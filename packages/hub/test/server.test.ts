import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { claudeHarness } from "@stigmergy-dev/harness-claude";
import { PI_CAPABILITIES, piArgv, piHarness } from "@stigmergy-dev/harness-pi";
import {
  type ClientMessage,
  type Harness,
  type HubFrame,
  MAX_RECORD_BYTES,
  mintSessionId,
  type RawRecord,
  type SessionEvent,
  type SessionId,
  type StoredEvent,
} from "@stigmergy-dev/protocol";
import {
  FakeHost,
  fakeClaudeCompanion,
  HostdClient,
  type Isolation,
  useIsolation,
} from "@stigmergy-dev/testing";
import { afterEach, describe, expect, it } from "vitest";
import { type RawData, WebSocket } from "ws";
import {
  createHubServer,
  createSession,
  type Database,
  EventLog,
  getSession,
  HarnessRegistry,
  type HubServer,
  inputParts,
  listQueue,
  MAX_PAGE,
  openDatabase,
  type SessionRecord,
} from "../src/index.ts";

// The server's contract (ADR 0010): one WebSocket per client, every request answered once with its
// own id, a follow that catches up from the log before it streams, and a client told the truth
// about what a harness can do. Everything here goes through the real server over a real WebSocket,
// against the fake host and the fake pi, so a protocol that only passes a unit test cannot pass.

type Stored<T extends SessionEvent["type"]> = Extract<StoredEvent, { type: T }>;
type Frame<T extends HubFrame["type"]> = Extract<HubFrame, { type: T }>;

/** The events of one kind, narrowed, so a test reads as one sentence. */
function kinds<T extends SessionEvent["type"]>(events: StoredEvent[], type: T): Stored<T>[] {
  return events.filter((event): event is Stored<T> => event.type === type);
}

interface Fixture {
  iso: Isolation;
  host: FakeHost;
  client: HostdClient;
  db: Database;
  log: EventLog;
  hub: HubServer;
  session: SessionRecord;
}

let fixture: Fixture | undefined;
const wires: Wire[] = [];

afterEach(async () => {
  await fixture?.hub.close();
  for (const wire of wires.splice(0)) wire.terminate();
  fixture?.client.close();
  await fixture?.host.close();
  fixture?.db.close();
  fixture = undefined;
});

interface OpenOptions {
  /** What the hub carries. Default: the real registry, with pi. */
  registry?: HarnessRegistry;
  /** Start the fake pi. Absent: the session has no relay, so it is left `exited` to have no driver. */
  spawn?: boolean;
  /** Write a small web build into the isolation and serve it. */
  web?: boolean;
  /** Minutes of quiet before an idle agent is stopped. Absent: the server's default, which is off. */
  idleCloseMinutes?: number;
  /**
   * Events the log already holds when the server starts, as a restart would find them. Only
   * meaningful with `spawn: false`: a driver truncates to its checkpoint and derives its own events,
   * so a seeded transcript would be re-derived rather than read (ADR 0027).
   */
  seeded?: SessionEvent[];
}

/** A hub with one session on the fake host, listening on a free loopback port. */
async function open(options: OpenOptions = {}): Promise<Fixture> {
  const iso = useIsolation();
  const host = FakeHost.forIsolation(iso, { stopGraceMs: 200 });
  const client = await HostdClient.open(host.connect());
  const db = openDatabase(join(iso.dir, "hub.db"));
  const log = new EventLog(db);
  const session = createSession(db, {
    host: "box",
    harness: "pi",
    cwd: iso.home,
    // A session with no relay is left `exited`: adoption starts a driver for everything else.
    status: options.spawn === false ? "exited" : "starting",
  });
  if (options.spawn !== false) {
    await client.call("relay.spawn", { sessionId: session.id, argv: piArgv(), cwd: iso.home });
  }
  if (options.seeded !== undefined) {
    log.commit(
      session.id,
      options.seeded.map((event, index) => ({ event, ts: 1_000 + index })),
    );
  }
  const webRoot = options.web === true ? writeWebBuild(iso.dir) : undefined;
  const hub = await createHubServer({
    db,
    log,
    host: client,
    registry: options.registry ?? new HarnessRegistry(),
    hostName: "box",
    ...(webRoot === undefined ? {} : { webRoot }),
    ...(options.idleCloseMinutes === undefined
      ? {}
      : { idleCloseMinutes: options.idleCloseMinutes }),
  });
  fixture = { iso, host, client, db, log, hub, session };
  return fixture;
}

/** A build with one page and one asset, and no page for anything else. */
function writeWebBuild(dir: string): string {
  const root = join(dir, "build");
  mkdirSync(root, { recursive: true });
  writeFileSync(join(root, "200.html"), "<!doctype html><title>the app</title>\n");
  writeFileSync(join(root, "app.js"), "export {};\n");
  return root;
}

/** Every `in` record of the session's raw log: what reached the agent, as the host wrote it down. */
function inputFrames(opened: Fixture): RawRecord[] {
  const path = opened.host.logPath(opened.session.id);
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8")
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => JSON.parse(line) as RawRecord)
    .filter((record) => "dir" in record && record.dir === "in");
}

/** A client on the wire: what came back, and a way to wait for a frame. */
class Wire {
  readonly socket: WebSocket;
  readonly frames: HubFrame[] = [];
  readonly closed: Promise<void>;
  readonly #waiters: (() => void)[] = [];

  constructor(socket: WebSocket) {
    this.socket = socket;
    socket.on("message", (data) => {
      this.frames.push(JSON.parse(textOf(data)) as HubFrame);
      for (const wake of this.#waiters.splice(0)) wake();
    });
    this.closed = new Promise<void>((resolve) => socket.once("close", () => resolve()));
  }

  send(message: ClientMessage | { type: "hello"; token: string }): void {
    this.socket.send(JSON.stringify(message));
  }

  /** Resolve once the frames so far satisfy `done`. */
  async until(done: (frames: HubFrame[]) => boolean): Promise<void> {
    while (!done(this.frames)) {
      await new Promise<void>((resolve) => this.#waiters.push(resolve));
    }
  }

  of<T extends HubFrame["type"]>(type: T): Frame<T>[] {
    return this.frames.filter((frame): frame is Frame<T> => frame.type === type);
  }

  /** The events this client saw, in the order they arrived. */
  get events(): StoredEvent[] {
    return this.of("event").map((frame) => frame.event);
  }

  terminate(): void {
    this.socket.terminate();
  }
}

async function connect(hub: HubServer, token: string = hub.token): Promise<Wire> {
  const socket = new WebSocket(hub.wsUrl);
  await new Promise<void>((resolve, reject) => {
    socket.once("open", resolve);
    socket.once("error", reject);
  });
  const wire = new Wire(socket);
  wires.push(wire);
  wire.send({ type: "hello", token });
  return wire;
}

/** A connected client that has followed the session from its start, with the `ok` in hand. */
async function following(hub: HubServer, sessionId: SessionId, after = 0): Promise<Wire> {
  const wire = await connect(hub);
  await wire.until((frames) => frames.some((frame) => frame.type === "session"));
  wire.send({ type: "follow", id: 1, sessionId, after });
  await wire.until((frames) => frames.some((frame) => frame.type === "ok" && frame.id === 1));
  return wire;
}

/** One prompt, answered `ok` once the hub has written the frame to the agent. */
async function prompt(wire: Wire, sessionId: SessionId, id: number): Promise<void> {
  wire.send({ type: "command", id, sessionId, command: { type: "prompt", text: "Hello world" } });
  await wire.until((frames) => frames.some((frame) => frame.type === "ok" && frame.id === id));
}

/** Wait for one event, as a follower sees it arrive. */
async function untilEvent(wire: Wire, test: (event: StoredEvent) => boolean): Promise<void> {
  await wire.until((frames) => frames.some((frame) => frame.type === "event" && test(frame.event)));
}

/**
 * Wait for the driver to commit something nobody is following: the log is the only place such a
 * test can see the turn, and the driver reads and commits in its own loop.
 */
async function untilLogged(
  opened: Fixture,
  test: (events: StoredEvent[]) => boolean,
): Promise<void> {
  await untilTrue(() =>
    test(opened.log.page({ sessionId: opened.session.id, limit: MAX_PAGE }).events),
  );
}

/** Wait for something that happens off the wire, in a loop of the hub's own. */
async function untilTrue(test: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 1000; attempt += 1) {
    if (test()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("the condition never held");
}

describe("the hub's authentication", () => {
  it("refuses a hello with the wrong token, and closes", async () => {
    const opened = await open({ spawn: false });
    const wire = await connect(opened.hub, "not-the-token");
    await wire.until((frames) => frames.some((frame) => frame.type === "error"));

    expect(wire.of("error")[0]).toMatchObject({
      error: { code: "unauthorized" },
    });
    await wire.closed;
    expect(wire.socket.readyState).toBe(WebSocket.CLOSED);
    // Nothing else came: a refused connection learns nothing about the hub's sessions.
    expect(wire.of("session")).toEqual([]);
  });

  it("hands a local page the token it has to present", async () => {
    const opened = await open({ spawn: false });
    const response = await fetch(`${opened.hub.url}/token`);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/plain");
    expect(await response.text()).toBe(opened.hub.token);
    // A hub with no web build serves no page, so a path that is not the token is a 404.
    expect((await fetch(`${opened.hub.url}/sessions/whatever`)).status).toBe(404);
  });
});

describe("reading the log", () => {
  it("answers an events page for a session with no events", async () => {
    const opened = await open({ spawn: false });
    const wire = await connect(opened.hub);

    wire.send({ type: "events", id: 1, query: { sessionId: opened.session.id } });
    await wire.until((frames) => frames.some((frame) => frame.type === "page"));
    expect(wire.of("page")[0]?.page).toEqual({
      sessionId: opened.session.id,
      events: [],
      tail: 0,
      older: false,
      newer: false,
    });

    // A session this hub does not have is `not-found`, not an empty page: the two read differently.
    wire.send({ type: "events", id: 2, query: { sessionId: mintSessionId("box") } });
    await wire.until((frames) => frames.some((frame) => frame.type === "error" && frame.id === 2));
    expect(wire.of("error")[0]).toMatchObject({ error: { code: "not-found" } });
  });

  it("refuses a cursor that is not a position", async () => {
    const opened = await open({ spawn: false });
    const wire = await connect(opened.hub);

    const cursors = [{ after: Number.NaN }, { after: -1 }, { before: 0.5 }];
    for (const [index, cursor] of cursors.entries()) {
      const id = index + 1;
      wire.send({ type: "events", id, query: { sessionId: opened.session.id, ...cursor } });
      await wire.until((frames) =>
        frames.some((frame) => frame.type === "error" && frame.id === id),
      );
    }
    expect(wire.of("error")).toHaveLength(3);
    for (const error of wire.of("error")) expect(error.error.code).toBe("bad-request");
  });
});

describe("following a session", () => {
  it("streams a turn to a follower that was already attached", async () => {
    const opened = await open();
    const wire = await following(opened.hub, opened.session.id);

    await prompt(wire, opened.session.id, 2);
    await untilEvent(wire, (event) => event.type === "permission");

    const seen = wire.events;
    // In `seq` order, each `seq` once: `seq` is a cursor, so a repeated or reordered frame is the
    // one thing a client cannot repair without following again (ADR 0022).
    const seqs = seen.map((event) => event.seq);
    expect(seqs).toEqual([...seqs].sort((left, right) => left - right));
    expect(new Set(seqs).size).toBe(seqs.length);

    const messages = kinds(seen, "message");
    const user = messages.find((event) => event.role === "user");
    const assistant = messages.find((event) => event.role === "assistant");
    expect(user).toMatchObject({ role: "user", text: "Hello world" });
    expect(assistant).toMatchObject({ role: "assistant", text: "Hello world" });
    expect(kinds(seen, "status").map((event) => event.status)).toContain("running");
    expect(kinds(seen, "delta").map((event) => event.text)).toEqual(["Hello ", "world"]);
    expect(kinds(seen, "tool")).toContainEqual(
      expect.objectContaining({ id: "t1", name: "bash", status: "running" }),
    );
    expect(kinds(seen, "permission")).toContainEqual(
      expect.objectContaining({ id: "ui1", title: "Allow dangerous command?" }),
    );

    // The order the client saw, which is the order it applies them in: what it wrote, the turn
    // starting, the reply streaming, the tool, and the card the turn waits on.
    const at = (test: (event: StoredEvent) => boolean): number => seen.findIndex(test);
    const order = [
      at((event) => event.type === "message" && event.role === "user"),
      at((event) => event.type === "status"),
      at((event) => event.type === "delta"),
      at((event) => event.type === "message" && event.role === "assistant"),
      at((event) => event.type === "tool"),
      at((event) => event.type === "permission"),
    ];
    expect(order).toEqual([...order].sort((left, right) => left - right));
    expect(order[0]).toBeGreaterThanOrEqual(0);

    // No second transcript: for every event the log still holds, the client's copy came from the
    // log and is the log's. The deltas are the one thing it does not hold — the message that ended
    // them replaced them in the same transaction (ADR 0024).
    const stored = opened.log.page({ sessionId: opened.session.id, limit: MAX_PAGE }).events;
    const kept = new Set(stored.map((event) => event.seq));
    expect(seen.filter((event) => kept.has(event.seq))).toEqual(stored);
    expect(kinds(seen, "delta").length).toBeGreaterThan(0);
    expect(kinds(stored, "delta")).toEqual([]);
  }, 30_000);

  it("catches a follower up from the log, with no gap and no duplicate", async () => {
    const opened = await open();
    // A first client drives the turn without following it, so the log is the only place the
    // transcript has ever been.
    const first = await connect(opened.hub);
    await prompt(first, opened.session.id, 1);
    await untilLogged(opened, (events) => events.some((event) => event.type === "permission"));

    const second = await following(opened.hub, opened.session.id);
    expect(second.events).toEqual(
      opened.log.page({ sessionId: opened.session.id, limit: MAX_PAGE }).events,
    );
  }, 30_000);

  it("pages the log rather than stopping at the first page", async () => {
    const opened = await open({ spawn: false });
    const count = MAX_PAGE + 50;
    for (let index = 0; index < count; index += 1) {
      opened.log.append(opened.session.id, { type: "notice", level: "info", message: `n${index}` });
    }

    const wire = await following(opened.hub, opened.session.id);
    expect(wire.events.map((event) => event.seq)).toEqual(
      Array.from({ length: count }, (_, index) => index + 1),
    );
    expect(wire.events.at(-1)).toMatchObject({ type: "notice", message: `n${count - 1}` });
  }, 30_000);

  it("stops streaming once the client unfollows, and keeps streaming to the others", async () => {
    const opened = await open();
    const watcher = await following(opened.hub, opened.session.id);
    const leaver = await following(opened.hub, opened.session.id);
    leaver.send({ type: "unfollow", id: 2, sessionId: opened.session.id });
    await leaver.until((frames) => frames.some((frame) => frame.type === "ok" && frame.id === 2));

    await prompt(leaver, opened.session.id, 3);

    await untilEvent(watcher, (event) => event.type === "permission");
    expect(leaver.events).toEqual([]);
    expect(watcher.events.length).toBeGreaterThan(0);
  }, 30_000);
});

describe("taking a command", () => {
  it("answers a card and streams what the agent did with the answer", async () => {
    const opened = await open();
    const wire = await following(opened.hub, opened.session.id);
    await prompt(wire, opened.session.id, 2);
    await untilEvent(wire, (event) => event.type === "permission");

    wire.send({
      type: "command",
      id: 3,
      sessionId: opened.session.id,
      command: { type: "permission", id: "ui1", value: "Allow" },
    });
    await wire.until((frames) => frames.some((frame) => frame.type === "ok" && frame.id === 3));
    await wire.until((frames) =>
      frames.some(
        (frame) =>
          frame.type === "event" && frame.event.type === "status" && frame.event.status === "idle",
      ),
    );

    expect(kinds(wire.events, "permission-resolved")).toContainEqual(
      expect.objectContaining({ id: "ui1", decision: "Allow" }),
    );
    expect(kinds(wire.events, "status").map((event) => event.status)).toContain("idle");
  }, 30_000);

  it("refuses a command the harness has no capability for, before the agent sees it", async () => {
    // A hub carrying a pi that cannot switch permission mode: the control a client would hide is
    // refused here instead, so nothing reaches the agent even if it is asked for anyway.
    const narrowed = new HarnessRegistry([
      {
        ...piHarness,
        capabilities: PI_CAPABILITIES.filter((capability) => capability !== "permissionModes"),
      },
    ]);
    const opened = await open({ registry: narrowed });
    const wire = await connect(opened.hub);

    wire.send({
      type: "command",
      id: 1,
      sessionId: opened.session.id,
      command: { type: "mode", mode: "plan" },
    });
    await wire.until((frames) => frames.some((frame) => frame.type === "error" && frame.id === 1));

    expect(wire.of("error")[0]).toMatchObject({ error: { code: "unsupported" } });
    expect(inputFrames(opened)).toEqual([]);
  }, 30_000);

  it("refuses a terminal's input for a harness that has no terminal", async () => {
    const opened = await open();
    const wire = await connect(opened.hub);

    wire.send({
      type: "command",
      id: 1,
      sessionId: opened.session.id,
      command: { type: "input", text: "ls\n" },
    });
    await wire.until((frames) => frames.some((frame) => frame.type === "error" && frame.id === 1));

    // No capability gates a terminal's input, so the harness answers for itself — reported, not
    // answerable — and nothing is written to an agent that has no terminal.
    expect(wire.of("error")[0]).toMatchObject({ error: { code: "unsupported" } });
    expect(inputFrames(opened)).toEqual([]);
  }, 30_000);

  it("answers a reused id as a bad request, and drops a message it cannot read", async () => {
    const opened = await open({ spawn: false });
    const wire = await connect(opened.hub);

    wire.send({ type: "events", id: 1, query: { sessionId: opened.session.id } });
    await wire.until((frames) => frames.some((frame) => frame.type === "page" && frame.id === 1));
    wire.send({ type: "events", id: 1, query: { sessionId: opened.session.id } });
    await wire.until((frames) => frames.some((frame) => frame.type === "error" && frame.id === 1));
    expect(wire.of("error")[0]).toMatchObject({ error: { code: "bad-request" } });

    // Nothing arrived that could carry an id, so there is nothing to answer — and the connection
    // is still usable afterwards.
    wire.socket.send("not json");
    wire.send({ type: "events", id: 2, query: { sessionId: opened.session.id } });
    await wire.until((frames) => frames.some((frame) => frame.type === "page" && frame.id === 2));
    expect(wire.of("error")).toHaveLength(1);
  });
});

describe("the session frames", () => {
  it("snapshots every session on attach, and sends the row again when it changes", async () => {
    const opened = await open();
    const wire = await connect(opened.hub);
    await wire.until((frames) => frames.some((frame) => frame.type === "session"));

    expect(wire.of("session")).toHaveLength(1);
    expect(wire.of("session")[0]?.session).toEqual({
      id: opened.session.id,
      host: "box",
      harness: "pi",
      capabilities: [...PI_CAPABILITIES],
      cwd: opened.iso.home,
      title: basename(opened.iso.home),
      createdAt: opened.session.createdAt,
      status: "starting",
      busy: false,
    });

    // A client that follows is told the row as it stands, and then whenever it moves: the status
    // lives on the row rather than in the transcript, so it travels whole (docs/architecture.md
    // § Data model).
    wire.send({ type: "follow", id: 1, sessionId: opened.session.id, after: 0 });
    await wire.until((frames) => frames.some((frame) => frame.type === "ok" && frame.id === 1));
    await prompt(wire, opened.session.id, 2);
    await untilEvent(wire, (event) => event.type === "permission");
    wire.send({
      type: "command",
      id: 3,
      sessionId: opened.session.id,
      command: { type: "permission", id: "ui1", value: "Allow" },
    });
    await wire.until((frames) =>
      frames.some((frame) => frame.type === "session" && frame.session.status === "idle"),
    );

    const running = wire.of("session").find((frame) => frame.session.status === "running");
    expect(running?.session.busy).toBe(true);
    expect(getSession(opened.db, opened.session.id)?.status).toBe("idle");
  }, 30_000);
});

describe("the drivers", () => {
  it("keeps one whose loop ended, with the reason it ended", async () => {
    const opened = await open({ spawn: false });
    const session = createSession(opened.db, {
      host: "box",
      harness: "pi",
      cwd: opened.iso.home,
      status: "idle",
    });
    // A live relay, so the driver is following rather than finding no relay to read: the
    // connection is what this test then takes away.
    await opened.client.call("relay.spawn", {
      sessionId: session.id,
      argv: piArgv(),
      cwd: opened.iso.home,
    });
    // A second hub over the same database, with a connection this test can take away: the driver
    // it adopts is left where a restart would find it, with the fault on the driver (ADR 0025).
    const other = await createHubServer({
      db: opened.db,
      log: opened.log,
      host: opened.client,
      registry: new HarnessRegistry(),
      hostName: "box",
    });
    expect([...other.drivers.keys()]).toEqual([session.id]);

    opened.client.close();
    await untilTrue(() => other.drivers.get(session.id)?.failure !== undefined);
    expect(other.drivers.get(session.id)?.failure?.message).toContain("closed");
    await other.close();
  }, 30_000);
});

describe("serving the web build", () => {
  it("serves a file, falls back to 200.html for a route, and 404s a missing asset", async () => {
    const opened = await open({ spawn: false, web: true });

    const root = await fetch(`${opened.hub.url}/`);
    expect(root.status).toBe(200);
    expect(root.headers.get("content-type")).toContain("text/html");
    const page = await root.text();
    expect(page).toContain("the app");

    // An app route the build did not prerender is the fallback page, whatever its depth.
    const route = await fetch(`${opened.hub.url}/sessions/whatever`);
    expect(route.status).toBe(200);
    expect(route.headers.get("content-type")).toContain("text/html");
    expect(await route.text()).toBe(page);

    const asset = await fetch(`${opened.hub.url}/app.js`);
    expect(asset.status).toBe(200);
    expect(asset.headers.get("content-type")).toContain("text/javascript");

    // A missing asset stays missing: answering it with a page would hide the typo behind a blank
    // screen (ADR 0008).
    expect((await fetch(`${opened.hub.url}/missing.js`)).status).toBe(404);
  });
});

describe("the operator's queue", () => {
  it("holds a prompt typed during a turn, and sends it when the turn settles", async () => {
    const opened = await open();
    const wire = await following(opened.hub, opened.session.id);
    await prompt(wire, opened.session.id, 2);
    // The fake pi blocks on a permission card, so the turn is still in flight.
    await untilEvent(wire, (event) => event.type === "permission");

    wire.send({
      type: "command",
      id: 3,
      sessionId: opened.session.id,
      command: { type: "prompt", text: "and then this" },
    });
    await wire.until((frames) => frames.some((frame) => frame.type === "ok" && frame.id === 3));

    // It is the hub holding it, not the agent: the queue says so, and the transcript does not.
    expect(wire.of("queue").at(-1)?.items).toEqual([
      expect.objectContaining({ text: "and then this" }),
    ]);
    const texts = () =>
      kinds(opened.log.page({ sessionId: opened.session.id, limit: MAX_PAGE }).events, "message")
        .filter((event) => event.role === "user")
        .map((event) => event.text);
    expect(texts()).toEqual(["Hello world"]);

    // Answering the card settles the turn, and the queue goes down by itself.
    wire.send({
      type: "command",
      id: 4,
      sessionId: opened.session.id,
      command: { type: "permission", id: "ui1", value: "Allow" },
    });
    await untilLogged(opened, () => texts().length === 2);
    expect(texts()[1]).toBe("and then this");
    await wire.until(() => wire.of("queue").at(-1)?.items.length === 0);
  }, 30_000);

  it("sends one now on request, and refuses to send what is no longer waiting", async () => {
    const opened = await open();
    const wire = await following(opened.hub, opened.session.id);
    await prompt(wire, opened.session.id, 2);
    await untilEvent(wire, (event) => event.type === "permission");

    wire.send({
      type: "command",
      id: 3,
      sessionId: opened.session.id,
      command: { type: "prompt", text: "go now" },
    });
    await wire.until((frames) => frames.some((frame) => frame.type === "ok" && frame.id === 3));
    const item = wire.of("queue").at(-1)?.items[0];
    expect(item?.text).toBe("go now");

    // `steer` is pi's, so the hub takes the command and writes the prompt while the turn runs.
    wire.send({
      type: "command",
      id: 4,
      sessionId: opened.session.id,
      command: { type: "queueSteer", id: item?.id as string },
    });
    await wire.until((frames) => frames.some((frame) => frame.type === "ok" && frame.id === 4));
    await untilLogged(opened, (events) =>
      kinds(events, "message").some((event) => event.role === "user" && event.text === "go now"),
    );
    expect(wire.of("queue").at(-1)?.items).toEqual([]);

    // The same item, again: it is gone, and the hub says so rather than answering `ok`.
    wire.send({
      type: "command",
      id: 5,
      sessionId: opened.session.id,
      command: { type: "queueRemove", id: item?.id as string },
    });
    await wire.until((frames) => frames.some((frame) => frame.type === "error" && frame.id === 5));
    expect(wire.of("error").at(-1)?.error.code).toBe("not-found");
  }, 30_000);
});

describe("the idle sweep", () => {
  const MINUTES = 15;

  it("is off unless a window was asked for", async () => {
    const opened = await open();
    expect(await opened.hub.sweepIdle(Date.now() + 24 * 60 * 60_000)).toEqual([]);
  }, 20_000);

  it("stops a session that has been quiet, and never one with something to lose", async () => {
    const opened = await open({ idleCloseMinutes: MINUTES });
    const wire = await following(opened.hub, opened.session.id);
    await prompt(wire, opened.session.id, 2);
    // The card has to be up before it can be answered: the hub refuses an id it has not raised
    // (ADR 0030), so a test that answers early would fail rather than settle anything.
    await untilEvent(wire, (event) => event.type === "permission");
    wire.send({
      type: "command",
      id: 3,
      sessionId: opened.session.id,
      command: { type: "permission", id: "ui1", value: "Allow" },
    });
    await untilLogged(opened, (events) =>
      kinds(events, "status").some((event) => event.status === "idle"),
    );

    const later = Date.now() + (MINUTES + 1) * 60_000;
    // A client is watching, so nothing is stopped under it.
    expect(await opened.hub.sweepIdle(later)).toEqual([]);

    // Nobody is watching now, and the answer is unread: that is what the desk is for, so it stays.
    wire.send({ type: "unfollow", id: 5, sessionId: opened.session.id });
    await wire.until((frames) => frames.some((frame) => frame.type === "ok" && frame.id === 5));
    opened.db.prepare("update session set unread = 1 where id = ?").run(opened.session.id);
    expect(await opened.hub.sweepIdle(later)).toEqual([]);

    // Read it, and the same sweep stops the agent — leaving the row and the transcript alone.
    opened.db.prepare("update session set unread = 0 where id = ?").run(opened.session.id);
    expect(await opened.hub.sweepIdle(later)).toEqual([opened.session.id]);
    expect(getSession(opened.db, opened.session.id)?.status).toBe("exited");
    const notices = kinds(
      opened.log.page({ sessionId: opened.session.id, limit: MAX_PAGE }).events,
      "notice",
    );
    expect(notices.at(-1)?.message).toContain("nothing to do");
    // The transcript is still there: closing means stopping the process (G1).
    expect(
      kinds(opened.log.page({ sessionId: opened.session.id, limit: MAX_PAGE }).events, "message")
        .length,
    ).toBeGreaterThan(0);
  }, 30_000);
});

describe("answering a card", () => {
  // An answer is a frame written down the relay with no reply of its own: if the id is not a card
  // this session is waiting on, the agent has nothing to settle and the words vanish without a
  // trace. So the hub refuses what it cannot place (ADR 0030).
  const CARD: SessionEvent = {
    type: "permission",
    id: "ui-seeded",
    kind: "confirm",
    title: "Run a command",
  };

  it("refuses an answer for a card nobody raised", async () => {
    const opened = await open();
    const wire = await following(opened.hub, opened.session.id);
    await prompt(wire, opened.session.id, 2);
    // The turn is in flight, so an answer written now would reach the agent for real.
    await untilEvent(wire, (event) => event.type === "status" && event.status === "running");

    wire.send({
      type: "command",
      id: 3,
      sessionId: opened.session.id,
      command: { type: "permission", id: "ui-invented", value: "Allow" },
    });
    await wire.until((frames) => frames.some((frame) => frame.type === "error" && frame.id === 3));
    const refused = wire.of("error").find((frame) => frame.id === 3);
    expect(refused?.error.code).toBe("not-found");
    expect(refused?.error.message).toContain("ui-invented");
    // Nothing reached the agent: the frame would have been dropped there, silently.
    expect(JSON.stringify(inputFrames(opened))).not.toContain("ui-invented");
  }, 20_000);

  it("recognises a card the log already held when the hub started", async () => {
    // A restart empties the hub's memory while the agent is still blocked on the card it raised
    // before it, so the set of open cards is read back from the log (ADR 0030). `spawn: false` is
    // what a restart looks like here: no driver, so nothing truncates the log to a checkpoint.
    const opened = await open({ spawn: false, seeded: [CARD] });
    const wire = await following(opened.hub, opened.session.id);

    wire.send({
      type: "command",
      id: 2,
      sessionId: opened.session.id,
      command: { type: "permission", id: CARD.id, value: "Allow" },
    });
    await wire.until((frames) =>
      frames.some((frame) => (frame.type === "ok" || frame.type === "error") && frame.id === 2),
    );
    // The card is known, so the refusal is not `not-found`: the hub tried to write it down a relay
    // that this session does not have. That is the difference the log read makes.
    expect(wire.of("error").find((frame) => frame.id === 2)?.error.code).not.toBe("not-found");

    // And one it never raised is still refused, read back or not.
    wire.send({
      type: "command",
      id: 3,
      sessionId: opened.session.id,
      command: { type: "answer", id: "q-invented", answers: [] },
    });
    await wire.until((frames) => frames.some((frame) => frame.type === "error" && frame.id === 3));
    expect(wire.of("error").find((frame) => frame.id === 3)?.error.code).toBe("not-found");
  });

  it("refuses an answer for the wrong kind of card", async () => {
    // A desk prompt is reported, not answerable, and its id means nothing to a permission. Both are
    // tracked, so the guard has to read the kind and not only the id (ADR 0030).
    const opened = await open({
      spawn: false,
      seeded: [{ type: "desk-prompt", id: "desk1", kind: "confirm" }],
    });
    const wire = await following(opened.hub, opened.session.id);
    wire.send({
      type: "command",
      id: 5,
      sessionId: opened.session.id,
      command: { type: "permission", id: "desk1", value: "Allow" },
    });
    await wire.until((frames) => frames.some((frame) => frame.type === "error" && frame.id === 5));
    expect(wire.of("error").find((frame) => frame.id === 5)?.error.code).toBe("not-found");
  });

  it("lets a card the agent has given up on expire", async () => {
    // A timed-out permission raises no settlement event: the harness simply stops waiting. A card
    // that never expires would approve answers for a dialog nobody is holding, and keep the session
    // out of the idle sweep for as long as the hub runs.
    const expired: SessionEvent = {
      type: "permission",
      id: "ui-timed-out",
      kind: "confirm",
      title: "Run a command",
      timeoutMs: 1_000,
    };
    const minutes = 15;
    const opened = await open({ spawn: false, seeded: [expired], idleCloseMinutes: minutes });
    const wire = await following(opened.hub, opened.session.id);
    wire.send({
      type: "command",
      id: 6,
      sessionId: opened.session.id,
      command: { type: "permission", id: expired.id, value: "Allow" },
    });
    await wire.until((frames) => frames.some((frame) => frame.type === "error" && frame.id === 6));
    expect(wire.of("error").find((frame) => frame.id === 6)?.error.code).toBe("not-found");

    // And it is not something to lose, so the sweep may stop the agent it left behind — once nobody
    // is watching, which is what the sweep is for.
    wire.send({ type: "unfollow", id: 10, sessionId: opened.session.id });
    await wire.until((frames) => frames.some((frame) => frame.type === "ok" && frame.id === 10));
    opened.db
      .prepare("update session set status = 'idle', last_activity = ? where id = ?")
      .run(Date.now() - (minutes + 1) * 60_000, opened.session.id);
    expect(await opened.hub.sweepIdle(Date.now())).toEqual([opened.session.id]);
  }, 20_000);

  it("forwards an answer while the driver is still reading the raw log", async () => {
    // Adoption truncates the log to the checkpoint and re-derives from the raw frames (ADR 0027), so
    // a card can sit past that checkpoint and be missing from the log until the driver recovers it.
    // In that window absence is not evidence: the answer goes down rather than being refused, which
    // is the whole point of the read-back.
    const opened = await open();
    const wire = await following(opened.hub, opened.session.id);

    wire.send({
      type: "command",
      id: 7,
      sessionId: opened.session.id,
      command: { type: "permission", id: "ui-written-back", value: "Allow" },
    });
    await wire.until((frames) =>
      frames.some((frame) => (frame.type === "ok" || frame.type === "error") && frame.id === 7),
    );
    expect(wire.of("error").find((frame) => frame.id === 7)).toBeUndefined();

    // Once the driver has committed, the hub knows what this session has raised, and an id it never
    // raised is refused.
    await prompt(wire, opened.session.id, 8);
    await untilEvent(wire, (event) => event.type === "permission");
    wire.send({
      type: "command",
      id: 9,
      sessionId: opened.session.id,
      command: { type: "permission", id: "ui-after-catchup", value: "Allow" },
    });
    await wire.until((frames) => frames.some((frame) => frame.type === "error" && frame.id === 9));
    expect(wire.of("error").find((frame) => frame.id === 9)?.error.code).toBe("not-found");
  }, 20_000);

  it("forgets a card once it is settled", async () => {
    const opened = await open({ spawn: false, seeded: [CARD] });
    const wire = await following(opened.hub, opened.session.id);
    const settled: SessionEvent = {
      type: "permission-resolved",
      id: CARD.id,
      decision: "Allow",
    };
    opened.db
      .prepare("insert into event (session_id, seq, ts, kind, payload) values (?, ?, ?, ?, ?)")
      .run(opened.session.id, 99, 1, settled.type, JSON.stringify(settled));

    wire.send({
      type: "command",
      id: 4,
      sessionId: opened.session.id,
      command: { type: "permission", id: CARD.id, value: "Allow" },
    });
    await wire.until((frames) => frames.some((frame) => frame.type === "error" && frame.id === 4));
    expect(wire.of("error").find((frame) => frame.id === 4)?.error.code).toBe("not-found");
  });
});

describe("the queue's failure paths", () => {
  it("sends one message per settle, and keeps the rest waiting", async () => {
    const opened = await open();
    const wire = await following(opened.hub, opened.session.id);
    await prompt(wire, opened.session.id, 2);
    await untilEvent(wire, (event) => event.type === "permission");
    for (const [index, text] of ["first", "second"].entries()) {
      wire.send({
        type: "command",
        id: 10 + index,
        sessionId: opened.session.id,
        command: { type: "prompt", text },
      });
      await wire.until((frames) =>
        frames.some((frame) => frame.type === "ok" && frame.id === 10 + index),
      );
    }
    expect(
      wire
        .of("queue")
        .at(-1)
        ?.items.map((item) => item.text),
    ).toEqual(["first", "second"]);

    // The turn settles: exactly one goes down, and the other is still the hub's.
    wire.send({
      type: "command",
      id: 20,
      sessionId: opened.session.id,
      command: { type: "permission", id: "ui1", value: "Allow" },
    });
    const users = () =>
      kinds(opened.log.page({ sessionId: opened.session.id, limit: MAX_PAGE }).events, "message")
        .filter((event) => event.role === "user")
        .map((event) => event.text);
    await untilLogged(opened, () => users().includes("first"));
    expect(users()).not.toContain("second");
    expect(
      wire
        .of("queue")
        .at(-1)
        ?.items.map((item) => item.text),
    ).toEqual(["second"]);
  }, 30_000);

  it("puts a message back when the write to the agent fails", async () => {
    const opened = await open();
    const wire = await following(opened.hub, opened.session.id);
    await prompt(wire, opened.session.id, 2);
    await untilEvent(wire, (event) => event.type === "permission");
    wire.send({
      type: "command",
      id: 3,
      sessionId: opened.session.id,
      command: { type: "prompt", text: "keep me" },
    });
    await wire.until((frames) => frames.some((frame) => frame.type === "ok" && frame.id === 3));
    const item = wire.of("queue").at(-1)?.items[0];

    // hostd is gone, so the write cannot land at all: the hub tells the client it failed, and the
    // words are back where they were rather than being taken by a send that never happened.
    opened.client.close();
    wire.send({
      type: "command",
      id: 4,
      sessionId: opened.session.id,
      command: { type: "queueSteer", id: item?.id as string },
    });
    await wire.until((frames) => frames.some((frame) => frame.type === "error" && frame.id === 4));
    expect(wire.of("error").at(-1)?.error.code).toBe("failed");
    expect(listQueue(opened.db, opened.session.id).map((queued) => queued.text)).toEqual([
      "keep me",
    ]);
  }, 30_000);

  it("puts a message back when the agent refuses it, rather than swallowing it", async () => {
    const opened = await open();
    const wire = await following(opened.hub, opened.session.id);
    await prompt(wire, opened.session.id, 2);
    await untilEvent(wire, (event) => event.type === "permission");
    wire.send({
      type: "command",
      id: 3,
      sessionId: opened.session.id,
      command: { type: "prompt", text: "keep me" },
    });
    await wire.until((frames) => frames.some((frame) => frame.type === "ok" && frame.id === 3));

    // The relay is gone, so nothing can take the message: it stays in the queue, and the session
    // says once that it ended with words still waiting rather than dropping them.
    await opened.client.call("relay.stop", { sessionId: opened.session.id });
    await untilTrue(() => getSession(opened.db, opened.session.id)?.status === "exited");
    await untilTrue(
      () =>
        kinds(
          opened.log.page({ sessionId: opened.session.id, limit: MAX_PAGE }).events,
          "notice",
        ).filter((notice) => notice.message.includes("still waiting")).length === 1,
    );
    expect(listQueue(opened.db, opened.session.id).map((queued) => queued.text)).toEqual([
      "keep me",
    ]);
  }, 30_000);
});

describe("an answer nobody was watching", () => {
  it("marks the session unread, and following it is the read", async () => {
    const opened = await open();
    // A client that drives the session but does not follow it: nobody is watching the transcript.
    const wire = await connect(opened.hub);
    await wire.until((frames) => frames.some((frame) => frame.type === "session"));
    wire.send({
      type: "command",
      id: 2,
      sessionId: opened.session.id,
      command: { type: "prompt", text: "Hello world" },
    });
    await wire.until((frames) => frames.some((frame) => frame.type === "ok" && frame.id === 2));
    // The card is answered from the same unwatched connection, and the turn settles.
    await untilLogged(opened, (events) => kinds(events, "permission").length > 0);
    wire.send({
      type: "command",
      id: 3,
      sessionId: opened.session.id,
      command: { type: "permission", id: "ui1", value: "Allow" },
    });
    await untilLogged(opened, (events) =>
      kinds(events, "status").some((event) => event.status === "idle"),
    );
    await untilTrue(() => getSession(opened.db, opened.session.id)?.unread === true);

    // Following it is the read: the flag clears, and the row a follower gets says so.
    const reader = await following(opened.hub, opened.session.id);
    expect(getSession(opened.db, opened.session.id)?.unread).toBe(false);
    expect(
      reader
        .of("session")
        .map((frame) => frame.session.unread)
        .at(-1),
    ).not.toBe(true);
  }, 30_000);
});

describe("a prompt too long for one record", () => {
  it("reaches the agent whole, so the transcript has the prompt the operator typed", async () => {
    const opened = await open();
    const wire = await following(opened.hub, opened.session.id);
    const text = "look at this";
    // A prompt with an image is the case that reaches the limit: base64 in the JSON goes past
    // MAX_RECORD_BYTES, so the hub writes it as parts marked `more` (ADR 0009). A wiring mistake —
    // a dropped `more`, parts in the wrong order — would still pass `inputParts`'s unit test but
    // reach the agent as unparseable bytes.
    const image = "iVBORw0KGgo=".repeat(30_000);
    wire.send({
      type: "command",
      id: 2,
      sessionId: opened.session.id,
      command: {
        type: "prompt",
        text,
        images: [{ mimeType: "image/png", data: image, name: "shot.png" }],
      },
    });
    await wire.until((frames) => frames.some((frame) => frame.type === "ok" && frame.id === 2));

    // The translator only writes a user message when the record it read was one whole JSON frame.
    await untilLogged(opened, (events) =>
      events.some((event) => event.type === "message" && event.role === "user"),
    );
    const asked = kinds(
      opened.log.page({ sessionId: opened.session.id, limit: MAX_PAGE }).events,
      "message",
    ).find((event) => event.role === "user");
    expect(asked?.text).toBe(text);
    // And the agent itself is answering it, which it cannot do for a prompt it never read whole.
    await untilEvent(wire, (event) => event.type === "status" && event.status === "running");
  }, 30_000);
});

describe("a command's frame on the wire", () => {
  it("is one part when it fits, and parts that rejoin to the same JSON when it does not", () => {
    const frame = JSON.stringify({ type: "prompt", message: "Hello world" });
    expect(inputParts(frame)).toEqual([{ data: frame }]);

    // A prompt with images is the case that reaches the limit: base64 in the JSON is past it.
    const large = JSON.stringify({
      type: "prompt",
      message: "look",
      images: [{ data: "iVBORw0KGgo=".repeat(30_000) }],
    });
    const parts = inputParts(large);
    expect(parts.length).toBeGreaterThan(1);
    for (const part of parts) {
      expect(part.encoding).toBe("base64");
      expect(part.data.length).toBeLessThanOrEqual(MAX_RECORD_BYTES);
    }
    expect(parts.slice(0, -1).every((part) => part.more === true)).toBe(true);
    expect(parts.at(-1)?.more).toBeUndefined();

    const joined = Buffer.concat(parts.map((part) => Buffer.from(part.data, "base64"))).toString(
      "utf8",
    );
    expect(joined).toBe(large);
  });
});

describe("spawning a session", () => {
  it("lists pi as installed, spawns a session, and drives it to an answered card", async () => {
    const opened = await open({ spawn: false });
    const wire = await connect(opened.hub);
    await wire.until((frames) => frames.some((frame) => frame.type === "harnesses"));

    expect(wire.of("harnesses")[0]?.items).toContainEqual(
      expect.objectContaining({ name: "pi", installed: true, version: "0.0.0-fake" }),
    );
    // claude is carried but not offered: an isolated HOME has no Agent SDK, so the probe answers null
    // and a client is never shown a harness whose sessions cannot start (ADR 0034).
    expect(wire.of("harnesses")[0]?.items).toContainEqual(
      expect.objectContaining({ name: "claude", installed: false }),
    );

    wire.send({ type: "spawn", id: 1, harness: "pi", cwd: opened.iso.home });
    await wire.until((frames) =>
      frames.some((frame) => frame.type === "spawned" && frame.id === 1),
    );
    const spawned = wire.of("spawned").find((frame) => frame.id === 1);
    expect(spawned).toBeDefined();
    const sessionId = spawned?.sessionId as SessionId;

    // The new row is durable and reaches the spawner as a `session` frame, as it reaches everyone.
    await wire.until((frames) =>
      frames.some((frame) => frame.type === "session" && frame.session.id === sessionId),
    );
    expect(getSession(opened.db, sessionId)?.status).toBe("starting");

    wire.send({ type: "follow", id: 2, sessionId, after: 0 });
    await wire.until((frames) => frames.some((frame) => frame.type === "ok" && frame.id === 2));
    await prompt(wire, sessionId, 3);
    await untilEvent(wire, (event) => event.type === "permission");
    wire.send({
      type: "command",
      id: 4,
      sessionId,
      command: { type: "permission", id: "ui1", value: "Allow" },
    });
    await wire.until((frames) => frames.some((frame) => frame.type === "ok" && frame.id === 4));
    await wire.until((frames) =>
      frames.some(
        (frame) =>
          frame.type === "event" && frame.event.type === "status" && frame.event.status === "idle",
      ),
    );

    expect(getSession(opened.db, sessionId)?.status).toBe("idle");
    expect(kinds(wire.events, "message")).toContainEqual(
      expect.objectContaining({ role: "user", text: "Hello world" }),
    );
  }, 30_000);

  it("refuses a spawn this hub does not know, and a cwd that is not a directory", async () => {
    const opened = await open({ spawn: false });
    const wire = await connect(opened.hub);
    await wire.until((frames) => frames.some((frame) => frame.type === "harnesses"));

    wire.send({ type: "spawn", id: 1, harness: "no-such-harness", cwd: opened.iso.home });
    await wire.until((frames) => frames.some((frame) => frame.type === "error" && frame.id === 1));
    expect(wire.of("error").find((frame) => frame.id === 1)).toMatchObject({
      error: { code: "unsupported" },
    });

    wire.send({ type: "spawn", id: 2, harness: "pi", cwd: "" });
    await wire.until((frames) => frames.some((frame) => frame.type === "error" && frame.id === 2));
    expect(wire.of("error").find((frame) => frame.id === 2)).toMatchObject({
      error: { code: "bad-request" },
    });
  }, 30_000);

  it("refuses a spawn for a harness the host does not have installed", async () => {
    const registry = new HarnessRegistry([
      {
        ...piHarness,
        name: "gone",
        probe: ["no-such-pi", "--version"],
        detect: () => ({ installed: false }),
      },
    ]);
    const opened = await open({ spawn: false, registry });
    const wire = await connect(opened.hub);
    await wire.until((frames) => frames.some((frame) => frame.type === "harnesses"));

    expect(wire.of("harnesses")[0]?.items).toContainEqual(
      expect.objectContaining({ name: "gone", installed: false }),
    );

    wire.send({ type: "spawn", id: 1, harness: "gone", cwd: opened.iso.home });
    await wire.until((frames) => frames.some((frame) => frame.type === "error" && frame.id === 1));
    expect(wire.of("error").find((frame) => frame.id === 1)).toMatchObject({
      error: { code: "unsupported" },
    });
    // Nothing was started, and the existing exited row is the only one.
    expect([...opened.hub.drivers.keys()]).toEqual([]);
    expect(getSession(opened.db, opened.session.id)?.status).toBe("exited");
  }, 30_000);
});

// A harness whose agent runs under a companion (ADR 0032): the hub sends the bytes to the host, the
// spawn names the hash it computed, and the relay runs the installed bundle. The claude harness's own
// bundle needs a build and an SDK, so these tests hand the hub the fake companion instead — the same
// bytes, the same install, a process that answers without either.
describe("a harness with a companion", () => {
  /** The SDK version these tests report, obviously fake because no SDK is installed for them. */
  const FAKE_SDK_VERSION = "0.0.0-fake-sdk";

  /**
   * The real claude harness, shipping the fake companion the relay can actually run here. `detect`
   * is overridden too: the probe answers for the Agent SDK, not the CLI (ADR 0034), and a fake host
   * is exactly the seam where what the probe would have said is stated instead of run.
   */
  function withFakeCompanion(harness: Harness = claudeHarness): Harness {
    return {
      ...harness,
      detect: () => ({ installed: true, version: FAKE_SDK_VERSION }),
      companion: { name: "claude", bundle: () => fakeClaudeCompanion() },
    };
  }

  it("installs the bundle by hash, then spawns the relay under it", async () => {
    const opened = await open({
      spawn: false,
      registry: new HarnessRegistry([piHarness, withFakeCompanion()]),
    });
    const wire = await connect(opened.hub);
    await wire.until((frames) => frames.some((frame) => frame.type === "harnesses"));

    // The fake host reports an SDK, so the host says a session can start and this build says it can
    // ship a companion: the pair a client needs before it offers one.
    expect(wire.of("harnesses")[0]?.items).toContainEqual(
      expect.objectContaining({ name: "claude", installed: true, version: FAKE_SDK_VERSION }),
    );

    wire.send({ type: "spawn", id: 1, harness: "claude", cwd: opened.iso.home });
    await wire.until((frames) =>
      frames.some((frame) => frame.type === "spawned" && frame.id === 1),
    );
    const sessionId = wire.of("spawned").find((frame) => frame.id === 1)?.sessionId as SessionId;

    // On the host it is one file, named by the hash of the bytes the hub sent it.
    const installed = readdirSync(opened.host.companionsDir);
    expect(installed).toEqual([expect.stringMatching(/^claude-sha384-[0-9a-f]{96}\.mjs$/)]);

    wire.send({ type: "follow", id: 2, sessionId, after: 0 });
    await wire.until((frames) => frames.some((frame) => frame.type === "ok" && frame.id === 2));
    wire.send({ type: "command", id: 3, sessionId, command: { type: "prompt", text: "hello" } });
    await wire.until((frames) => frames.some((frame) => frame.type === "ok" && frame.id === 3));

    // The fake companion's plain turn, translated: deltas coalesced into one assistant message, and
    // the turn's end taking the session idle.
    await untilEvent(
      wire,
      (event) =>
        event.type === "message" && event.role === "assistant" && event.text === "Hello world",
    );
    await wire.until((frames) =>
      frames.some(
        (frame) =>
          frame.type === "event" && frame.event.type === "status" && frame.event.status === "idle",
      ),
    );
    expect(getSession(opened.db, sessionId)?.harness).toBe("claude");
  }, 30_000);

  it("installs it once for a second session, because a hash is immutable", async () => {
    const opened = await open({
      spawn: false,
      registry: new HarnessRegistry([piHarness, withFakeCompanion()]),
    });
    const wire = await connect(opened.hub);
    await wire.until((frames) => frames.some((frame) => frame.type === "harnesses"));

    for (const id of [1, 2]) {
      wire.send({ type: "spawn", id, harness: "claude", cwd: opened.iso.home });
      await wire.until((frames) =>
        frames.some((frame) => frame.type === "spawned" && frame.id === id),
      );
    }
    expect(readdirSync(opened.host.companionsDir)).toHaveLength(1);
  }, 30_000);

  it("sends it again when the host has lost the install it thought it had", async () => {
    const opened = await open({
      spawn: false,
      registry: new HarnessRegistry([piHarness, withFakeCompanion()]),
    });
    const wire = await connect(opened.hub);
    await wire.until((frames) => frames.some((frame) => frame.type === "harnesses"));

    wire.send({ type: "spawn", id: 1, harness: "claude", cwd: opened.iso.home });
    await wire.until((frames) =>
      frames.some((frame) => frame.type === "spawned" && frame.id === 1),
    );

    // The host losing its companions is a wiped state directory, or a host replaced under a running
    // hub: a cache that never heals would refuse every session until the hub restarted.
    rmSync(opened.host.companionsDir, { recursive: true, force: true });
    wire.send({ type: "spawn", id: 2, harness: "claude", cwd: opened.iso.home });
    await wire.until((frames) =>
      frames.some((frame) => frame.type === "spawned" && frame.id === 2),
    );

    expect(readdirSync(opened.host.companionsDir)).toEqual([
      expect.stringMatching(/^claude-sha384-[0-9a-f]{96}\.mjs$/),
    ]);
    expect(wire.of("error")).toEqual([]);
  }, 30_000);

  it("refuses a harness whose companion this build cannot ship, before a row exists", async () => {
    const unbuilt: Harness = {
      ...withFakeCompanion(),
      companion: {
        name: "claude",
        bundle: () => {
          throw new Error("the claude companion is not built here: run `pnpm build:companions`");
        },
      },
    };
    const opened = await open({
      spawn: false,
      registry: new HarnessRegistry([piHarness, unbuilt]),
    });
    const wire = await connect(opened.hub);
    await wire.until((frames) => frames.some((frame) => frame.type === "harnesses"));

    // Not offered to a client: a harness that can only work after someone runs a build is not
    // installed, whatever the host's CLI inventory says.
    expect(wire.of("harnesses")[0]?.items).toContainEqual(
      expect.objectContaining({ name: "claude", installed: false }),
    );

    wire.send({ type: "spawn", id: 1, harness: "claude", cwd: opened.iso.home });
    await wire.until((frames) => frames.some((frame) => frame.type === "error" && frame.id === 1));
    expect(wire.of("error").find((frame) => frame.id === 1)).toMatchObject({
      error: { code: "unsupported", message: expect.stringContaining("pnpm build:companions") },
    });
    // The refusal came before the row: nothing was created, and nothing was installed.
    expect(wire.of("session").filter((frame) => frame.session.harness === "claude")).toEqual([]);
    expect(existsSync(opened.host.companionsDir)).toBe(false);
  }, 30_000);
});

/** The text of one WebSocket message, which is always JSON between a client and the hub. */
function textOf(data: RawData): string {
  if (Array.isArray(data)) return Buffer.concat(data).toString("utf8");
  if (data instanceof ArrayBuffer) return Buffer.from(data).toString("utf8");
  return data.toString("utf8");
}
