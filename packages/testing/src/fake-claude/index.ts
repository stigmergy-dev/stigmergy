import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { type Script, writeScript } from "../script.ts";
import { FAKE_CLAUDE_ENV } from "./env.ts";

export {
  CLAUDE_FRAME_TYPES,
  CLAUDE_INPUT_TYPES,
  type ClaudeFrameType,
  FAKE_CLAUDE_ENV,
  FAKE_CLAUDE_SESSION,
} from "./env.ts";

export interface FakeClaudeOptions {
  script?: Script;
  /** Where the fake writes `{argv, env}` at startup. */
  record?: string;
}

/** The environment entries that set up the fake claude companion for one spawn. */
export function fakeClaudeEnv(
  dir: string,
  options: FakeClaudeOptions = {},
): Record<string, string> {
  const env: Record<string, string> = {};
  if (options.script) env[FAKE_CLAUDE_ENV.script] = writeScript(dir, options.script);
  if (options.record) env[FAKE_CLAUDE_ENV.record] = options.record;
  return env;
}

/**
 * A companion bundle that runs the fake, for `companion.install`: one module importing the
 * fake by its absolute path. It runs only on the machine that built it, which is all a test needs.
 */
export function fakeClaudeCompanion(): Uint8Array {
  const main = pathToFileURL(join(import.meta.dirname, "main.ts")).href;
  return new TextEncoder().encode(`import ${JSON.stringify(main)};\n`);
}
