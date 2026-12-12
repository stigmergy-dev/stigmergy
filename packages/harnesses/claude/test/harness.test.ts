import { CAPABILITIES, type Inventory, type SessionInfo } from "@stigmergy-dev/protocol";
import { describe, expect, it } from "vitest";
import { CLAUDE_CAPABILITIES, claudeHarness } from "../src/index.ts";
import { sdkProbe } from "../src/shared/sdk.ts";

// What the hub asks of this harness and what it answers: the capability list a client renders from,
// the argv the companion is started with, and the frame each command becomes. Nothing here needs a
// host or an agent.

const inventory = (version: string | undefined): Inventory =>
  ({
    os: "linux",
    arch: "x64",
    harnesses: version === undefined ? {} : { claude: version },
    tools: {},
    roots: ["/home/user"],
  }) as Inventory;

const session = {
  id: "host:00000000-0000-4000-8000-000000000000",
  host: "host",
  harness: "claude",
  capabilities: [...CLAUDE_CAPABILITIES],
  cwd: "/repo",
  title: "repo",
  createdAt: 0,
  status: "running",
  busy: true,
} as SessionInfo;

describe("what claude declares", () => {
  it("is the evidence-backed list, all of it real capabilities", () => {
    for (const capability of CLAUDE_CAPABILITIES) expect(CAPABILITIES).toContain(capability);
    expect(new Set(CLAUDE_CAPABILITIES).size).toBe(CLAUDE_CAPABILITIES.length);
  });

  it("leaves out the one control this build cannot feed", () => {
    // Effort levels exist per model, but nothing here can produce the list a picker would show.
    expect(CLAUDE_CAPABILITIES).not.toContain("thinkingLevels");
  });

  it("is detected from the Agent SDK, not from the CLI", () => {
    // The SDK runs its own vendored CLI, so `claude --version` answers a question nobody asked: a
    // host with the CLI and no SDK cannot run a session, and one with the SDK and no CLI can
    // (ADR 0034). What the probe prints is the SDK's version, and that is what a client shows.
    expect(claudeHarness.detect(inventory("0.3.341"))).toEqual({
      installed: true,
      version: "0.3.341",
    });
    expect(claudeHarness.detect(inventory(undefined))).toEqual({ installed: false });
    expect(claudeHarness.probe).toEqual(sdkProbe());
  });
});

describe("starting a session", () => {
  it("asks for the companion's flags, and for no companion hash it cannot check", () => {
    const spec = claudeHarness.spawn(
      {
        sessionId: "host:00000000-0000-4000-8000-000000000000",
        cwd: "/repo",
        mode: "plan",
        model: "opus",
        resume: "abc",
        fork: true,
      },
      { inventory: inventory("2.1.345"), memory: { text: "the memory line" } },
    );

    expect(spec).toEqual({
      cwd: "/repo",
      argv: [
        "--cwd",
        "/repo",
        "--mode",
        "plan",
        "--model",
        "opus",
        "--resume",
        "abc",
        "--fork",
        "--append-system-prompt",
        "the memory line",
      ],
    });
    // The hub attaches the installed bundle: it is the only party holding the bytes it hashed.
    expect(spec.companion).toBeUndefined();
  });

  it("forks only from a resume, which is the only way the CLI takes it", () => {
    const spec = claudeHarness.spawn(
      { sessionId: "host:00000000-0000-4000-8000-000000000000", cwd: "/repo", fork: true },
      { inventory: inventory("2.1.345"), memory: { text: "" } },
    );

    expect(spec.argv).toEqual(["--cwd", "/repo"]);
  });
});

describe("a command", () => {
  const frames = (command: Parameters<typeof claudeHarness.command>[0]): unknown => {
    const result = claudeHarness.command(command, session);
    return "unsupported" in result ? "unsupported" : result.map((frame) => frame.frame);
  };

  it("sends a prompt as the companion's input, images inside it", () => {
    expect(frames({ type: "prompt", text: "hello" })).toEqual([
      { type: "prompt", content: "hello" },
    ]);
    expect(
      frames({
        type: "prompt",
        text: "look",
        images: [{ mimeType: "image/png", data: "AAAA", name: "shot.png" }],
      }),
    ).toEqual([
      {
        type: "prompt",
        content: [
          { type: "text", text: "look" },
          { type: "image", source: { type: "base64", media_type: "image/png", data: "AAAA" } },
        ],
      },
    ]);
  });

  it("steers by interrupting and sending, because the CLI cannot fold a message into a turn", () => {
    expect(frames({ type: "steer", text: "stop that" })).toEqual([
      { type: "request", id: "steer", method: "interrupt", params: {} },
      { type: "prompt", content: "stop that" },
    ]);
  });

  it("sends a follow-up as a prompt, which the CLI queues for the next turn", () => {
    expect(frames({ type: "followUp", text: "then this" })).toEqual([
      { type: "prompt", content: "then this" },
    ]);
  });

  it("answers a card by its decision, and a question by its answers", () => {
    expect(frames({ type: "permission", id: "p1", value: "allow-always" })).toEqual([
      { type: "permission_response", id: "p1", decision: "allow-always" },
    ]);
    expect(frames({ type: "permission", id: "p2", cancelled: true })).toEqual([
      { type: "permission_response", id: "p2", decision: "cancelled" },
    ]);
    expect(
      frames({
        type: "answer",
        id: "q1",
        answers: [
          { questionIndex: 0, optionIndexes: [1] },
          { questionIndex: 1, text: "neither, use the file" },
        ],
      }),
    ).toEqual([
      {
        type: "permission_response",
        id: "q1",
        decision: "allow",
        updatedInput: { answers: { q0: "o1", q1: "neither, use the file" } },
      },
    ]);
  });

  it("declines a question as a denial, so the model is told and the card closes", () => {
    expect(frames({ type: "answer", id: "q1", cancel: true })).toEqual([
      { type: "permission_response", id: "q1", decision: "deny", updatedInput: { answers: {} } },
    ]);
  });

  it("switches the mode as a control request, not as a message", () => {
    expect(frames({ type: "mode", mode: "plan" })).toEqual([
      { type: "request", id: "mode", method: "setPermissionMode", params: { mode: "plan" } },
    ]);
  });

  it("refuses what a browser cannot do here, instead of pretending", () => {
    expect(frames({ type: "input", text: "x" })).toBe("unsupported");
    expect(frames({ type: "resize", cols: 80, rows: 24 })).toBe("unsupported");
  });
});
