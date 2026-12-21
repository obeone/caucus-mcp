/**
 * Regression coverage for variable-height rows in the rolling message buffer.
 * WebSocket frames are mocked so no hub or peer state is changed by the test.
 */
import { expect, test, type Page, type WebSocketRoute } from "@playwright/test";
import type { RawMessage } from "../src/store/types";

const BASE = process.env["E2E_BASE_URL"] ?? "http://127.0.0.1:9765";

function message(index: number): RawMessage {
  return {
    ts: 1_700_000_000 + index,
    sender: "timeline-test",
    recipient: index % 2 === 0 ? "all" : "#test",
    kind: "message",
    content: index % 2 === 0
      ? `Message ${index}\n\n${"- A long Markdown list item.\n".repeat(12)}`
      : `Message ${index}`,
  };
}

/** Measure actual DOM geometry rather than trusting the virtualizer's cache. */
async function expectContiguousRows(page: Page) {
  const timeline = page.getByRole("log", { name: "Message timeline" });
  await expect.poll(async () => {
    return timeline.locator("[data-index]").evaluateAll((rows) => {
      if (rows.length < 2) return Number.POSITIVE_INFINITY;
      let maxError = 0;
      for (let i = 1; i < rows.length; i++) {
        const previous = rows[i - 1].getBoundingClientRect();
        const current = rows[i].getBoundingClientRect();
        maxError = Math.max(maxError, Math.abs(current.top - previous.bottom));
      }
      return maxError;
    });
  }, { message: "Adjacent virtual rows must not overlap or leave gaps" })
    .toBeLessThanOrEqual(1);
}

async function openTimeline(page: Page): Promise<WebSocketRoute> {
  let socket: WebSocketRoute | undefined;
  await page.routeWebSocket("**/ui", (ws) => {
    socket = ws;
    ws.onMessage(() => {
      ws.send(JSON.stringify({ type: "auth_ok", role: "operator", auth: false }));
      ws.send(JSON.stringify({
        type: "snapshot",
        mode: "running",
        log: Array.from({ length: 500 }, (_, i) => message(i)),
        peers: [],
        channels: {},
      }));
    });
  });
  await page.goto(BASE);
  await expect(page.getByLabel("Connection: connected")).toBeVisible();
  await expect(page.getByText("500 / 500", { exact: true })).toBeVisible();
  await expectContiguousRows(page);
  if (!socket) throw new Error("Timeline WebSocket did not connect");
  return socket;
}

test("keeps measured rows contiguous when the full ring buffer rolls", async ({ page }) => {
  const socket = await openTimeline(page);
  const timeline = page.getByRole("log", { name: "Message timeline" });
  await expect(timeline.getByText("Message 499", { exact: true })).toBeInViewport();

  for (const index of [500, 501, 502]) {
    socket.send(JSON.stringify({ type: "message", message: message(index) }));
    await expect(timeline.getByText(`Message ${index}`, { exact: true })).toBeInViewport();
    await expectContiguousRows(page);
  }
  await expect(page.getByText("500 / 500", { exact: true })).toBeVisible();
});

test("keeps measured rows contiguous when switching equally sized filters", async ({ page }) => {
  await openTimeline(page);
  const filter = page.getByRole("combobox", { name: "Filter by message type" });
  for (const type of ["broadcast", "channel", "all"]) {
    await filter.selectOption(type);
    await expect(page.getByText(type === "all" ? "500 / 500" : "250 / 500", { exact: true })).toBeVisible();
    await expectContiguousRows(page);
  }
});

test("does not jump to the latest message while reading history", async ({ page }) => {
  const socket = await openTimeline(page);
  const timeline = page.getByRole("log", { name: "Message timeline" });
  await timeline.evaluate((el) => { el.scrollTop = 0; });
  await expect(page.getByRole("button", { name: "Scroll to latest message" })).toBeVisible();
  await expect(timeline.getByText("Message 0", { exact: true })).toBeInViewport();

  socket.send(JSON.stringify({ type: "message", message: message(500) }));
  await expect(timeline.getByText("Message 0", { exact: true })).toHaveCount(0);
  await expect(timeline.getByText("Message 1", { exact: true })).toBeInViewport();
  await expect(page.getByRole("button", { name: "Scroll to latest message" })).toBeVisible();
  await expectContiguousRows(page);

  await page.getByRole("button", { name: "Scroll to latest message" }).click();
  await expect(timeline.getByText("Message 500", { exact: true })).toBeInViewport();
  await expectContiguousRows(page);
});
