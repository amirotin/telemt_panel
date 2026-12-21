import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, expect, it, vi } from "vitest";
import { setLocalePreference } from "../../i18n";
import type { RuntimeTopic, TelegramProbe } from "../../realtime/topics";
import type { TopicSnapshot } from "../../realtime/types";
import { runtimeSnapshot, upstreamQuality } from "../__fixtures__";
import { UpstreamsPage } from "./UpstreamsPage";

const feed = vi.hoisted(() => ({ runtime: null as RuntimeTopic | null }));
vi.mock("../../realtime", () => ({
  useSnapshot: (topic: string): TopicSnapshot<RuntimeTopic> => ({
    data: topic === "runtime" ? feed.runtime : null,
    ts: upstreamQuality.generated_at_epoch_secs,
    stale: false,
    error: null,
  }),
}));
vi.mock("@tanstack/react-router", () => ({ useNavigate: () => vi.fn() }));

beforeEach(() => setLocalePreference("ru"));

it.each([
  { mode: "telegram", healthy: false, fails: 0, showThreshold: false },
  { mode: "telegram", healthy: false, fails: 1, showThreshold: false },
  { mode: "telegram", healthy: true, fails: 0, showThreshold: true },
  { mode: "observe", healthy: false, fails: 3, showThreshold: true },
  { mode: null, healthy: false, fails: 3, showThreshold: true },
] as const)("shows the failure streak for $mode with healthy=$healthy and fails=$fails", ({
  mode,
  healthy,
  fails,
  showThreshold,
}) => {
  const probe: TelegramProbe | undefined = mode === null ? undefined : {
    mode,
    last_check_age_secs: 1,
    dc: [{
      dc: 203,
      status: healthy ? "ok" : "timeout",
      connect_ms: 8,
      response_ms: healthy ? 45 : null,
    }],
  };
  feed.runtime = {
    ...runtimeSnapshot,
    upstream_quality: {
      ...upstreamQuality,
      summary: {
        ...upstreamQuality.summary!,
        healthy_total: Number(healthy),
        unhealthy_total: Number(!healthy),
      },
      upstreams: upstreamQuality.upstreams!.map((route) => ({
        ...route,
        healthy,
        fails,
        ...(probe ? { telegram_probe: probe } : {}),
      })),
    },
  };

  const page = document.createElement("div");
  page.innerHTML = renderToStaticMarkup(<UpstreamsPage />);
  const streak = Array.from(page.querySelectorAll("p"))
    .find((label) => label.textContent === "Серия неудач")?.parentElement;
  expect(page.textContent).toContain(healthy ? "Пригоден" : "Исключён из выбора");
  expect(streak?.querySelector("strong")?.textContent).toBe(showThreshold ? `${fails} / 3` : String(fails));
  expect(streak?.querySelector("p:last-child")?.textContent)
    .toBe(showThreshold ? "до исключения из выбора" : "неудач подряд");
});
