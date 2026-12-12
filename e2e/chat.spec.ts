import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { expect, type Page, test } from "@playwright/test";
import { SEED_DIR, SEED_HARNESS, SEED_HOST, SEED_TURNS, seedPrompt } from "./seed.ts";

// The chat client against the real hub (ADR 0010, 0014), at both widths. The transcript the
// launcher seeds is the only fixture: everything a test reads here came through the event log, the
// WebSocket and the browser.

const CONFIG = join(homedir(), ".config", "stigmergy");

/** A prompt this test types, which no seeded turn and no other project's test contains. */
function typed(project: string): string {
  return `a prompt typed at ${project}`;
}

/** Everything the page complains about while a test runs, in the browser's own words. */
function watch(page: Page): string[] {
  const problems: string[] = [];
  page.on("console", (message) => {
    if (message.type() === "error") problems.push(`console: ${message.text()}`);
  });
  page.on("pageerror", (error) => problems.push(`page: ${error.message}`));
  page.on("requestfailed", (request) => problems.push(`request: ${request.url()}`));
  return problems;
}

/** How much wider the page is than the window it was given. Above zero is a sideways scroll. */
function overflow(page: Page): Promise<number> {
  return page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
}

/** The one seeded session, opened from the list and read as far as its newest page. */
async function openSession(page: Page): Promise<void> {
  await page.goto("/");
  const row = page.getByTestId("session-row");
  await expect(row).toHaveCount(1);
  await row.click();
  await expect(page.getByTestId("transcript")).toBeVisible();
  // The tail page is what has to be there before anything else is measured.
  await expect(page.getByText(seedPrompt(SEED_TURNS), { exact: true })).toBeVisible();
}

test("runs with no Stigmergy config to read", () => {
  // Where the property is load-bearing: the e2e job gives the browser an empty HOME (ADR 0014).
  // A developer who uses Stigmergy on the same machine has one, and is not the case under test.
  test.skip(!process.env.CI, "the container run is the one that proves a fresh machine");
  // If this ever fails, the run is not proving what it claims: a default that only works on a
  // set-up machine would pass it.
  expect(existsSync(CONFIG)).toBe(false);
});

test("boots and lists the seeded session", async ({ page }) => {
  const problems = watch(page);
  await page.goto("/");

  const row = page.getByTestId("session-row");
  await expect(row).toHaveCount(1);
  // Title, host and harness: what the hub says about the session, with nothing entered by hand.
  await expect(row).toContainText(SEED_DIR);
  await expect(row).toContainText(SEED_HOST);
  await expect(row).toContainText(SEED_HARNESS);
  // It connected: no banner, and nothing the browser called an error on the way.
  await expect(page.getByTestId("connection")).toHaveCount(0);
  expect(problems).toEqual([]);
});

test("says so when the hub refuses the page's token", async ({ page }) => {
  // The hub answers a bad `hello` with an error carrying id 0 and then closes: there is no reply
  // to wait for, so the page has to say what happened rather than sit on "Connecting".
  await page.route("**/token", (route) => route.fulfill({ body: "not-the-token" }));
  await page.goto("/");

  await expect(page.getByTestId("connection")).toContainText("token");
  await expect(page.getByTestId("session-row")).toHaveCount(0);
});

test("opens the session on its newest page", async ({ page }) => {
  await openSession(page);

  // The tail: the last turn's prompt, its reply, and the card it left answered. The first turn is
  // a page this client has not read yet.
  await expect(page.getByText("Hello world").last()).toBeVisible();
  await expect(page.getByText(seedPrompt(1), { exact: true })).toHaveCount(0);

  // The controls are the ones this session's capabilities name: the abort it can do, and an honest
  // line for the ones this build has no control for instead of a button that could not work.
  await expect(page.getByRole("button", { name: "Abort" })).toBeVisible();
  await expect(page.getByTestId("reported-not-answerable")).toContainText("models");
});

test("scrolls back to the first event", async ({ page }) => {
  await openSession(page);
  const transcript = page.getByTestId("transcript");
  const start = page.getByTestId("transcript-start");

  // Reaching the top asks for the page before it; the transcript only says it is at the beginning
  // once the log has no older events, so this loops until the first turn is on screen.
  for (let attempt = 0; attempt < 30; attempt += 1) {
    if (await start.isVisible()) break;
    await transcript.evaluate((element) => {
      element.scrollTop = 0;
    });
    await page.waitForTimeout(120);
  }

  await expect(start).toBeVisible();
  await expect(page.getByText(seedPrompt(1), { exact: true })).toBeVisible();
  // The last turn went off screen as the first arrived: this was a scroll, not a re-render.
  await expect(page.getByText(seedPrompt(SEED_TURNS), { exact: true })).not.toBeInViewport();
});

test("takes a prompt and answers the card it raises", async ({ page }, testInfo) => {
  const prompt = typed(testInfo.project.name);
  await openSession(page);
  const replies = page.getByTestId("message-assistant");
  const before = await replies.count();

  const composer = page.getByTestId("composer");
  await composer.fill(prompt);
  await composer.press("Enter");

  // The prompt is the operator's own row, and the agent's answer arrives as events: `ok` was only
  // the hub taking the command (ADR 0010).
  await expect(page.getByTestId("message-user").filter({ hasText: prompt })).toBeVisible();
  await expect(replies).toHaveCount(before + 1);
  // The reply is one row: the deltas that streamed into it are gone, not shown twice (ADR 0017).
  await expect(page.getByTestId("row-streaming")).toHaveCount(0);

  // The turn stops on a card, which is the only channel a harness has for a permission.
  const card = page.getByTestId("permission-card").last();
  await card.getByRole("button", { name: "Allow" }).click();
  await expect(card.getByTestId("permission-decision")).toHaveText("Answered: Allow");
  await expect(page.getByRole("button", { name: "Allow" })).toHaveCount(0);
  // And it settles: the hub's row is idle again, which is a `session` frame, not an event.
  await expect(page.getByTestId("session-status")).toHaveText("idle");
});

test("fits the width it is given", async ({ page }, testInfo) => {
  await page.goto("/");
  expect(await overflow(page), `the session list at ${testInfo.project.name}`).toBeLessThanOrEqual(
    0,
  );

  await page.getByTestId("session-row").click();
  const transcript = page.getByTestId("transcript");
  await expect(transcript).toBeVisible();
  expect(await overflow(page), `an open session at ${testInfo.project.name}`).toBeLessThanOrEqual(
    0,
  );
  // And nothing inside the transcript is wider than it: long lines wrap rather than hide.
  const inside = await transcript.evaluate((element) => element.scrollWidth - element.clientWidth);
  expect(inside, `the transcript at ${testInfo.project.name}`).toBeLessThanOrEqual(0);
});

test("answers an app route the build didn't prerender", async ({ request }) => {
  const response = await request.get("/sessions/anything");
  expect(response.status()).toBe(200);
  expect(response.headers()["content-type"]).toBe("text/html; charset=utf-8");
  // The shell, not a rendered page: the app is client-only, so the body holds the entry script and
  // the title arrives once the browser runs it.
  expect(await response.text()).toContain("/_app/immutable/entry/start.");
});

test("renders the new-session form on the phone", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== "phone", "a layout check for the phone width only");

  await page.goto("/");
  await expect(page.getByTestId("session-row")).toHaveCount(1);
  await page.getByTestId("new-session").click();
  const form = page.getByTestId("new-session-form");
  await expect(form).toBeVisible();
  await expect(form.getByTestId("harness-picker")).toContainText("pi");
  // And claude, which this hub also carries: the e2e launcher reports an Agent SDK and a built
  // companion for it, the two things a claude session needs (ADR 0034). Nothing here spawns one.
  await expect(form.getByTestId("harness-picker")).toContainText("claude");
  await expect(form.getByTestId("cwd-input")).toBeVisible();
  // Close without spawning: a second row would leak into the shared hub for the wide project.
  await page.getByTestId("new-session").click();
  await expect(form).toBeHidden();
});

test("spawns a new session and drives a turn", async ({ page }, testInfo) => {
  // Spawning adds a session to the one shared hub; run it once, in the project that runs after the
  // other, so the other project's "one seeded session" assertions never see the new row.
  test.skip(testInfo.project.name === "phone", "the spawn leaks a row into the shared hub");

  const problems = watch(page);
  await page.goto("/");
  // Whatever the hub already holds: this test adds one, and asserts the addition rather than a total
  // another test's spawn could have changed. Wait for the snapshot first — a `count()` does not
  // retry, and a cold page has no rows until the hub's first `session` frame arrives.
  await expect(page.getByTestId("session-row").first()).toBeVisible();
  const before = await page.getByTestId("session-row").count();

  await page.getByTestId("new-session").click();
  const form = page.getByTestId("new-session-form");
  await expect(form).toBeVisible();
  await form.getByTestId("harness-picker").selectOption("pi");
  // The cwd the hub spawns the fake pi into; the repo root exists on the host the launcher runs on.
  await form.getByTestId("cwd-input").fill(process.cwd());
  await form.getByTestId("spawn-button").click();

  // The new session joins the ones the hub already had, and opening it shows its empty transcript.
  await expect(page.getByTestId("session-row")).toHaveCount(before + 1);
  await expect(page.getByTestId("transcript")).toBeVisible();

  const prompt = `${typed(testInfo.project.name)} spawned`;
  const composer = page.getByTestId("composer");
  await composer.fill(prompt);
  await composer.press("Enter");

  await expect(page.getByTestId("message-user").filter({ hasText: prompt })).toBeVisible();
  const card = page.getByTestId("permission-card").last();
  await card.getByRole("button", { name: "Allow" }).click();
  await expect(card.getByTestId("permission-decision")).toHaveText("Answered: Allow");
  await expect(page.getByTestId("session-status")).toHaveText("idle");
  expect(problems).toEqual([]);
});

test("queues what is typed during a turn, and edits or drops it", async ({ page }, testInfo) => {
  // It spawns a session, which the shared hub keeps for whatever runs next: the wide project only,
  // and it settles its own turn before it finishes.
  test.skip(testInfo.project.name === "phone", "the spawn leaks a row into the shared hub");

  const problems = watch(page);
  await page.goto("/");
  await page.getByTestId("new-session").click();
  const form = page.getByTestId("new-session-form");
  await expect(form).toBeVisible();
  await form.getByTestId("harness-picker").selectOption("pi");
  await form.getByTestId("cwd-input").fill(process.cwd());
  await form.getByTestId("spawn-button").click();
  await expect(page.getByTestId("transcript")).toBeVisible();

  // A turn in flight: the fake pi stops on its permission card.
  const composer = page.getByTestId("composer");
  await composer.fill(`${typed(testInfo.project.name)} first`);
  await composer.press("Enter");
  await expect(page.getByTestId("permission-card").last()).toBeVisible();

  // Typed while the turn runs: the hub holds it rather than the agent, and it says so (ADR 0029).
  const waiting = `${typed(testInfo.project.name)} waiting`;
  await composer.fill(waiting);
  await composer.press("Enter");
  const queue = page.getByTestId("queue");
  await expect(queue).toBeVisible();
  await expect(queue).toContainText("1 message waiting");
  await expect(page.getByTestId("queue-item")).toHaveCount(1);
  await expect(queue).toContainText(waiting);
  // Nothing was sent: the transcript has no such prompt, and it is not the agent's yet.
  await expect(page.getByTestId("message-user").filter({ hasText: waiting })).toHaveCount(0);
  // pi declares `steer`, so send-now is offered; a harness without it would not show the button.
  await expect(page.getByTestId("queue-send-now")).toBeVisible();

  // Edit it in place.
  await page.getByTestId("queue-edit").click();
  await page.getByTestId("queue-edit-input").fill(`${waiting}, edited`);
  await page.getByTestId("queue-save").click();
  await expect(queue).toContainText(`${waiting}, edited`);

  // Drop it. The queue is the hub's own state, so the row goes without a word to the agent.
  await page.getByTestId("queue-remove").click();
  await expect(page.getByTestId("queue")).toHaveCount(0);
  await expect(page.getByTestId("message-user").filter({ hasText: waiting })).toHaveCount(0);

  // Settle the turn, so the session is not left running for whatever runs after this.
  const card = page.getByTestId("permission-card").last();
  await card.getByRole("button", { name: "Allow" }).click();
  await expect(page.getByTestId("session-status")).toHaveText("idle");
  expect(problems).toEqual([]);
});

test("renders an agent's markdown, and refuses a link it should not follow", async ({
  page,
}, testInfo) => {
  // The rendering path has one security property — agent text never becomes markup the client did
  // not write — and it is only testable in the browser. The fake pi's `markdown` turn answers with a
  // heading, a fence, emphasis, a link to follow and a `javascript:` href to refuse.
  test.skip(testInfo.project.name === "phone", "the spawn leaks a row into the shared hub");

  await page.goto("/");
  await page.getByTestId("new-session").click();
  const form = page.getByTestId("new-session-form");
  await expect(form).toBeVisible();
  await form.getByTestId("harness-picker").selectOption("pi");
  await form.getByTestId("cwd-input").fill(process.cwd());
  await form.getByTestId("spawn-button").click();
  await expect(page.getByTestId("transcript")).toBeVisible();

  const composer = page.getByTestId("composer");
  await composer.fill("show me markdown");
  await composer.press("Enter");

  const rendered = page.getByTestId("markdown").last();
  await expect(rendered).toBeVisible();
  // A heading is a paragraph with a level, not an `h2` element: the transcript owns its outline.
  await expect(rendered.locator("p.h")).toHaveText("What changed");
  await expect(rendered.locator("h1, h2, h3")).toHaveCount(0);
  // The fence is verbatim, `#` line and all, inside a code element.
  await expect(rendered.locator("pre code")).toContainText("# not a heading, but a comment");
  await expect(rendered.locator("pre code")).toContainText("const answer = 42;");
  // Inline shapes.
  await expect(rendered.locator("strong")).toHaveText("strong");
  await expect(rendered.locator("em")).toHaveText("emphasis");
  await expect(rendered.locator("li")).toHaveCount(2);

  // A link a client may follow is a link, and it cannot keep this page's window.
  const safe = rendered.locator('a[href="https://example.com/x"]');
  await expect(safe).toHaveText("safe link");
  await expect(safe).toHaveAttribute("target", "_blank");
  await expect(safe).toHaveAttribute("rel", "noopener noreferrer");

  // A `javascript:` href is not a link at all: the words stay words, and nothing injectable exists.
  await expect(rendered.locator('a[href^="javascript"]')).toHaveCount(0);
  await expect(rendered).toContainText("hostile one");
  await expect(rendered.locator("script, iframe, object, embed")).toHaveCount(0);

  // Settle the turn so the session is not left waiting on its card.
  const card = page.getByTestId("permission-card").last();
  await card.getByRole("button", { name: "Allow" }).click();
  await expect(page.getByTestId("session-status")).toHaveText("idle");
});

test("says so when the agent is stopped on a dialog only the host can answer", async ({
  page,
}, testInfo) => {
  // A desk prompt is the one state where the transcript shows a turn that stops for a reason this
  // build cannot fix. The fake pi raises an unknown dialog method and answers it on "its screen" a
  // moment later, so both states are visible (ADR 0031).
  test.skip(testInfo.project.name === "phone", "the spawn leaks a row into the shared hub");

  await page.goto("/");
  await page.getByTestId("new-session").click();
  const form = page.getByTestId("new-session-form");
  await expect(form).toBeVisible();
  await form.getByTestId("harness-picker").selectOption("pi");
  await form.getByTestId("cwd-input").fill(process.cwd());
  await form.getByTestId("spawn-button").click();
  await expect(page.getByTestId("transcript")).toBeVisible();

  const composer = page.getByTestId("composer");
  await composer.fill("show me a desk dialog");
  await composer.press("Enter");

  const desk = page.getByTestId("row-desk-prompt").last();
  await expect(desk).toBeVisible();
  await expect(desk).toContainText("on the host's screen");
  await expect(desk).toContainText("reported, not answerable");
  await expect(desk).toContainText("Edit on the host's screen");
  // No control: it is not this build's to answer.
  await expect(desk.getByRole("button")).toHaveCount(0);

  // Gone with its turn: the row stops claiming to wait, without pretending to know the verdict.
  await expect(desk).toContainText("no longer open");
  await expect(desk).toContainText("not part of this record");
  await expect(desk).not.toContainText("waiting on a dialogue");
  await expect(page.getByTestId("session-status")).toHaveText("idle");
});
