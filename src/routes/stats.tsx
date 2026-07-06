import { useState } from "react";
import { createFileRoute } from "@tanstack/react-router";
import { useQuery } from "@tanstack/react-query";
import {
  Activity,
  AlertTriangle,
  CheckCircle2,
  Clock,
  Cpu,
  History,
  Loader2,
  Repeat,
  TrendingUp,
  Wrench,
  XCircle,
  Zap,
} from "lucide-react";
import { AppShell } from "@/components/app-shell";
import { api, type AuditEntry, type Insights, type PassRateBucket, type Stats } from "@/lib/api";
import { useProject } from "@/lib/use-project";
import { cn } from "@/lib/utils";

export const Route = createFileRoute("/stats")({
  head: () => ({
    meta: [
      { title: "Statistics — Pixie" },
      { name: "description", content: "Model token usage, tool calls, and run outcomes." },
    ],
  }),
  component: StatsPage,
});

function fmt(n: number) {
  return n.toLocaleString();
}
function secs(ms: number) {
  return ms > 0 ? `${(ms / 1000).toFixed(2)}s` : "—";
}

function StatsPage() {
  const { currentProjectId } = useProject();
  const {
    data: stats,
    isLoading,
    isError,
    error,
  } = useQuery({
    queryKey: ["stats", currentProjectId],
    queryFn: () => api.getStats(currentProjectId!),
    enabled: !!currentProjectId,
    refetchInterval: 4000,
  });

  const { data: history = [] } = useQuery({
    queryKey: ["stats-history", currentProjectId],
    queryFn: () => api.getPassRateHistory(currentProjectId!, 30),
    enabled: !!currentProjectId,
    refetchInterval: 30_000,
  });

  const { data: insights } = useQuery({
    queryKey: ["stats-insights", currentProjectId],
    queryFn: () => api.getInsights(currentProjectId!),
    enabled: !!currentProjectId,
    refetchInterval: 15_000,
  });

  return (
    <AppShell title="Statistics" breadcrumb="Insights">
      <div className="p-4 md:p-6">
        <div className="mb-5">
          <h1 className="font-display text-2xl font-semibold tracking-tight">Statistics</h1>
          <p className="mt-1 text-sm text-muted-foreground">
            Live model usage, tool calls, and run outcomes for this project.
          </p>
        </div>

        {!currentProjectId && (
          <Empty>Select or create a project (top-left) to view its statistics.</Empty>
        )}
        {isError && (
          <div className="rounded-xl border border-destructive/40 bg-destructive/5 p-5 text-sm text-destructive">
            <AlertTriangle className="mb-2 h-5 w-5" />
            Couldn't reach the backend:{" "}
            <span className="font-mono">{(error as Error)?.message}</span>
          </div>
        )}
        {isLoading && (
          <div className="flex items-center gap-2 text-sm text-muted-foreground">
            <Loader2 className="h-4 w-4 animate-spin" /> Loading statistics…
          </div>
        )}

        {stats && (
          <StatsBody
            stats={stats}
            history={history}
            insights={insights}
            projectId={currentProjectId}
          />
        )}
      </div>
    </AppShell>
  );
}

function StatsBody({
  stats,
  history,
  insights,
  projectId,
}: {
  stats: Stats;
  history: PassRateBucket[];
  insights?: Insights;
  projectId: string | null;
}) {
  const { usage, outcomes, slowest, failing, model } = stats;
  const toolEntries = Object.entries(usage.toolCalls).sort((a, b) => b[1] - a[1]);

  return (
    <div className="space-y-6">
      {insights && (
        <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
          <Section title="Flaky tests" icon={Repeat}>
            {insights.flaky.length === 0 ? (
              <p className="text-sm text-muted-foreground">None — results are consistent.</p>
            ) : (
              <ul className="space-y-1.5">
                {insights.flaky.map((f) => (
                  <li key={f.code} className="flex items-center gap-2 text-sm">
                    <span className="font-mono text-[10px] uppercase tracking-wider text-muted-foreground">
                      {f.code}
                    </span>
                    <span className="min-w-0 flex-1 truncate text-foreground">{f.title}</span>
                    <span className="shrink-0 text-xs text-warning">
                      {f.passes}✓ / {f.fails}✗
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </Section>
          <Section title="Since last run" icon={TrendingUp}>
            <div className="space-y-2 text-sm">
              <DiffRow label="Newly failed" tone="destructive" rows={insights.diff.newlyFailed} />
              <DiffRow label="Newly passed" tone="success" rows={insights.diff.newlyPassed} />
              <DiffRow
                label="Slower"
                tone="warning"
                rows={insights.diff.slower.map((s) => ({
                  code: s.code,
                  title: `${s.title} (${secs(s.prevMs)} → ${secs(s.lastMs)})`,
                }))}
              />
            </div>
          </Section>
        </div>
      )}
      {/* Pass-rate over time — full-bleed chart */}
      <section className="-mx-4 md:-mx-6 overflow-hidden border-y border-border bg-card">
        <div className="px-4 pt-4 pb-1 md:px-6">
          <h2 className="mb-3 flex items-center gap-2 text-sm font-semibold">
            <TrendingUp className="h-4 w-4 text-primary" />
            Pass rate over time (last 30 days)
          </h2>
        </div>
        <PassRateChart buckets={history} />
      </section>

      {/* Model usage */}
      <Section title="Model usage" icon={Cpu}>
        <div className="mb-3 flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
          <span className="font-mono text-foreground">{model.name}</span>
          <span
            className={cn(
              "inline-flex items-center gap-1 rounded-full px-2 py-0.5 font-medium",
              model.reachable ? "bg-success/15 text-success" : "bg-destructive/15 text-destructive",
            )}
          >
            <span
              className={cn(
                "h-1.5 w-1.5 rounded-full",
                model.reachable ? "bg-success" : "bg-destructive",
              )}
            />
            {model.reachable ? "online" : "offline"}
          </span>
          <span className="rounded-full bg-muted px-2 py-0.5 font-medium text-foreground">
            resolved: <span className="font-mono">{model.resolved}</span>
          </span>
          <span
            className={cn(
              "inline-flex items-center gap-1 rounded-full px-2 py-0.5 font-medium",
              model.selectedAvailable ? "bg-success/15 text-success" : "bg-warning/15 text-warning",
            )}
          >
            {model.selectedAvailable ? "selected model available" : "falling back to another model"}
          </span>
        </div>
        <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
          <Metric label="Total tokens" value={fmt(usage.totalTokens)} icon={Zap} />
          <Metric label="Prompt tokens" value={fmt(usage.promptTokens)} />
          <Metric label="Response tokens" value={fmt(usage.responseTokens)} />
          <Metric label="Model requests" value={fmt(usage.requests)} />
        </div>
      </Section>

      {/* Tool calls */}
      <Section title="Tool calls" icon={Wrench}>
        {toolEntries.length === 0 ? (
          <p className="text-sm text-muted-foreground">No tool calls yet.</p>
        ) : (
          <div className="space-y-2">
            {toolEntries.map(([name, count]) => {
              const max = toolEntries[0][1] || 1;
              return (
                <div key={name} className="flex items-center gap-3">
                  <span className="w-32 shrink-0 truncate font-mono text-xs text-foreground">
                    {name}
                  </span>
                  <div className="h-2 flex-1 overflow-hidden rounded-full bg-muted">
                    <div
                      className="h-full rounded-full bg-primary"
                      style={{ width: `${Math.round((count / max) * 100)}%` }}
                    />
                  </div>
                  <span className="w-10 shrink-0 text-right font-mono text-xs text-muted-foreground">
                    {fmt(count)}
                  </span>
                </div>
              );
            })}
            <p className="pt-1 text-[11px] text-muted-foreground">
              {fmt(usage.toolRequests)} tool call{usage.toolRequests === 1 ? "" : "s"} total
            </p>
          </div>
        )}
      </Section>

      {/* Run outcomes */}
      <Section title="Run outcomes" icon={Activity}>
        <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
          <Metric label="Passed" value={fmt(outcomes.passed)} icon={CheckCircle2} tone="success" />
          <Metric label="Failed" value={fmt(outcomes.failed)} icon={XCircle} tone="destructive" />
          <Metric label="Pass rate" value={`${outcomes.passRate}%`} />
          <Metric label="Avg duration" value={secs(outcomes.avgDurationMs)} icon={Clock} />
        </div>
      </Section>

      {/* Per-test breakdown */}
      <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
        <Section title="Slowest tests" icon={Clock}>
          <Breakdown
            rows={slowest.map((s) => ({ code: s.code, title: s.title, right: secs(s.durationMs) }))}
            empty="No timed runs yet."
          />
        </Section>
        <Section title="Most-failing tests" icon={XCircle}>
          <Breakdown
            rows={failing.map((f) => ({
              code: f.code,
              title: f.title,
              right: `${f.fails}×`,
            }))}
            empty="No failures recorded."
          />
        </Section>
      </div>

      {/* Recent activity (audit log) */}
      <RecentActivity projectId={projectId} />
    </div>
  );
}

// ── Recent activity (audit log) ───────────────────────────────────────────────

const ACTION_LABELS: Record<string, string> = {
  "project.create": "Project created",
  "project.delete": "Project deleted",
  "project.import": "Project imported",
  "suite.generate": "Test suite generated",
  "run.start": "Run started",
  "run.start-all": "Queue run started",
  "run.stop": "Runs stopped",
};

function timeAgo(iso: string) {
  const then = new Date(iso).getTime();
  const diff = Date.now() - then;
  if (!Number.isFinite(diff)) return "";
  const mins = Math.floor(diff / 60000);
  if (mins < 1) return "just now";
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h ago`;
  const days = Math.floor(hrs / 24);
  return `${days}d ago`;
}

function RecentActivity({ projectId }: { projectId: string | null }) {
  const { data: entries = [] } = useQuery({
    queryKey: ["audit", projectId],
    queryFn: () => api.listAudit(projectId, 25),
    enabled: !!projectId,
    refetchInterval: 10_000,
  });

  return (
    <Section title="Recent activity" icon={History}>
      {entries.length === 0 ? (
        <p className="text-sm text-muted-foreground">No recorded activity yet.</p>
      ) : (
        <ul className="space-y-1.5">
          {entries.map((e: AuditEntry) => (
            <li key={e.id} className="flex items-center gap-3 text-sm">
              <span className="w-36 shrink-0 truncate text-xs font-medium text-foreground">
                {ACTION_LABELS[e.action] ?? e.action}
              </span>
              <span className="min-w-0 flex-1 truncate text-muted-foreground">{e.detail}</span>
              <span className="shrink-0 font-mono text-[11px] text-muted-foreground">
                {timeAgo(e.at)}
              </span>
            </li>
          ))}
        </ul>
      )}
    </Section>
  );
}

// ── Pass-rate chart ───────────────────────────────────────────────────────────

const CHART_H = 300;
const CHART_PAD_Y = 28;
const LABEL_H = 32;

function PassRateChart({ buckets }: { buckets: PassRateBucket[] }) {
  // Tooltip state — must be declared before any early return (rules of hooks).
  const [tooltip, setTooltip] = useState<{
    x: number;
    y: number;
    bucket: PassRateBucket;
  } | null>(null);

  const hasData = buckets.some((b) => b.total > 0);

  if (!hasData) {
    return (
      <p className="py-6 text-center text-sm text-muted-foreground">
        No runs recorded yet — complete some test runs to see the trend here.
      </p>
    );
  }

  // Only draw points for days that have runs; interpolate the line through them.
  const activeBuckets = buckets.filter((b) => b.passRate !== null);
  const n = buckets.length;

  // SVG coordinate helpers — viewBox is 0..1000 x (CHART_H + LABEL_H)
  const xOf = (i: number) => (i / (n - 1)) * 1000;
  const yOf = (rate: number) => CHART_PAD_Y + (1 - rate / 100) * (CHART_H - CHART_PAD_Y * 2);

  // Build the polyline points string for active data points only.
  const activePoints = activeBuckets.map((b) => {
    const idx = buckets.indexOf(b);
    return `${xOf(idx).toFixed(1)},${yOf(b.passRate as number).toFixed(1)}`;
  });

  // Grid lines at 0%, 50%, 100%
  const gridLines = [0, 50, 100].map((pct) => ({
    y: yOf(pct),
    label: `${pct}%`,
  }));

  // X-axis labels: first, middle, last
  const xLabels = [0, Math.floor(n / 2), n - 1].map((i) => ({
    x: xOf(i),
    label: buckets[i]?.date.slice(5) ?? "", // "MM-DD"
  }));

  return (
    <div className="relative w-full select-none">
      <svg
        viewBox={`0 0 1000 ${CHART_H + LABEL_H}`}
        className="w-full"
        style={{ height: CHART_H + LABEL_H, maxHeight: 400 }}
        preserveAspectRatio="none"
        onMouseLeave={() => setTooltip(null)}
      >
        {/* Grid lines */}
        {gridLines.map(({ y, label }) => (
          <g key={label}>
            <line
              x1={0}
              y1={y}
              x2={1000}
              y2={y}
              stroke="currentColor"
              strokeOpacity={0.1}
              strokeWidth={1}
              className="text-foreground"
            />
            <text x={6} y={y - 5} fontSize={12} className="fill-muted-foreground" opacity={0.6}>
              {label}
            </text>
          </g>
        ))}

        {/* Filled area under the line */}
        {activePoints.length > 1 && (
          <polygon
            points={[
              `${activePoints[0].split(",")[0]},${yOf(0)}`,
              ...activePoints,
              `${activePoints[activePoints.length - 1].split(",")[0]},${yOf(0)}`,
            ].join(" ")}
            className="fill-success/10"
          />
        )}

        {/* Line */}
        {activePoints.length > 1 && (
          <polyline
            points={activePoints.join(" ")}
            fill="none"
            className="stroke-success"
            strokeWidth={3}
            strokeLinejoin="round"
            strokeLinecap="round"
          />
        )}

        {/* Dots for each active data point + hover targets */}
        {buckets.map((b, i) => {
          const x = xOf(i);
          // Hover hit area for every column (transparent, full height)
          return (
            <rect
              key={b.date}
              x={x - 500 / n}
              y={0}
              width={1000 / n}
              height={CHART_H}
              fill="transparent"
              onMouseEnter={() => {
                if (b.passRate === null) return;
                setTooltip({ x, y: yOf(b.passRate), bucket: b });
              }}
            />
          );
        })}

        {activeBuckets.map((b) => {
          const idx = buckets.indexOf(b);
          const x = xOf(idx);
          const y = yOf(b.passRate as number);
          const isTooltipped = tooltip?.bucket.date === b.date;
          return (
            <circle
              key={b.date}
              cx={x}
              cy={y}
              r={isTooltipped ? 14 : 8}
              className={cn(
                "stroke-card transition-all",
                b.passRate === 100
                  ? "fill-success"
                  : b.passRate === 0
                    ? "fill-destructive"
                    : "fill-primary",
              )}
              strokeWidth={3}
            />
          );
        })}

        {/* X-axis labels */}
        {xLabels.map(({ x, label }) => (
          <text
            key={label}
            x={x}
            y={CHART_H + LABEL_H - 6}
            fontSize={12}
            textAnchor="middle"
            className="fill-muted-foreground"
            opacity={0.6}
          >
            {label}
          </text>
        ))}
      </svg>

      {/* Tooltip */}
      {tooltip && (
        <div
          className="pointer-events-none absolute z-10 rounded-lg border border-border bg-card px-3 py-2 text-xs shadow-xl"
          style={{
            left: `${(tooltip.x / 1000) * 100}%`,
            top: `${(tooltip.y / (CHART_H + LABEL_H)) * 100}%`,
            transform: "translate(-50%, -120%)",
          }}
        >
          <div className="font-medium text-foreground">{tooltip.bucket.date}</div>
          <div className="mt-0.5 text-muted-foreground">
            Pass rate:{" "}
            <span className="font-mono font-semibold text-foreground">
              {tooltip.bucket.passRate}%
            </span>
          </div>
          <div className="text-muted-foreground">
            {tooltip.bucket.passed} passed · {tooltip.bucket.failed} failed
          </div>
        </div>
      )}
    </div>
  );
}

// ── Shared UI primitives ──────────────────────────────────────────────────────

function Section({
  title,
  icon: Icon,
  children,
}: {
  title: string;
  icon: React.ComponentType<{ className?: string }>;
  children: React.ReactNode;
}) {
  return (
    <section className="rounded-xl border border-border bg-card p-4">
      <h2 className="mb-3 flex items-center gap-2 text-sm font-semibold">
        <Icon className="h-4 w-4 text-primary" />
        {title}
      </h2>
      {children}
    </section>
  );
}

function Metric({
  label,
  value,
  icon: Icon,
  tone,
}: {
  label: string;
  value: string;
  icon?: React.ComponentType<{ className?: string }>;
  tone?: "success" | "destructive";
}) {
  return (
    <div className="rounded-lg border border-border bg-background/40 px-3 py-2.5">
      <div className="flex items-center gap-1 text-[10px] uppercase tracking-wide text-muted-foreground">
        {Icon && <Icon className="h-3 w-3" />}
        {label}
      </div>
      <div
        className={cn(
          "mt-1 font-mono text-lg font-semibold",
          tone === "success" && "text-success",
          tone === "destructive" && "text-destructive",
        )}
      >
        {value}
      </div>
    </div>
  );
}

function Breakdown({
  rows,
  empty,
}: {
  rows: Array<{ code: string; title: string; right: string }>;
  empty: string;
}) {
  if (rows.length === 0) return <p className="text-sm text-muted-foreground">{empty}</p>;
  return (
    <ul className="space-y-1.5">
      {rows.map((r) => (
        <li key={r.code} className="flex items-center gap-2 text-sm">
          <span className="font-mono text-[10px] uppercase tracking-wider text-muted-foreground">
            {r.code}
          </span>
          <span className="min-w-0 flex-1 truncate text-foreground">{r.title}</span>
          <span className="shrink-0 font-mono text-xs text-muted-foreground">{r.right}</span>
        </li>
      ))}
    </ul>
  );
}

function DiffRow({
  label,
  tone,
  rows,
}: {
  label: string;
  tone: "destructive" | "success" | "warning";
  rows: Array<{ code: string; title: string }>;
}) {
  const color =
    tone === "destructive"
      ? "text-destructive"
      : tone === "success"
        ? "text-success"
        : "text-warning";
  return (
    <div>
      <div className={cn("text-[11px] font-medium uppercase tracking-wide", color)}>
        {label} ({rows.length})
      </div>
      {rows.length === 0 ? (
        <p className="text-[11px] text-muted-foreground">—</p>
      ) : (
        <ul className="mt-0.5 space-y-0.5">
          {rows.map((r) => (
            <li key={r.code} className="flex items-center gap-2 text-xs">
              <span className="font-mono text-[10px] uppercase text-muted-foreground">
                {r.code}
              </span>
              <span className="min-w-0 flex-1 truncate text-foreground">{r.title}</span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function Empty({ children }: { children: React.ReactNode }) {
  return (
    <div className="rounded-xl border border-dashed border-border/70 p-10 text-center text-sm text-muted-foreground">
      {children}
    </div>
  );
}
