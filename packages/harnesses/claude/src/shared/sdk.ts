// Where the Agent SDK lives on a host, and how both halves of this harness name it (ADR 0034).
//
// The SDK is a host tool: this repository never depends on it, never bundles it, and never installs
// it. A recipe puts one copy per host under `$XDG_DATA_HOME/stigmergy/harnesses/claude/sdk`, and the
// two parties that have to find it — the hub's probe, which runs on the host, and the companion, which
// imports it — derive the path from this module, so they cannot drift apart. It lives in `shared/`
// rather than in either half because both bundle it: the hub half is compiled into the hub, the
// companion into its own file, and each needs the same answer.
//
// The probe's script cannot call `sdkBase` — it runs in another process, on another machine, with
// nothing of this module loaded — so it is built from the same constants below rather than repeating
// the path by hand.

import { join } from "node:path";

/** The SDK's own package name, so a host that lacks it is told exactly what to install. */
export const SDK_PACKAGE = "@anthropic-ai/claude-agent-sdk";

/** The path under the data directory, as segments so the probe's script can be built from it. */
const SDK_SEGMENTS = ["stigmergy", "harnesses", "claude", "sdk"] as const;

/** `SDK_PACKAGE` as path segments: the layout `npm --prefix` writes is the package name unfolded. */
const SDK_DIRS = SDK_PACKAGE.split("/");

/**
 * The directory the recipe installs the SDK into, from the environment of the machine that owns the
 * session — never the hub's, which is a different machine as soon as there are two hosts.
 */
export function sdkBase(env: NodeJS.ProcessEnv = process.env): string {
  const data =
    env.XDG_DATA_HOME === undefined || env.XDG_DATA_HOME === ""
      ? join(env.HOME ?? ".", ".local", "share")
      : env.XDG_DATA_HOME;
  return join(data, ...SDK_SEGMENTS);
}

/** The install the recipe runs, from an empty directory: one copy per host, shared by every companion. */
export function sdkInstallCommand(base: string): string {
  return `npm install --prefix ${JSON.stringify(base)} ${SDK_PACKAGE}`;
}

/** A list of strings as JavaScript source, for the script below. */
function source(values: readonly string[]): string {
  return values.map((value) => JSON.stringify(value)).join(", ");
}

/**
 * The probe hostd runs to learn whether a claude session can start (ADR 0034). It is an argv because
 * that is all `inventory` gives a harness, and it computes the path itself because the environment
 * that matters is the host's: a script the hub filled in from its own environment would answer for the
 * wrong machine.
 *
 * It prints the SDK's version on stdout — which is what a client shows — and exits non-zero with the
 * install on stderr when it resolves nothing, because hostd reads a failed probe as "not installed".
 */
export function sdkProbe(): string[] {
  const script = [
    'const {createRequire} = require("node:module");',
    'const {readFileSync} = require("node:fs");',
    'const {join} = require("node:path");',
    'const data = process.env.XDG_DATA_HOME || join(process.env.HOME || ".", ".local", "share");',
    `const base = join(data, ${source(SDK_SEGMENTS)});`,
    "// Concatenation, not a template literal: this text is a program for another process.",
    "try {",
    `  createRequire(join(base, "noop.cjs")).resolve(${JSON.stringify(SDK_PACKAGE)});`,
    // The package's `exports` does not publish `./package.json`, so the version is read from the
    // layout the recipe installs, not through resolution.
    `  const pkg = join(base, "node_modules", ${source([...SDK_DIRS, "package.json"])});`,
    '  const version = JSON.parse(readFileSync(pkg, "utf8")).version || "unknown";',
    '  process.stdout.write(String(version) + "\\n");',
    "} catch (error) {",
    // Written before exiting, with the exit in the write's callback: stderr under hostd is a pipe, and
    // `process.exit` would abandon the one line that says what is missing.
    '  process.stderr.write(\n    "no Agent SDK at " + base + ": " + error.message + "\\n",\n' +
      "    () => process.exit(1),\n  );",
    "}",
  ].join("\n");
  return ["node", "-e", script];
}
