// The claude harness's hub half: what it can do, how it starts, and what a command becomes.
//
// Nothing here runs on a host: the frames come from the companion (ADR 0032), and this half is pure
// values — a `RelaySpec`, frames, an injection into the agent's own prompt channel. The hub holds a
// `Harness` and asks it questions; no code path branches on the name.

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type {
  Capability,
  ClientCommand,
  CommandFrames,
  Harness,
  ImageAttachment,
  Injection,
  Inventory,
  RelaySpec,
  SessionInfo,
  SpawnContext,
  SpawnRequest,
} from "@stigmergy-dev/protocol";
import { sdkProbe } from "../shared/sdk.ts";
import { initialTranslateState, translate } from "./translate.ts";

/**
 * What claude can do, from the evidence ADR 0032 records: what v0.1 drove, what the SDK's typings
 * say, and what the published docs show. `thinkingLevels` is absent on purpose — effort levels exist
 * per model, but this build has no list to offer, and a control that cannot produce one is worse
 * than no control.
 */
export const CLAUDE_CAPABILITIES: readonly Capability[] = [
  "steer",
  "followUp",
  "abort",
  "permissions",
  "permissionModes",
  "questions",
  "models",
  "fork",
  "resume",
  "slashCommands",
  "images",
  "subagents",
  "usageLimits",
];

/**
 * What hostd's `inventory` runs to learn whether a claude session can start: a probe for the Agent SDK,
 * not for the CLI (ADR 0034). The SDK runs its own vendored CLI, so `claude --version` answers a
 * question nobody asked — a host can have the CLI and no SDK, and one with the SDK and no CLI runs
 * fine. The `version` a client shows is therefore the SDK's.
 */
const CLAUDE_PROBE: string[] = sdkProbe();

/**
 * The companion bundle this build ships: tsdown's one file (`pnpm build:companions`, ADR 0003). The
 * path is this package's own, because the hub runs the workspace it was started from.
 */
const COMPANION_FILE = resolve(import.meta.dirname, "..", "..", "dist", "claude.mjs");

/** Where the build writes it, exported so a test can say which of the two states it is in. */
export const CLAUDE_COMPANION_FILE = COMPANION_FILE;

/**
 * The companion's bytes, read when the hub installs them. A build that has not run is refused with
 * the command that fixes it, because the alternative is a session that starts with nothing in front
 * of its argv and ends in a frame no one can read.
 */
function companionBundle(): Uint8Array {
  try {
    return readFileSync(COMPANION_FILE);
  } catch {
    throw new Error(
      `the claude companion is not built here (${COMPANION_FILE}): run \`pnpm build:companions\``,
    );
  }
}

/**
 * The standing instruction of docs/architecture.md § Memory, in the channel this harness has for it:
 * the CLI's append-system-prompt. It names no memory tool, because this build has none to give a
 * session, and an instruction promising tooling the session lacks is worse than none.
 */
const MEMORY_PROMPT =
  "Stigmergy keeps a transcript of every session. Before working something out from scratch, and " +
  "when you are stuck, search your earlier sessions for someone who has solved it: ask the " +
  "operator for that search rather than guessing. When you solve something non-obvious, say so in " +
  "your reply, with the conditions under which it stops being true, so it can be recorded.";

export const claudeHarness: Harness = {
  name: "claude",
  capabilities: CLAUDE_CAPABILITIES,
  probe: CLAUDE_PROBE,
  // The agent SDK's query belongs to the process that created it, so it lives under the relay rather
  // than on the hub (ADR 0032). What the hub installs and hashes is that process's one file.
  companion: { name: "claude", bundle: companionBundle },

  translator() {
    return { initial: initialTranslateState, translate };
  },

  detect(inventory: Inventory): { installed: boolean; version?: string } {
    const version = inventory.harnesses.claude ?? undefined;
    return version === undefined ? { installed: false } : { installed: true, version };
  },

  /**
   * The companion's argv. The relay runs `process.execPath <installed bundle> <this argv>` — and the
   * `companion` on the spec is **the hub's to attach**: it is the only party that holds the bytes it
   * installed and hashed (ADR 0032), so a harness here never names a hash it could not check.
   */
  spawn(req: SpawnRequest, ctx: SpawnContext): RelaySpec {
    const argv: string[] = ["--cwd", req.cwd];
    if (req.mode !== undefined) argv.push("--mode", req.mode);
    if (req.model !== undefined) argv.push("--model", req.model);
    if (req.resume !== undefined) {
      argv.push("--resume", req.resume);
      if (req.fork === true) argv.push("--fork");
    }
    // The memory line goes in as the harness's own channel: a second system-prompt paragraph.
    if (ctx.memory.text.length > 0) argv.push("--append-system-prompt", ctx.memory.text);
    return { argv, cwd: req.cwd };
  },

  /**
   * Each command is the frame the companion reads. `attachment` is not a word this harness has: an
   * image rides inside the prompt as a content block, so a pasted screenshot reaches the model the
   * way it does in a terminal.
   */
  command(cmd: ClientCommand, session: SessionInfo): CommandFrames {
    switch (cmd.type) {
      case "prompt":
        return [{ frame: { type: "prompt", content: promptContent(cmd.text, cmd.images) } }];
      case "followUp":
        // Streaming input queues a message sent mid-turn for the next turn, which is exactly what a
        // follow-up is (ADR 0032).
        return [{ frame: { type: "prompt", content: promptContent(cmd.text, cmd.images) } }];
      case "steer":
        // A new turn, not a fold into the running one: the CLI has no way to interrupt a turn with a
        // message, so this is `interrupt` and then the prompt (ADR 0032).
        return [
          { frame: { type: "request", id: steerId(session), method: "interrupt", params: {} } },
          { frame: { type: "prompt", content: promptContent(cmd.text, undefined) } },
        ];
      case "abort":
        return [{ frame: { type: "request", id: "abort", method: "interrupt", params: {} } }];
      case "permission":
        // A card's verdict. The companion rebuilds the SDK's own answer from the input it holds, so
        // nothing but the decision travels.
        return [
          {
            frame: {
              type: "permission_response",
              id: cmd.id,
              decision:
                cmd.cancelled === true
                  ? "cancelled"
                  : (cmd.value ??
                    (cmd.confirmed === true ? "allow" : cmd.confirmed === false ? "deny" : "deny")),
            },
          },
        ];
      case "answer": {
        // A question is answered with the tool's own input plus `answers` — the shape the SDK
        // documents for `AskUserQuestion` — and cancelling is a denial in words.
        if (cmd.cancel === true) {
          return [
            {
              frame: {
                type: "permission_response",
                id: cmd.id,
                decision: "deny",
                updatedInput: { answers: {} },
              },
            },
          ];
        }
        return [
          {
            frame: {
              type: "permission_response",
              id: cmd.id,
              decision: "allow",
              updatedInput: { answers: answersOf(cmd.answers) },
            },
          },
        ];
      }
      case "mode":
        return [
          {
            frame: {
              type: "request",
              id: "mode",
              method: "setPermissionMode",
              params: { mode: cmd.mode },
            },
          },
        ];
      default:
        // `input`/`key`/`resize` are a terminal's, and the queue commands are the hub's own.
        // Reported, not answerable.
        return { unsupported: true };
    }
  },

  memoryPrompt(): Injection {
    return { text: MEMORY_PROMPT };
  },
};

/** A prompt as the companion's input stream takes it: text, or text plus image blocks. */
function promptContent(text: string, images: readonly ImageAttachment[] | undefined): unknown {
  if (images === undefined || images.length === 0) return text;
  return [
    { type: "text", text },
    ...images.map((image) => ({
      type: "image",
      source: { type: "base64", media_type: image.mimeType, data: image.data },
    })),
  ];
}

/**
 * A question's answers as the CLI wants them: question text to answer, several choices separated by
 * a comma (the SDK's own note), free text as the text itself.
 */
function answersOf(
  answers:
    | readonly { questionIndex: number; optionIndexes?: readonly number[]; text?: string }[]
    | undefined,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const answer of answers ?? []) {
    // The card carries no question text — the hub's answer is keyed by index — so the index is the
    // key the companion rewrites from the card it raised. `q<index>` is that handshake.
    const key = `q${answer.questionIndex}`;
    const text = answer.text?.trim() ?? "";
    const chosen = (answer.optionIndexes ?? []).map((index) => `o${index}`);
    if (chosen.length > 0) out[key] = chosen.join(",");
    else if (text.length > 0) out[key] = text;
  }
  return out;
}

/** A deterministic request id: the frames are in the log, so a reindex reads the same one. */
function steerId(session: SessionInfo): string {
  void session;
  return "steer";
}
