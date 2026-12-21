import { useSnapshot } from "../../realtime";
import type { RuntimeTopic, TelegramProbe, UpstreamStatus, UpstreamsTopic } from "../../realtime/topics";
import { StatePill } from "../../ui/StatePill";
import { Skeleton } from "../../ui/Skeleton";
import { EmptyState } from "../../ui/EmptyState";
import { fill, formatNumber, useStrings } from "../../i18n";
import { cn } from "../../lib/cn";
import { WidgetFrame } from "../WidgetFrame";
import { telegramProbeTimings, upstreamRoutesSnapshot } from "../diag/upstreams.helpers";
import { formatRtt } from "../formatting";
import {
  computeUpstreams,
  computeUpstreamsCard,
  summarizeTelegramProbe,
  type UpstreamsCardView,
} from "./upstreams.helpers";

// UpstreamsWidget — «Апстримы» as concept §12's adaptive card, third in
// §13's infrastructure stack.
//
// It used to be a list: one row per configured route, name, address and a
// state pill. On every install this panel has met that list is exactly one
// row long and it reads «direct · direct · Здоров» — three words for one
// fact. §12 asks for the opposite discipline: say the configuration the
// operator HAS, and let the card grow if they ever build a bigger one.
//
// So a direct-only fleet is «● Direct · В норме · 103 мс», and a mixed one
// is «● 3 / 3 · Direct · SOCKS5 ×2 · 32 мс в среднем» — the same card, the
// same payload, no second layout held open for a configuration that may
// never exist.
export function UpstreamsWidget() {
  const s = useStrings();
  const topic = useSnapshot<UpstreamsTopic>("upstreams");
  const runtime = useSnapshot<RuntimeTopic>("runtime");
  const data = upstreamRoutesSnapshot(topic.data?.upstreams, runtime.data?.upstream_quality, {
    statsStale: topic.stale || !!topic.error,
    qualityStale: runtime.stale || !!runtime.error,
  });
  const loading = !data && [topic, runtime].some((snapshot) => !snapshot.data && !snapshot.error);
  const routes = data?.upstreams ?? [];
  const telegramLatency = routes.some((route) => route.telegram_probe?.mode === "telegram");
  const view = computeUpstreams(data && { enabled: true, ...data });
  const card =
    view.status === "ok" && data !== null ? computeUpstreamsCard(view, data) : null;

  return (
    <WidgetFrame
      title={s.pulse.widgets.upstreams}
      diagDomain="upstreams"
      stale={data?.stale}
      badge={card && card.total > 0 ? <HealthPill card={card} /> : undefined}
    >
      {loading && <Skeleton className="h-12 w-full" />}
      {!loading && !card && <EmptyState title={s.pulse.upstreams.unavailable} />}
      {card && card.total === 0 && <EmptyState title={s.pulse.upstreams.empty} />}
      {card && card.total > 0 && (
        <div
          data-testid="upstreams-card"
          className="flex flex-col gap-1"
        >
          <p className="truncate text-meta text-text" data-testid="upstreams-kinds">
            {card.kinds
              .map((kind) => (kind.count > 1 ? `${kind.label} ×${kind.count}` : kind.label))
              .join(" · ")}
          </p>
          {card.latencyMs !== null && (
            <p className="text-micro tabular-nums text-text-muted" data-testid="upstreams-latency">
              {telegramLatency && <>{s.pulse.upstreams.probe.effectiveLatency}{" · "}</>}
              {formatNumber(s, Math.round(card.latencyMs))} {s.pulse.dc.rttUnit}
              {!card.directOnly && ` ${s.pulse.upstreams.onAverage}`}
            </p>
          )}
          <div className="mt-1 flex flex-col border-t border-border pt-1.5">
            {routes.slice(0, 3).map((upstream) => (
              <UpstreamRow key={upstream.upstream_id} upstream={upstream} />
            ))}
            {routes.length > 3 && (
              <span className="pt-1 text-micro text-text-faint">
                {fill(s.pulse.upstreams.more, { count: formatNumber(s, routes.length - 3) })}
              </span>
            )}
          </div>
        </div>
      )}
    </WidgetFrame>
  );
}

function UpstreamRow({ upstream }: { upstream: UpstreamStatus }) {
  const s = useStrings();
  const latency = formatRtt(upstream.effective_latency_ms, s, { precision: 0 });
  return (
    <div className="min-w-0">
      <div className="grid grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-2 py-1 text-micro">
        <span
          aria-hidden="true"
          className={cn("h-1.5 w-1.5 rounded-full", upstream.healthy ? "bg-ok" : "bg-error")}
        />
        <span className="min-w-0 truncate text-text-muted">
          <span className="font-semibold uppercase text-text">{upstream.route_kind}</span>
          <span className="sr-only">
            {upstream.healthy ? s.pulse.upstreams.healthy : s.pulse.upstreams.unhealthy}
          </span>
          {upstream.scopes && ` · ${upstream.scopes}`}
          {` · ${fill(s.pulse.upstreams.checkedAgo, { seconds: formatNumber(s, upstream.last_check_age_secs) })}`}
        </span>
        <span className="font-mono tabular-nums text-text">{latency}</span>
      </div>
      {upstream.telegram_probe && <UpstreamProbeSummary probe={upstream.telegram_probe} />}
    </div>
  );
}

function UpstreamProbeSummary({ probe }: { probe: TelegramProbe }) {
  const s = useStrings();
  const labels = s.pulse.upstreams.probe;
  const { ok, samples } = summarizeTelegramProbe(probe);
  const total = probe.dc.length;
  return (
    <div className="ml-3.5 border-l border-border pl-2 pb-1.5 text-micro" data-testid="upstream-telegram-probe">
      <p className="flex flex-wrap gap-x-2 gap-y-0.5 text-text-muted">
        <strong className="text-text">{labels.title}</strong>
        <span>{labels.mode[probe.mode]}</span>
        <span>{fill(labels.age, { seconds: formatNumber(s, probe.last_check_age_secs) })}</span>
      </p>
      {total === 0 ? (
        <p className="text-text-muted">{labels.empty}</p>
      ) : (
        <p className="flex flex-wrap gap-x-2 text-text-muted">
          <span>{fill(labels.replied, { ok: formatNumber(s, ok), total: formatNumber(s, total) })}</span>
          {ok < total && (
            <span className="text-warn">
              {fill(labels.failed, { count: formatNumber(s, total - ok) })}
            </span>
          )}
        </p>
      )}
      {samples.map((dc) => {
        const { connectMs, responseMs } = telegramProbeTimings(dc);
        return (
          <p key={dc.dc} className="flex flex-wrap gap-x-2 gap-y-0.5 text-text-muted" data-probe-dc={dc.dc}>
            <strong className="text-text">DC {formatNumber(s, dc.dc)}</strong>
            <span className={dc.status === "ok" ? "text-ok" : "text-warn"}>{labels.status[dc.status]}</span>
            <span className="tabular-nums">{labels.connect} {formatRtt(connectMs, s, { precision: "adaptive" })}</span>
            <span className="tabular-nums">{labels.responseWithConnect} {formatRtt(responseMs, s, { precision: "adaptive" })}</span>
          </p>
        );
      })}
    </div>
  );
}

// One route that works needs no arithmetic: «В норме» says it. More than
// one, and the fraction is the only honest headline — «2 / 3» is a
// different fact from «unhealthy: 1» when the third is what carries the
// traffic.
function HealthPill({ card }: { card: UpstreamsCardView }) {
  const s = useStrings();
  if (card.directOnly) {
    return (
      <StatePill state={card.tone}>
        {card.tone === "ok" ? s.pulse.upstreams.healthy : s.pulse.upstreams.unhealthy}
      </StatePill>
    );
  }
  return (
    <StatePill state={card.tone}>
      {fill(s.pulse.upstreams.healthyOf, {
        healthy: formatNumber(s, card.healthy),
        total: formatNumber(s, card.total),
      })}
    </StatePill>
  );
}
