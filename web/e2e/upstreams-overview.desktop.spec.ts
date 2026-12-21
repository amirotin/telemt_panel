import type { TelegramProbe } from "../src/realtime/topics";
import { test, expect } from "./fixtures";

test("overview and upstream details show runtime routes with minimal stats disabled", async ({
  page,
  login,
}) => {
  await login();
  await page.route("**/api/events?*", async (route) => {
    const snapshot = await (
      await page.request.get("/api/snapshot?topics=runtime,upstreams,stats")
    ).json();
    const stats = snapshot.upstreams.upstreams;
    snapshot.runtime.upstream_quality = {
      ...snapshot.runtime.upstream_quality,
      enabled: true,
      summary: { ...stats.summary, direct_total: 0, socks5_total: 1 },
      upstreams: stats.upstreams.map((row: Record<string, unknown>) => ({
        ...row,
        route_kind: "socks5",
        effective_latency_ms: 42,
        telegram_probe: undefined,
      })),
    };
    snapshot.upstreams.upstreams = {
      ...stats,
      enabled: false,
      reason: "feature_disabled",
      summary: undefined,
      upstreams: undefined,
    };
    const ts = Math.floor(Date.now() / 1000);
    await route.fulfill({
      contentType: "text/event-stream",
      body:
        "retry: 60000\n\n" +
        Object.entries(snapshot)
          .map(([topic, v]) => `event: ${topic}\ndata: ${JSON.stringify({ ts, v })}\n\n`)
          .join(""),
    });
  });
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  for (const width of [390, 1280]) {
    await page.setViewportSize({ width, height: 900 });
    await page.goto("/overview");
    const card = page.getByTestId("upstreams-card");
    await expect(card).toBeVisible();
    await expect(card).toContainText("SOCKS5");
    await expect(card).toContainText("42");
    const widget = card.locator("..");
    await expect(widget).not.toContainText("feature_disabled");
    await expect(widget).not.toContainText("Выключено");
    await widget.getByTestId("widget-action").click();
    await expect(page).toHaveURL(/\/pulse\/diag\/upstreams$/);
    await expect(page.getByTestId("upstreams-routes")).toContainText(/socks5/i);
    await expect(page.getByRole("button", { name: "CONNECT (EMA)", exact: true })).toHaveCount(0);
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth - innerWidth),
    ).toBeLessThanOrEqual(1);
  }
  expect(errors).toEqual([]);
});

test("overview and upstream details distinguish Telegram replies from CONNECT", async ({
  page,
  login,
}) => {
  await login();
  await page.route("**/api/events?*", async (route) => {
    const snapshot = await (
      await page.request.get("/api/snapshot?topics=runtime,upstreams,stats")
    ).json();
    const stats = snapshot.upstreams.upstreams;
    const ts = Math.floor(Date.now() / 1000);
    const telegramProbe: TelegramProbe = {
      mode: "telegram",
      last_check_age_secs: 19,
      dc: [
        { dc: 2, status: "timeout", connect_ms: 8, response_ms: null },
        { dc: 3, status: "invalid_response", connect_ms: 7, response_ms: null },
        { dc: 4, status: "connect_error", connect_ms: null, response_ms: null },
        { dc: 5, status: "io_error", connect_ms: 6, response_ms: null },
        { dc: 9, status: "internal_error", connect_ms: 3, response_ms: null },
        { dc: 203, status: "ok", connect_ms: 4, response_ms: 348 },
      ],
    };
    snapshot.runtime.upstream_quality = {
      ...snapshot.runtime.upstream_quality,
      enabled: true,
      generated_at_epoch_secs: ts,
      summary: { ...stats.summary, healthy_total: 0, unhealthy_total: stats.upstreams.length },
      upstreams: stats.upstreams.map((row: Record<string, unknown>) => ({
        ...row,
        healthy: false,
        fails: 3,
        effective_latency_ms: 348,
        telegram_probe: telegramProbe,
      })),
    };
    snapshot.upstreams.upstreams = {
      ...stats,
      generated_at_epoch_secs: ts - 1,
      upstreams: stats.upstreams.map((row: Record<string, unknown>) => ({
        ...row,
        effective_latency_ms: 999,
        telegram_probe: undefined,
      })),
    };
    await route.fulfill({
      contentType: "text/event-stream",
      body:
        "retry: 60000\n\n" +
        Object.entries(snapshot)
          .map(([topic, v]) => `event: ${topic}\ndata: ${JSON.stringify({ ts, v })}\n\n`)
          .join(""),
    });
  });
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  for (const width of [360, 390, 1280]) {
    await page.setViewportSize({ width, height: 900 });
    await page.goto("/overview");
    const card = page.getByTestId("upstreams-card");
    const probeSummary = card.getByTestId("upstream-telegram-probe");
    await expect(probeSummary).toBeVisible();
    await expect(probeSummary).toContainText("Ответили 1 из 6 DC");
    await expect(probeSummary).toContainText("19 с назад");
    await expect(probeSummary.locator('[data-probe-dc="203"]')).toContainText("До ответа Telegram с CONNECT 348");
    await expect(probeSummary.locator('[data-probe-dc="2"]')).toContainText("Таймаут");
    await expect(card).not.toContainText("999");
    await card.locator("..").getByTestId("widget-action").click();
    await expect(page).toHaveURL(/\/pulse\/diag\/upstreams$/);

    const detail = page.getByTestId("telegram-probe-details");
    await expect(detail).toBeVisible();
    await expect(detail).toContainText("Время до ответа включает CONNECT.");
    const dc203 = detail.locator('[data-probe-dc="203"]');
    await expect(dc203.getByRole("cell").nth(0)).toHaveText("Ответ получен");
    await expect(dc203.getByRole("cell").nth(1)).toContainText("4");
    await expect(dc203.getByRole("cell").nth(2)).toContainText("348");
    const dc2 = detail.locator('[data-probe-dc="2"]');
    await expect(dc2.getByRole("cell").nth(0)).toHaveText("Таймаут");
    await expect(dc2.getByRole("cell").nth(1)).toContainText("8");
    await expect(dc2.getByRole("cell").nth(2)).toHaveText("—");
    const chart = page.getByTestId("upstreams-dc-latency");
    const replyMetric = page.getByRole("button", { name: "Ответ Telegram", exact: true });
    const connectMetric = page.getByRole("button", { name: "CONNECT (EMA)", exact: true });
    await expect(replyMetric).toHaveAttribute("aria-pressed", "true");
    await expect(chart).toHaveAttribute("aria-label", /ответа Telegram/);
    await expect(chart.locator("[data-latency-dc]")).toHaveCount(6);
    await expect(chart.locator('[data-latency-dc="203"] strong')).toContainText("348");
    await expect(chart.locator('[data-latency-dc="2"] strong')).toHaveText("—");
    expect(await chart.locator("[data-latency-dc] strong").evaluateAll((labels) =>
      labels.every((label) => {
        const width = label.parentElement?.getBoundingClientRect().width ?? 0;
        return label.getBoundingClientRect().width <= width + 1;
      }),
    )).toBe(true);

    await connectMetric.click();
    await expect(connectMetric).toHaveAttribute("aria-pressed", "true");
    await expect(chart).toHaveAttribute("aria-label", /CONNECT/);
    await expect(chart.locator('[data-latency-dc="203"]')).toHaveCount(0);
    await expect(page.getByTestId("upstreams-route-detail")).toContainText("Маршрут исключён из выбора для DC");
    await expect(page.getByTestId("upstreams-route-detail")).not.toContainText("другие пригодные маршруты");
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth - innerWidth),
    ).toBeLessThanOrEqual(1);
  }
  expect(errors).toEqual([]);
});
