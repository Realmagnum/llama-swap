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
