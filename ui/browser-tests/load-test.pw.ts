import { expect, test, type Page } from "@playwright/test";

async function queue(page: Page, models: string[]) {
  await page.addInitScript((names) => {
    localStorage.setItem("concurrency-test-list", JSON.stringify(names.map((model, id) => ({ model, id: String(id) }))));
  }, models);
  await page.goto("/browser-tests/concurrency-prompt.html");
}

function stream(...events: object[]) {
  return {
    contentType: "text/event-stream",
    body: events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("") + "data: [DONE]\n\n",
  };
}

const answer = { choices: [{ delta: { content: "Hi" }, finish_reason: "stop" }] };
const loading = { choices: [{ delta: { reasoning_content: "━━━━━\nloading\n━━━━━\n" } }] };

test("Load Test prefers final usage and timings over chunk estimates", async ({ page }) => {
  await queue(page, ["local"]);
  await page.route("**/v1/chat/completions", (route) => route.fulfill(stream(loading, answer, {
    choices: [], usage: { prompt_tokens: 32, completion_tokens: 12 }, timings: { predicted_ms: 500 },
  })));
  await page.getByRole("button", { name: "Go" }).click();
  const card = page.getByRole("listitem");
  for (const label of ["TTFT", "32 in", "12 out", "24.0 tok/s", "stop"]) {
    await expect(card).toContainText(label);
  }
  await expect(card).not.toContainText("≈");
});

test("Load Test excludes loader events from TTFT and estimated tokens", async ({ page }) => {
  await queue(page, ["empty", "approx"]);
  await page.route("**/v1/chat/completions", (route) => route.fulfill(
    route.request().postDataJSON().model === "empty" ? stream(loading) : stream(loading, answer)
  ));
  await page.getByRole("button", { name: "Go" }).click();
  const cards = page.getByRole("listitem");
  await expect(cards.first()).toContainText("done");
  await expect(cards.first()).not.toContainText(/TTFT|tok\/s| out/);
  await expect(cards.last()).toContainText("≈1 out");
});

for (const limit of [1, 2, 3]) {
  test(`Load Test respects parallelism of ${limit}`, async ({ page }) => {
    await queue(page, ["a", "b", "c"]);
    const field = page.getByLabel("Max parallel");
    await field.fill("0");
    const go = page.getByRole("button", { name: "Go" });
    await expect(go).toBeDisabled();
    await field.fill(limit === 3 ? "" : String(limit));
    const started: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    await page.route("**/v1/chat/completions", async (route) => {
      const model = route.request().postDataJSON().model;
      started.push(model);
      await gate;
      await route.fulfill(model === "a" ? { status: 429, body: "Busy" } : stream(answer));
    });
    await go.click();
    await expect.poll(() => started.length).toBe(limit);
    await expect(page.getByRole("listitem").filter({ hasText: "waiting" })).toHaveCount(3 - limit);
    release();
    await expect(go).toBeEnabled();
    expect(started.sort()).toEqual(["a", "b", "c"]);
    await expect(page.getByRole("listitem").first()).toContainText("429");
    await expect(page.getByRole("listitem").last()).toContainText("done");
  });
}

test("Stop keeps completed cards and skips the rest of the queue", async ({ page }) => {
  await queue(page, ["a", "b", "c"]);
  await page.getByLabel("Max parallel").fill("1");
  const started: string[] = [];
  await page.route("**/v1/chat/completions", async (route) => {
    const model = route.request().postDataJSON().model;
    started.push(model);
    if (model === "a") await route.fulfill(stream(answer));
  });
  await page.getByRole("button", { name: "Go" }).click();
  await expect.poll(() => started.length).toBe(2);
  await page.getByRole("button", { name: "Stop" }).click();
  const cards = page.getByRole("listitem");
  await expect(cards.nth(0)).toContainText("done");
  await expect(cards.nth(1)).toContainText("cancelled");
  await expect(cards.nth(2)).toContainText("skipped");
  expect(started).toEqual(["a", "b"]);
});

test("Markdown preserves duplicate rows and excludes private text", async ({ page }) => {
  await queue(page, ["a|b", "a|b", "broken"]);
  await page.getByLabel("Prompt", { exact: true }).fill("private prompt");
  await page.getByLabel("Max parallel").fill("1");
  await page.route("**/v1/chat/completions", (route) => route.fulfill(
    route.request().postDataJSON().model === "broken"
      ? { status: 500, body: "private error" }
      : stream({ choices: [{ delta: { content: "private output" } }] })
  ));
  await page.getByRole("button", { name: "Go" }).click();
  await expect(page.getByRole("row")).toHaveCount(4);
  await page.getByLabel("Max parallel").fill("3");
  const download = page.waitForEvent("download");
  await page.getByRole("button", { name: "Export Markdown" }).click();
  const file = await download;
  expect(file.suggestedFilename()).toBe("load-test.md");
  const report = await (await import("node:fs/promises")).readFile(await file.path(), "utf8");
  expect(report).toContain("Max parallel: 1");
  expect(report.split("a\\|b")).toHaveLength(3);
  expect(report).toContain("broken | error");
  expect(report).not.toContain("private");
});
