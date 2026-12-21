import type {
  RuntimeUpstreamQualityData,
  RuntimeUpstreamQualityPolicy,
  TelegramProbeDc,
  UpstreamStatus,
  UpstreamSummary,
  UpstreamsData,
  ZeroUpstream,
} from "../../realtime/topics";

export interface UpstreamsResponseMeta {
  enabled: boolean;
  reason?: string;
  generated_at_epoch_secs: number;
}

export interface UpstreamQualityMeta extends UpstreamsResponseMeta {
  policy: RuntimeUpstreamQualityPolicy;
}

export interface UpstreamsPagePayload {
  upstreams?: UpstreamStatus[];
  summary?: UpstreamSummary;
  zero?: Partial<ZeroUpstream>;
  stats?: UpstreamsResponseMeta;
  upstream_quality?: UpstreamQualityMeta;
}

export function connectSuccessPct(zero: Partial<ZeroUpstream> | undefined): number | null {
  const attempts = zero?.connect_attempt_total;
  const successes = zero?.connect_success_total;
  if (attempts === undefined || successes === undefined || attempts === 0) return null;
  return (successes / attempts) * 100;
}

export function bestLatencyMs(upstreams: readonly UpstreamStatus[] | undefined): number | null {
  const measured = (upstreams ?? [])
    .map((upstream) => upstream.effective_latency_ms)
    .filter((latency): latency is number => latency !== null && latency !== undefined);
  return measured.length === 0 ? null : Math.min(...measured);
}

// upstreamsPagePayload joins the two endpoints the Upstreams domain is
// spread across into the ONE payload its bespoke view reads.
//
// This is all that is left of the old `upstreamsGroups`, which rendered the
// same upstream twice — «Апстримы #0» from `GET /v1/stats/upstreams` and
// «Качество апстрима #0» from `GET /v1/runtime/upstream-quality`, both with
// the nested `dc[]` flattened into rows. TELEMT_LIVE_API_DATA §7 records why
// that is wrong: `upstreams[]` «повторяет сущность upstream и её `dc[]`»,
// so the two are one entity seen from two endpoints.
//
// Legacy fields can fall back independently. The probe, its effective latency
// (including null) and its health belong to the same observation.
function mergeUpstream(stats: UpstreamStatus, quality: UpstreamStatus): UpstreamStatus {
  const merged = {
    ...quality,
    ...Object.fromEntries(Object.entries(stats).filter(([, value]) => value !== undefined && value !== null)),
  } as UpstreamStatus;
  const probe = stats.telegram_probe ?? quality.telegram_probe;
  if (!probe) return merged;
  const measured = stats.telegram_probe ? stats : quality;
  return {
    ...merged,
    telegram_probe: probe,
    effective_latency_ms: measured.effective_latency_ms,
    healthy: measured.healthy,
    fails: measured.fails,
    last_check_age_secs: measured.last_check_age_secs,
  };
}

export function mergeUpstreams(
  stats: readonly UpstreamStatus[] | undefined,
  quality: readonly UpstreamStatus[] | undefined,
): UpstreamStatus[] {
  const byId = new Map<number, UpstreamStatus>();
  for (const upstream of quality ?? []) byId.set(upstream.upstream_id, upstream);
  const merged: UpstreamStatus[] = [];
  for (const upstream of stats ?? []) {
    const other = byId.get(upstream.upstream_id);
    merged.push(other === undefined ? upstream : mergeUpstream(upstream, other));
    byId.delete(upstream.upstream_id);
  }
  // Quality-only ids keep Telemt's own order rather than being sorted into
  // the stats list: a route stats has not reported yet is new, and showing
  // it last is honest about that.
  return [...merged, ...byId.values()];
}

type UpstreamRouteSource = Pick<
  UpstreamsData,
  "enabled" | "generated_at_epoch_secs" | "summary" | "upstreams"
>;

interface UpstreamSourceFreshness {
  statsStale?: boolean;
  qualityStale?: boolean;
}

function hasRoutes(source: UpstreamRouteSource | null | undefined): source is UpstreamRouteSource {
  return !!source?.enabled && (source.summary !== undefined || source.upstreams !== undefined);
}

function hasCompleteRouteList(source: UpstreamRouteSource): boolean {
  return (source.upstreams?.length ?? 0) === source.summary?.configured_total;
}

export function upstreamRoutesSnapshot(
  stats: UpstreamRouteSource | null | undefined,
  quality: UpstreamRouteSource | null | undefined,
  { statsStale = false, qualityStale = false }: UpstreamSourceFreshness = {},
) {
  const single = (source: UpstreamRouteSource, stale: boolean) => ({
    upstreams: source.upstreams ?? [],
    summary: source.summary,
    stale,
  });

  if (!hasRoutes(stats)) return hasRoutes(quality) ? single(quality, qualityStale) : null;
  if (!hasRoutes(quality) || qualityStale) return single(stats, statsStale);
  if (statsStale) return single(quality, false);

  // Keep the summary with the source reporting the newest probe window.
  // Equal timestamps and two legacy sources retain the stats priority.
  const statsHaveProbes = stats.upstreams?.some((row) => row.telegram_probe);
  const qualityHasProbes = quality.upstreams?.some((row) => row.telegram_probe);
  const statsTime = stats.generated_at_epoch_secs;
  const qualityTime = quality.generated_at_epoch_secs;
  const preferQuality = qualityHasProbes && (!statsHaveProbes || qualityTime > statsTime);
  if (
    (statsHaveProbes || qualityHasProbes)
    && Number.isFinite(statsTime)
    && Number.isFinite(qualityTime)
  ) {
    if (statsTime === qualityTime) {
      if (hasCompleteRouteList(stats) && hasCompleteRouteList(quality)) {
        return single(preferQuality ? quality : stats, false);
      }
    } else {
      const newer = qualityTime > statsTime ? quality : stats;
      if (hasCompleteRouteList(newer)) return single(newer, false);
    }
  }
  return preferQuality
    ? {
        upstreams: mergeUpstreams(quality.upstreams, stats.upstreams),
        summary: quality.summary,
        stale: false,
      }
    : {
        upstreams: mergeUpstreams(stats.upstreams, quality.upstreams),
        summary: stats.summary ?? quality.summary,
        stale: false,
      };
}

export function telegramProbeTimings(dc: TelegramProbeDc) {
  return {
    connectMs: dc.status === "connect_error" ? null : dc.connect_ms,
    responseMs: dc.status === "ok" ? dc.response_ms : null,
  };
}

export type UpstreamLatencySeries = "telegram" | "connect";

export function upstreamLatencySamples(route: UpstreamStatus, series: UpstreamLatencySeries): Array<{
  dc: number;
  latencyMs: number | null;
  ipPreference?: string;
}> {
  if (series === "telegram" && route.telegram_probe) {
    return route.telegram_probe.dc.map((entry) => ({
      dc: entry.dc,
      latencyMs: telegramProbeTimings(entry).responseMs,
    }));
  }
  return route.dc.map((entry) => ({
    dc: entry.dc,
    latencyMs: entry.latency_ema_ms,
    ipPreference: entry.ip_preference,
  }));
}

export function upstreamsPagePayload(
  stats: UpstreamsData | null | undefined,
  quality: RuntimeUpstreamQualityData | null | undefined,
  freshness?: UpstreamSourceFreshness,
): UpstreamsPagePayload | null {
  if (!stats && !quality) return null;
  const routing = upstreamRoutesSnapshot(stats, quality, freshness);
  const upstreams = routing?.upstreams ?? [];
  const summary = routing?.summary;
  // The four connect counters live on both endpoints under different names
  // (`zero` vs `counters`) and mean the same thing. The page shows them
  // once; quality's copy is the fallback for a build where the stats half
  // is unavailable.
  const zero = stats?.zero ?? quality?.counters;
  return {
    ...(upstreams.length > 0 ? { upstreams } : {}),
    ...(summary !== undefined ? { summary } : {}),
    ...(zero !== undefined ? { zero } : {}),
    ...(stats
      ? {
          stats: {
            enabled: stats.enabled,
            ...(stats.reason !== undefined ? { reason: stats.reason } : {}),
            generated_at_epoch_secs: stats.generated_at_epoch_secs,
          },
        }
      : {}),
    ...(quality
      ? {
          upstream_quality: {
            enabled: quality.enabled,
            ...(quality.reason !== undefined ? { reason: quality.reason } : {}),
            generated_at_epoch_secs: quality.generated_at_epoch_secs,
            policy: quality.policy,
          },
        }
      : {}),
  };
}
