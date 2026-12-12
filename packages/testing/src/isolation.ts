// Test isolation for anything that starts an agent or reads Stigmergy state.
//
// Each test gets a private directory, holding its HOME and XDG dirs, and an environment that
// puts the fake harnesses first on PATH. Two mistakes this rules out:
//
// - A test that spawns the real agent passes on a machine that has one and fails on one
//   that doesn't. The fakes come first on PATH, and `claude` (the CLI, which isn't faked)
//   refuses to run anything at all — no harness probes it, since a claude session needs the
//   Agent SDK, so a test that wants one offered overrides `detect` (ADR 0034).
// - Tests that share a state dir interfere: whatever adopts the relays it finds there stops
//   another test's agent mid-run, and nothing in the logs says who did it.
//
// Cleanup kills every process the test started, then removes the directory. It finds them by
// a marker in their environment rather than through any descriptor, so it also kills
// processes that are detached, that ignore SIGTERM, or that were started by a child of a
// child. A detached relay that ignores SIGTERM is exactly the process a teardown would
// otherwise leak, once per run.

import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { PIDS_ENV } from "./fake-process.ts";

/** The directory holding the fake harness executables (`pi`, `claude-host`, a refusing `claude`). */
export const FAKE_BIN = resolve(import.meta.dirname, "..", "bin");

/** The env var naming the isolation a process belongs to. */
export const TEST_ID_ENV = "STIGMERGY_TEST_ID";

export interface Isolation {
  /** The private directory. Everything the test writes belongs under it. */
  dir: string;
  /** HOME, XDG_STATE_HOME, XDG_CONFIG_HOME and XDG_DATA_HOME, all under `dir`. */
  home: string;
  stateDir: string;
  configDir: string;
  dataDir: string;
  /** The environment to give anything the test starts. It is never written to `process.env`. */
  env: Record<string, string>;
  /** The marker in `env` that cleanup finds processes by. */
  id: string;
  /** Kill every process started with `env` (or a copy of it), then remove `dir`. */
  cleanup(): Promise<void>;
}

/**
 * A private directory and environment. The environment starts from this process's own, without
 * any `STIGMERGY_*` or `FAKE_*` variable, so nothing configured on the developer's machine leaks
 * in.
 */
export function isolate(): Isolation {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "stigmergy-test-")));
  const id = `${process.pid}-${dir.slice(-6)}`;
  const home = join(dir, "home");
  const stateDir = join(home, ".local", "state");
  const configDir = join(home, ".config");
  const dataDir = join(home, ".local", "share");
  // HOME exists on any machine; the XDG dirs under it may not, so they are left to whoever needs them.
  mkdirSync(home);
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined || key.startsWith("STIGMERGY_") || key.startsWith("FAKE_")) continue;
    env[key] = value;
  }
  Object.assign(env, {
    HOME: home,
    XDG_STATE_HOME: stateDir,
    XDG_CONFIG_HOME: configDir,
    XDG_DATA_HOME: dataDir,
    PATH: [FAKE_BIN, process.env.PATH ?? ""].filter(Boolean).join(":"),
    [TEST_ID_ENV]: id,
    [PIDS_ENV]: join(dir, "pids"),
  });
  let cleaned: Promise<void> | undefined;
  return {
    dir,
    home,
    stateDir,
    configDir,
    dataDir,
    env,
    id,
    cleanup: () => {
      cleaned ??= reap(id, join(dir, "pids")).then(() =>
        rmSync(dir, { recursive: true, force: true }),
      );
      return cleaned;
    },
  };
}

/**
 * Kill every process carrying the marker `id` in its environment (read from /proc), plus every
 * pid a fake registered in `pidsDir` where there is no /proc. Never this process.
 * Repeats until a pass finds nothing, since a dying parent may have just started a child.
 */
export async function reap(id: string, pidsDir?: string): Promise<number[]> {
  // Where /proc exists the marker is proof; a registered pid is not (it may have been reused).
  const proc = existsSync("/proc/self/environ");
  const killed = new Set<number>();
  for (let pass = 0; pass < 20; pass += 1) {
    const found = (proc ? markedPids(id) : registeredPids(pidsDir)).filter(
      (pid) => pid !== process.pid && !killed.has(pid) && alive(pid),
    );
    if (found.length === 0) break;
    for (const pid of found) {
      try {
        process.kill(pid, "SIGKILL");
        killed.add(pid);
      } catch {
        // already gone
      }
    }
    await new Promise((done) => setTimeout(done, 20));
  }
  return [...killed];
}

/** Pids whose environment holds `STIGMERGY_TEST_ID=<id>`. Empty where /proc is missing. */
export function markedPids(id: string): number[] {
  const needle = `\0${TEST_ID_ENV}=${id}\0`;
  let entries: string[];
  try {
    entries = readdirSync("/proc");
  } catch {
    return [];
  }
  const pids: number[] = [];
  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) continue;
    try {
      // Bracketed in NULs so `…=<id>` never matches a longer id that starts with this one.
      const environ = `\0${readFileSync(`/proc/${entry}/environ`, "latin1")}`;
      if (environ.includes(needle)) pids.push(Number(entry));
    } catch {
      // gone, or another user's
    }
  }
  return pids;
}

function registeredPids(dir: string | undefined): number[] {
  if (!dir) return [];
  try {
    return readdirSync(dir)
      .filter((name) => /^\d+$/.test(name))
      .map(Number);
  } catch {
    return [];
  }
}

/** Running, as opposed to gone or a zombie waiting for its parent to reap it. */
export function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "latin1");
    return stat.slice(stat.lastIndexOf(")") + 2, stat.lastIndexOf(")") + 3) !== "Z";
  } catch {
    // No /proc: signal 0 is the best answer there is.
    return true;
  }
}
