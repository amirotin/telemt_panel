import { describe, expect, it } from "vitest";
import { mergeUpstreams, upstreamLatencySamples, upstreamsPagePayload } from "./upstreams.helpers";
import { upstreams, upstreamQuality } from "../__fixtures__";
import type { TelegramProbe, UpstreamStatus } from "../../realtime/topics";

function upstream(overrides: Partial<UpstreamStatus> = {}): UpstreamStatus {
  return {
    upstream_id: 0,
    route_kind: "direct",
    address: "direct",
    weight: 1,
    scopes: "all",
    healthy: true,
    fails: 0,
    last_check_age_secs: 12,
    effective_latency_ms: 41,
    dc: [],
    ...overrides,
  };
}

const answeredProbe: TelegramProbe = {
  mode: "telegram",
  last_check_age_secs: 19,
  dc: [
    { dc: 2, status: "ok", connect_ms: 0, response_ms: 0 },
    { dc: 203, status: "ok", connect_ms: 4, response_ms: 348 },
  ],
};

const failedProbe: TelegramProbe = {
  mode: "telegram",
  last_check_age_secs: 1,
  dc: [{ dc: 203, status: "timeout", connect_ms: 8, response_ms: null }],
};

const healthyStats = {
  ...upstreams,
  upstreams: [upstream({ telegram_probe: answeredProbe, effective_latency_ms: 174 })],
};
const failedRuntime = {
  ...upstreamQuality,
  generated_at_epoch_secs: upstreams.generated_at_epoch_secs + 1,
  summary: { ...upstreamQuality.summary!, healthy_total: 0, unhealthy_total: 1 },
  upstreams: [upstream({
    telegram_probe: failedProbe,
    healthy: false,
    fails: 3,
    effective_latency_ms: null,
    last_check_age_secs: 1,
  })],
};

describe("mergeUpstreams (TELEMT_LIVE_API_DATA §7)", () => {
  it("folds the two endpoints' copies of one upstream into a single row", () => {
    const merged = mergeUpstreams(upstreams.upstreams, upstreamQuality.upstreams);
    expect(merged).toHaveLength(1);
    expect(merged[0].upstream_id).toBe(0);
    // The nested dc[] survives the merge intact — it is the block §23.5
    // wants rendered, not a casualty of joining two records.
    expect(merged[0].dc).toHaveLength(5);
  });

  it("prefers the stats copy and fills only what stats left null", () => {
    const merged = mergeUpstreams(
      [upstream({ effective_latency_ms: null, fails: 2 })],
      [upstream({ effective_latency_ms: 88, fails: 9 })],
    );
    expect(merged[0].effective_latency_ms).toBe(88);
    expect(merged[0].fails).toBe(2);
  });

  it("appends an upstream only the quality endpoint knows about, last", () => {
    const merged = mergeUpstreams([upstream({ upstream_id: 0 })], [upstream({ upstream_id: 7 })]);
    expect(merged.map((u) => u.upstream_id)).toEqual([0, 7]);
  });

  it("keys on upstream_id, not on position", () => {
    // The two endpoints have no reason to agree on order, and a fold that
    // zipped the arrays would silently graft one route's quality onto
    // another's stats. Same ids, reversed on the quality side:
    const merged = mergeUpstreams(
      [upstream({ upstream_id: 0, fails: 1 }), upstream({ upstream_id: 7, fails: 2 })],
      [
        upstream({ upstream_id: 7, address: "socks5://b:1080" }),
        upstream({ upstream_id: 0, address: "socks5://a:1080" }),
      ],
    );
    // Stats' order is the page's order, and each row kept its own partner.
    expect(merged.map((u) => u.upstream_id)).toEqual([0, 7]);
    expect(merged.map((u) => u.fails)).toEqual([1, 2]);
    // `address` is non-null on both sides, so stats wins — and the id that
    // matched is the one whose value survives.
    expect(merged.map((u) => u.address)).toEqual(["direct", "direct"]);
  });

  it("works with either half missing", () => {
    expect(mergeUpstreams(undefined, [upstream()])).toHaveLength(1);
    expect(mergeUpstreams([upstream()], undefined)).toHaveLength(1);
    expect(mergeUpstreams(undefined, undefined)).toEqual([]);
  });
});

describe("upstreamsPagePayload", () => {
  it("returns null when neither endpoint has answered", () => {
    expect(upstreamsPagePayload(null, null)).toBeNull();
    expect(upstreamsPagePayload(undefined, undefined)).toBeNull();
  });

  it("nests both response envelopes so neither borrows the DC domain's sentences", () => {
    const payload = upstreamsPagePayload(upstreams, upstreamQuality);
    expect(payload?.stats?.generated_at_epoch_secs).toBe(upstreams.generated_at_epoch_secs);
    expect(payload?.upstream_quality?.policy).toEqual(upstreamQuality.policy);
    // The bare spellings must NOT appear at the root: `reason` and
    // `generated_at_epoch_secs` are the DC domain's exact catalog keys.
    expect(Object.hasOwn(payload ?? {}, "reason")).toBe(false);
    expect(Object.hasOwn(payload ?? {}, "generated_at_epoch_secs")).toBe(false);
  });

  it("shows the four connect counters once, from stats", () => {
    const payload = upstreamsPagePayload(upstreams, upstreamQuality);
    expect(payload?.zero?.connect_attempt_total).toBe(upstreams.zero.connect_attempt_total);
    expect(payload?.zero?.connect_attempts_bucket_1).toBe(upstreams.zero.connect_attempts_bucket_1);
  });

  it("falls back to quality's four counters when the stats half is unavailable", () => {
    const payload = upstreamsPagePayload(null, upstreamQuality);
    expect(payload?.zero?.connect_attempt_total).toBe(upstreamQuality.counters.connect_attempt_total);
    // …and says nothing about the twelve buckets it does not have.
    expect(payload?.zero?.connect_attempts_bucket_1).toBeUndefined();
    expect(payload?.summary).toEqual(upstreamQuality.summary);
  });
});

describe("Telegram probe projection freshness", () => {
  it("keeps the preferred probe attempt intact and preserves its null latency", () => {
    const [merged] = mergeUpstreams(failedRuntime.upstreams, healthyStats.upstreams);
    expect(merged.telegram_probe).toBe(failedProbe);
    expect(merged.telegram_probe?.dc).toEqual([
      { dc: 203, status: "timeout", connect_ms: 8, response_ms: null },
    ]);
    expect(merged).toMatchObject({ effective_latency_ms: null, healthy: false, fails: 3 });
  });

  it("uses the newer complete probe snapshot and its health summary", () => {
    const payload = upstreamsPagePayload(healthyStats, failedRuntime);
    expect(payload?.upstreams).toEqual(failedRuntime.upstreams);
    expect(payload?.summary?.healthy_total).toBe(0);
    expect(payload?.upstreams?.[0].effective_latency_ms).toBeNull();
  });

  it("uses the runtime probe summary when the equally fresh stats row has no probe", () => {
    const payload = upstreamsPagePayload(upstreams, {
      ...failedRuntime,
      generated_at_epoch_secs: upstreams.generated_at_epoch_secs,
    });
    expect(payload?.upstreams?.[0].telegram_probe).toBe(failedProbe);
    expect(payload?.summary?.healthy_total).toBe(0);
  });

  it("keeps the stats priority when equally fresh probe projections disagree", () => {
    const payload = upstreamsPagePayload(healthyStats, {
      ...failedRuntime,
      generated_at_epoch_secs: upstreams.generated_at_epoch_secs,
    });
    expect(payload?.upstreams?.[0].telegram_probe).toBe(answeredProbe);
    expect(payload?.summary?.healthy_total).toBe(1);
  });

  it("keeps tied complete snapshots intact when an upstream id was reused", () => {
    const statsRows = [
      ...healthyStats.upstreams,
      upstream({ upstream_id: 7, route_kind: "socks5", address: "127.0.0.1:1080" }),
    ];
    const summary = {
      ...upstreams.summary!,
      configured_total: 2,
      healthy_total: 2,
      socks5_total: 1,
    };
    const payload = upstreamsPagePayload({
      ...healthyStats,
      summary,
      upstreams: statsRows,
    }, {
      ...failedRuntime,
      generated_at_epoch_secs: healthyStats.generated_at_epoch_secs,
      summary: { ...summary, healthy_total: 1, unhealthy_total: 1 },
      upstreams: [
        ...healthyStats.upstreams,
        upstream({
          upstream_id: 7,
          route_kind: "socks5",
          address: "127.0.0.1:1081",
          healthy: false,
          fails: 3,
          effective_latency_ms: null,
          telegram_probe: failedProbe,
        }),
      ],
    });
    expect(payload?.upstreams).toEqual(statsRows);
    expect(payload?.summary).toBe(summary);
  });

  it("drops an older probe when a complete newer projection no longer carries it", () => {
    const withoutProbe = {
      ...upstreams,
      generated_at_epoch_secs: failedRuntime.generated_at_epoch_secs + 1,
      upstreams: [upstream({ effective_latency_ms: null })],
    };
    const payload = upstreamsPagePayload(withoutProbe, failedRuntime);
    expect(payload?.upstreams?.[0].telegram_probe).toBeUndefined();
    expect(payload?.upstreams?.[0].effective_latency_ms).toBeNull();
    expect(payload?.summary?.healthy_total).toBe(1);
  });

  it("drops stale stats rows while the runtime source is fresh", () => {
    const staleStats = {
      ...healthyStats,
      upstreams: [...healthyStats.upstreams, upstream({ upstream_id: 88 })],
    };
    const payload = upstreamsPagePayload(staleStats, failedRuntime, { statsStale: true });
    expect(payload?.upstreams).toEqual(failedRuntime.upstreams);
    expect(payload?.summary).toEqual(failedRuntime.summary);
  });

  it("keeps legacy stats priority across different timestamps when neither has a probe", () => {
    const payload = upstreamsPagePayload(upstreams, {
      ...upstreamQuality,
      generated_at_epoch_secs: upstreams.generated_at_epoch_secs + 1,
      upstreams: [upstream({ effective_latency_ms: 66 })],
    });
    expect(payload?.upstreams?.[0].effective_latency_ms).toBe(41);
    expect(payload?.upstreams?.[0].telegram_probe).toBeUndefined();
  });
});

describe("upstream latency chart series", () => {
  it.each(["observe", "telegram"] as const)("separates the measures in %s mode", (mode) => {
    const route = upstream({
      dc: [{ dc: 2, latency_ema_ms: 12, ip_preference: "prefer_v4" }],
      telegram_probe: {
        mode,
        last_check_age_secs: 0,
        dc: [
          { dc: 2, status: "timeout", connect_ms: 7, response_ms: 340 },
          { dc: 203, status: "ok", connect_ms: 0, response_ms: 0 },
        ],
      },
    });
    expect(upstreamLatencySamples(route, "telegram")).toEqual([
      { dc: 2, latencyMs: null },
      { dc: 203, latencyMs: 0 },
    ]);
    expect(upstreamLatencySamples(route, "connect")).toEqual([
      { dc: 2, latencyMs: 12, ipPreference: "prefer_v4" },
    ]);
    expect(upstreamLatencySamples({ ...route, telegram_probe: undefined }, "telegram"))
      .toEqual([{ dc: 2, latencyMs: 12, ipPreference: "prefer_v4" }]);
  });
});
