import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { FAKE_CLAUDE_SESSION, fakeClaudeEnv, useIsolation } from "../src/index.ts";
import { Driver, type Frame, isType } from "./driver.ts";

function claude(env: Record<string, string>, args: string[] = []): Driver {
  return new Driver("claude-host", args, env);
}

const response = (id: string) => (frame: Frame) => frame.type === "response" && frame.id === id;

describe("the fake claude companion", () => {
  it("says nothing until the first prompt, then init follows the prompt", async () => {
    const iso = useIsolation();
    const agent = claude(iso.env, ["--mode", "plan"]);
    agent.send({ type: "request", id: "r1", method: "models" });
    expect(Driver.types(await agent.until(response("r1")))).toEqual(["response"]);

    agent.send({ type: "prompt", content: "hi" });
    const turn = await agent.until(isType("agent_settled"));
    expect(Driver.types(turn)).toEqual([
      "turn_start",
      "system/init",
      "stream_event",
      "stream_event",
      "assistant",
      "result/success",
      "agent_settled",
    ]);
    expect(turn[1]).toMatchObject({ session_id: FAKE_CLAUDE_SESSION, permissionMode: "plan" });

    agent.send({ type: "prompt", content: "again" });
    expect(Driver.types(await agent.until(isType("agent_settled")))).not.toContain("system/init");
    expect(await agent.end()).toEqual({ code: 0, signal: null });
  });

  it("keeps the resumed session's id, and a fork gets its own", async () => {
    const iso = useIsolation();
    for (const [args, id] of [
      [["--resume", "abc"], "abc"],
      [["--resume", "abc", "--fork"], FAKE_CLAUDE_SESSION],
    ] as const) {
      const agent = claude(iso.env, [...args]);
      agent.send({ type: "prompt", content: "hi" });
      const [init] = (await agent.until(isType("agent_settled"))).filter(
        (f) => f.subtype === "init",
      );
      expect(init?.session_id).toBe(id);
      await agent.end();
    }
  });

  it("holds a tool call on a permission request, and settles it before the turn goes on", async () => {
    const iso = useIsolation();
    const agent = claude(iso.env);
    agent.send({ type: "prompt", content: "run bash" });
    const [request] = (await agent.until(isType("permission_request"))).filter(
      isType("permission_request"),
    );
    expect(request).toMatchObject({ tool: "Bash", input: { command: "ls" } });

    agent.send({ type: "permission_response", id: request?.id, decision: "allow" });
    const rest = await agent.until(isType("agent_settled"));
    expect(Driver.types(rest)).toEqual([
      "permission_settled",
      "user",
      "assistant",
      "result/success",
      "agent_settled",
    ]);
    expect(rest[0]).toEqual({ type: "permission_settled", id: request?.id, decision: "allow" });
    await agent.end();
  });

  it("denies anything but allow, and an interrupt cancels a waiting request", async () => {
    const iso = useIsolation();
    const agent = claude(iso.env);
    agent.send({ type: "prompt", content: "run bash" });
    const [first] = (await agent.until(isType("permission_request"))).slice(-1);
    agent.send({ type: "permission_response", id: first?.id, decision: "deny" });
    const denied = await agent.until(isType("agent_settled"));
    expect(denied.find(isType("user"))).toMatchObject({
      message: { content: [{ is_error: true }] },
    });

    agent.send({ type: "prompt", content: "run bash" });
    const [second] = (await agent.until(isType("permission_request"))).slice(-1);
    agent.send({ type: "request", id: "i", method: "interrupt" });
    const interrupted = await agent.until(response("i"));
    expect(Driver.types(interrupted)).toEqual(["permission_settled", "agent_settled", "response"]);
    expect(interrupted[0]).toMatchObject({ id: second?.id, decision: "cancelled" });
    await agent.end();
  });

  it("reports a mode change itself as well as answering the request", async () => {
    const iso = useIsolation();
    const agent = claude(iso.env);
    agent.send({ type: "request", id: "m", method: "setPermissionMode", params: { mode: "auto" } });
    const frames = await agent.until((f) => f.subtype === "status");
    expect(frames[0]).toMatchObject({ type: "response", id: "m", ok: true });
    expect(frames[1]).toMatchObject({ type: "system", subtype: "status", permissionMode: "auto" });
    agent.send({ type: "request", id: "x", method: "nope" });
    expect((await agent.until(response("x")))[0]).toMatchObject({ ok: false });
    await agent.end();
  });

  it("settles everything and says host_exit when stdin closes or it is told to stop", async () => {
    const iso = useIsolation();
    const ended = claude(iso.env);
    ended.send({ type: "prompt", content: "run bash" });
    await ended.until(isType("permission_request"));
    await ended.end();
    expect(Driver.types(ended.frames.slice(-3))).toEqual([
      "permission_settled",
      "agent_settled",
      "host_exit",
    ]);

    const stopped = claude(iso.env);
    stopped.send({ type: "request", id: "1", method: "context" });
    await stopped.until(response("1"));
    stopped.child.kill("SIGTERM");
    expect(await stopped.exited).toEqual({ code: 0, signal: null });
    expect(stopped.frames.at(-1)).toEqual({ type: "host_exit" });
  });

  it("records its arguments, and the real claude CLI refuses to run under isolation", async () => {
    const iso = useIsolation();
    const record = join(iso.dir, "claude.json");
    const agent = claude({ ...iso.env, ...fakeClaudeEnv(iso.dir, { record }) }, ["--model", "m"]);
    await agent.end();
    expect(JSON.parse(readFileSync(record, "utf8")).argv).toEqual(["--model", "m"]);
    // Nothing of the real CLI runs, `--version` included: the harness probes the Agent SDK instead
    // (ADR 0034), so a test that wants a claude session offered overrides `detect`.
    expect(() => execFileSync("claude", ["--version"], { env: iso.env, stdio: "pipe" })).toThrow(
      expect.objectContaining({ status: 127 }),
    );
  });

  it("can be made to ignore SIGTERM by a script", async () => {
    const iso = useIsolation();
    const agent = claude({
      ...iso.env,
      ...fakeClaudeEnv(iso.dir, {
        script: { start: [{ ignoreSigterm: true }, { emit: { type: "ready" } }] },
      }),
    });
    await agent.until(isType("ready"));
    agent.child.kill("SIGTERM");
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(agent.child.exitCode).toBeNull();
    agent.child.kill("SIGKILL");
    expect((await agent.exited).signal).toBe("SIGKILL");
  });
});
