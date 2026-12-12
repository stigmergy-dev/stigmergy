// The SDK's install path and its probe (ADR 0034): one copy per host, found by a probe that answers
// for the dependency a session actually needs, and imported by the companion from the same place.
//
// The probe is an argv that hostd runs on the host, so these tests run it as hostd does — a real
// process, an environment, an exit code — rather than reading the script it carries.

import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { loadQuery, loadSdk, parseHostArgs, type SdkModule } from "../src/host/main.ts";
import { SDK_PACKAGE, sdkBase, sdkInstallCommand, sdkProbe } from "../src/shared/sdk.ts";

const run = promisify(execFile);
const made: string[] = [];

/**
 * A module shaped like the SDK's, standing in for a copy of it. What it answers is whatever the test
 * needs to see, which is why the real `QueryHandle` is cast away: nothing here drives a query.
 */
function sdkStub(answer: () => unknown = () => undefined): SdkModule {
  return { query: answer } as unknown as SdkModule;
}

afterEach(() => {
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A private directory standing in for the host's data dir, holding what the recipe would install. */
function hostWithSdk(version = "0.3.341"): { base: string; env: Record<string, string> } {
  const dir = mkdtempSync(join(tmpdir(), "stigmergy-sdk-"));
  made.push(dir);
  const base = sdkBase({ XDG_DATA_HOME: dir, HOME: dir });
  const pkg = join(base, "node_modules", "@anthropic-ai", "claude-agent-sdk");
  mkdirSync(pkg, { recursive: true });
  writeFileSync(
    join(pkg, "package.json"),
    JSON.stringify({ name: SDK_PACKAGE, version, main: "sdk.js" }),
  );
  // Answering with what it was given is how a test can tell the base was used.
  writeFileSync(
    join(pkg, "sdk.js"),
    "export const query = ({ options }) => ({ calledWith: options });\n",
  );
  return { base, env: { XDG_DATA_HOME: dir, HOME: dir, PATH: process.env.PATH ?? "" } };
}

describe("the SDK's path", () => {
  it("is under the host's data dir, whichever way it is spelled", () => {
    expect(sdkBase({ XDG_DATA_HOME: "/data", HOME: "/home/user" })).toBe(
      "/data/stigmergy/harnesses/claude/sdk",
    );
    expect(sdkBase({ HOME: "/home/user" })).toBe(
      "/home/user/.local/share/stigmergy/harnesses/claude/sdk",
    );
    // An empty variable is an unset one, not a path of its own.
    expect(sdkBase({ XDG_DATA_HOME: "", HOME: "/home/user" })).toBe(
      "/home/user/.local/share/stigmergy/harnesses/claude/sdk",
    );
  });

  it("is installed by one command, from an empty prefix", () => {
    const base = "/data/stigmergy/harnesses/claude/sdk";
    expect(sdkInstallCommand(base)).toBe(`npm install --prefix "${base}" ${SDK_PACKAGE}`);
  });
});

describe("the SDK's probe", () => {
  it("prints the version it finds, so a client can show it", async () => {
    const host = hostWithSdk("0.3.341");
    const result = await run(sdkProbe()[0] ?? "node", sdkProbe().slice(1), { env: host.env });

    expect(result.stdout.trim()).toBe("0.3.341");
  });

  it("exits non-zero and names the path when nothing is installed there", async () => {
    const dir = mkdtempSync(join(tmpdir(), "stigmergy-sdk-"));
    made.push(dir);
    const failed = await run(sdkProbe()[0] ?? "node", sdkProbe().slice(1), {
      env: { XDG_DATA_HOME: dir, HOME: dir, PATH: process.env.PATH ?? "" },
    }).then(
      () => undefined,
      (error: { code?: number; stderr?: string }) => error,
    );

    // hostd reads a failed probe as "not installed", which is what makes the harness unofferable.
    expect(failed?.code).toBe(1);
    // And the path in the message is the one the hub half derives, so the two cannot drift.
    expect(String(failed?.stderr)).toContain(sdkBase({ XDG_DATA_HOME: dir }));
  });

  it("resolves where the recipe put it, not where this checkout is", async () => {
    // The probe is the same argv on the hub's machine and a remote one: nothing about this workspace
    // appears in it, and the only input is the environment hostd runs it with.
    const probe = sdkProbe();
    expect(probe[0]).toBe("node");
    expect(probe.join(" ")).not.toContain(process.cwd());
  });
});

describe("the companion's resolution", () => {
  it("loads the recipe's copy through the path both halves compute", async () => {
    const host = hostWithSdk();
    const factory = await loadQuery(host.env);
    const handle = factory({ model: "fake" }, (async function* () {})());

    // The stub the recipe would have installed answers with the options it was handed, which is how
    // this proves the base was used rather than something resolvable from the repository.
    expect(handle).toMatchObject({ calledWith: { model: "fake" } });
  });

  it("does not look beside itself while the recipe's copy is there", async () => {
    const host = hostWithSdk();
    let besideCalled = false;
    const sdk = await loadSdk(host.base, () => {
      besideCalled = true;
      return Promise.resolve(sdkStub());
    });

    // The order is the record's: a host with a copy at the base never loads a stray one from the
    // bundle's own neighbours.
    expect(besideCalled).toBe(false);
    expect(sdk).toMatchObject({ query: expect.any(Function) });
  });

  it("falls back to the copy beside the bundle when the base has none", async () => {
    const dir = mkdtempSync(join(tmpdir(), "stigmergy-sdk-"));
    made.push(dir);
    const beside = () => Promise.resolve(sdkStub(() => "beside"));
    const sdk = await loadSdk(join(dir, "nothing-here"), beside);

    // A checkout with the SDK in its own `node_modules` is the case this keeps working.
    expect((sdk.query as unknown as () => string)()).toBe("beside");
  });

  it("names the path and the install command when a host has neither copy", async () => {
    const dir = mkdtempSync(join(tmpdir(), "stigmergy-sdk-"));
    made.push(dir);
    const base = join(dir, "nothing-here");

    const message = await loadSdk(base, () => Promise.reject(new Error("not beside it"))).catch(
      (error: Error) => error.message,
    );
    expect(message).toContain("no Agent SDK for this host");
    expect(message).toContain(base);
    expect(message).toContain("npm install --prefix");
  });

  it("says a copy it found would not load, rather than that there is none", async () => {
    const dir = mkdtempSync(join(tmpdir(), "stigmergy-sdk-"));
    made.push(dir);
    // A package that resolves and then throws on import: a half-removed install, or a bad upgrade.
    const base = sdkBase({ XDG_DATA_HOME: dir, HOME: dir });
    const pkg = join(base, "node_modules", "@anthropic-ai", "claude-agent-sdk");
    mkdirSync(pkg, { recursive: true });
    writeFileSync(
      join(pkg, "package.json"),
      JSON.stringify({ name: SDK_PACKAGE, version: "0.0.0-broken", main: "sdk.js" }),
    );
    writeFileSync(join(pkg, "sdk.js"), 'throw new Error("its entry point is gone");\n');

    const message = await loadSdk(base, () => Promise.reject(new Error("not beside it"))).catch(
      (error: Error) => error.message,
    );
    // Sending an operator to reinstall a package they already have would be the wrong sentence.
    expect(message).toContain("would not load");
    expect(message).toContain("its entry point is gone");
    expect(message).not.toContain("no Agent SDK");
  });
});

describe("a companion in front of a real argv", () => {
  it("still parses the argv the harness sends it", () => {
    // Guards the import graph as much as the parse: `shared/sdk.ts` is bundled into the companion, so
    // a mistake there would break the process before it ever reads stdin.
    expect(parseHostArgs(["--cwd", "/work", "--mode", "plan"])).toMatchObject({
      cwd: "/work",
      mode: "plan",
    });
  });
});
