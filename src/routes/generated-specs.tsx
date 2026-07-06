import { useEffect, useState } from "react";
import { createFileRoute } from "@tanstack/react-router";
import { useQuery } from "@tanstack/react-query";
import { Download, FileCode2, FileSpreadsheet, Loader2, AlertTriangle, X } from "lucide-react";
import { AppShell } from "@/components/app-shell";
import { api, type ReportRow } from "@/lib/api";
import { useProject } from "@/lib/use-project";
import { cn } from "@/lib/utils";

export const Route = createFileRoute("/generated-specs")({
  head: () => ({
    meta: [
      { title: "Test report — Pixie" },
      {
        name: "description",
        content: "Download the Pixie agent's test run results as Excel or a shareable HTML report.",
      },
    ],
  }),
  component: TestReportPage,
});

const STATUS_BADGE: Record<ReportRow["status"], string> = {
  Pass: "bg-success/15 text-success",
  Fail: "bg-destructive/15 text-destructive",
  Pending: "bg-warning/15 text-warning",
};

function TestReportPage() {
  const { currentProjectId } = useProject();
  const {
    data: rows = [],
    isLoading,
    isError,
    error,
  } = useQuery({
    queryKey: ["report-rows", currentProjectId],
    queryFn: () => api.getReportRows(currentProjectId!),
    enabled: !!currentProjectId,
  });

  const [reproduceModal, setReproduceModal] = useState<{
    testCase: string;
    reproduce: string;
  } | null>(null);
  const [busy, setBusy] = useState<null | "excel" | "html">(null);
  const [exportError, setExportError] = useState("");

  async function runExport(kind: "excel" | "html") {
    if (!currentProjectId || busy) return;
    setBusy(kind);
    setExportError("");
    try {
      if (kind === "excel") await api.downloadReport(currentProjectId);
      else await api.downloadReportHtml(currentProjectId);
    } catch (e) {
      // AuthError is handled globally (shows the login gate); surface others.
      if ((e as Error)?.name !== "AuthError")
        setExportError((e as Error)?.message || "Export failed.");
    } finally {
      setBusy(null);
    }
  }

  const counts = rows.reduce(
    (acc, r) => {
      acc[r.status] += 1;
      return acc;
    },
    { Pass: 0, Fail: 0, Pending: 0 } as Record<ReportRow["status"], number>,
  );

  return (
    <AppShell
      title="Test report"
      breadcrumb="Results"
      actions={
        currentProjectId && rows.length > 0 ? (
          <div className="flex flex-wrap items-center gap-2">
            <button
              onClick={() => runExport("html")}
              disabled={busy !== null}
              className="inline-flex h-9 items-center gap-1.5 rounded-lg border border-border bg-card px-3.5 text-sm font-semibold text-foreground transition hover:bg-accent disabled:opacity-60"
            >
              {busy === "html" ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <FileCode2 className="h-3.5 w-3.5" />
              )}
              Download HTML report
            </button>
            <button
              onClick={() => runExport("excel")}
              disabled={busy !== null}
              className="inline-flex h-9 items-center gap-1.5 rounded-lg bg-primary px-3.5 text-sm font-semibold text-primary-foreground transition hover:opacity-90 disabled:opacity-60"
            >
              {busy === "excel" ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <Download className="h-3.5 w-3.5" />
              )}
              Download Excel report
            </button>
          </div>
        ) : undefined
      }
    >
      <div className="p-4 md:p-6">
        {exportError && (
          <div className="mb-4 flex items-center gap-2 rounded-lg border border-destructive/40 bg-destructive/5 px-3 py-2 text-sm text-destructive">
            <AlertTriangle className="h-4 w-4 shrink-0" />
            Couldn't export the report: {exportError}
          </div>
        )}
        <div className="mb-5 flex flex-wrap items-end justify-between gap-3">
          <div>
            <h1 className="font-display text-2xl font-semibold tracking-tight">Test report</h1>
            <p className="mt-1 text-sm text-muted-foreground">
              Share the latest results as HTML or download them as Excel with attempts, failures,
              and artifact links.
            </p>
          </div>
          {rows.length > 0 && (
            <div className="flex items-center gap-2 text-xs">
              <Tally label="Pass" value={counts.Pass} className="bg-success/15 text-success" />
              <Tally
                label="Fail"
                value={counts.Fail}
                className="bg-destructive/15 text-destructive"
              />
              <Tally
                label="Pending"
                value={counts.Pending}
                className="bg-warning/15 text-warning"
              />
            </div>
          )}
        </div>

        {!currentProjectId && (
          <div className="rounded-xl border border-dashed border-border/70 p-10 text-center text-sm text-muted-foreground">
            Select or create a project (top-left) to view its test report.
          </div>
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
            <Loader2 className="h-4 w-4 animate-spin" /> Loading results…
          </div>
        )}

        {!isLoading && !isError && currentProjectId && rows.length === 0 && (
          <div className="rounded-xl border border-dashed border-border/70 p-10 text-center text-sm text-muted-foreground">
            <FileSpreadsheet className="mx-auto mb-2 h-6 w-6 text-muted-foreground/70" />
            No tests yet. Add tests on the board and run them — their results show up here, ready to
            export.
          </div>
        )}

        {rows.length > 0 && (
          <div className="overflow-x-auto rounded-xl border border-border bg-card scrollbar-thin">
            <table className="w-full min-w-[1400px] border-collapse text-sm">
              <thead>
                <tr className="border-b border-border bg-muted/40 text-left text-xs uppercase tracking-wide text-muted-foreground">
                  <Th className="w-12">Sl. No</Th>
                  <Th>Page</Th>
                  <Th>Test Case</Th>
                  <Th>Mode</Th>
                  <Th>Attempts</Th>
                  <Th>Steps</Th>
                  <Th>Expected Result</Th>
                  <Th className="w-20">Status</Th>
                  <Th>Failure Reason</Th>
                  <Th>Steps to Reproduce</Th>
                  <Th>Artifacts</Th>
                </tr>
              </thead>
              <tbody>
                {rows.map((r) => (
                  <tr key={r.slNo} className="border-b border-border/60 align-top last:border-0">
                    <Td className="text-muted-foreground">{r.slNo}</Td>
                    <Td>{r.page}</Td>
                    <Td className="font-medium text-foreground">{r.testCase}</Td>
                    <Td>
                      <span className="rounded bg-muted px-1.5 py-0.5 text-[10px] uppercase tracking-wide text-muted-foreground">
                        {r.mode}
                      </span>
                    </Td>
                    <Td className="font-mono text-xs text-muted-foreground">
                      {r.attempts && !r.attempts.includes("undefined") ? r.attempts : "—"}
                    </Td>
                    <Td className="max-w-[14rem] whitespace-pre-line text-muted-foreground">
                      {r.steps}
                    </Td>
                    <Td className="max-w-[14rem] text-muted-foreground">{r.expected}</Td>
                    <Td>
                      <span
                        className={cn(
                          "inline-flex rounded-full px-2 py-0.5 text-[11px] font-semibold",
                          STATUS_BADGE[r.status],
                        )}
                      >
                        {r.status}
                      </span>
                    </Td>
                    <Td className="max-w-[16rem] whitespace-pre-line text-destructive/90">
                      {r.failureReason || "—"}
                    </Td>

                    {/* Steps to Reproduce — truncated preview, click to expand */}
                    <Td className="max-w-[18rem]">
                      {r.reproduce && r.reproduce !== "—" ? (
                        <button
                          onClick={() =>
                            setReproduceModal({ testCase: r.testCase, reproduce: r.reproduce })
                          }
                          className="group w-full text-left"
                          title="Click to view full steps to reproduce"
                        >
                          <span className="line-clamp-3 text-muted-foreground transition group-hover:text-foreground">
                            {r.reproduce}
                          </span>
                          <span className="mt-1 block text-[11px] text-primary opacity-0 transition group-hover:opacity-100">
                            Click to expand ↗
                          </span>
                        </button>
                      ) : (
                        <span className="text-muted-foreground">—</span>
                      )}
                    </Td>

                    <Td className="max-w-[12rem]">
                      <div className="flex flex-col gap-1">
                        {r.artifacts.length > 0 ? (
                          r.artifacts.map((artifact) => (
                            <a
                              key={artifact.url}
                              href={artifact.url}
                              target="_blank"
                              rel="noreferrer"
                              className="text-xs text-primary hover:underline"
                            >
                              {artifact.label}
                            </a>
                          ))
                        ) : (
                          <span className="text-xs text-muted-foreground">—</span>
                        )}
                      </div>
                    </Td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* Steps to Reproduce modal */}
      {reproduceModal && (
        <ReproduceModal
          testCase={reproduceModal.testCase}
          reproduce={reproduceModal.reproduce}
          onClose={() => setReproduceModal(null)}
        />
      )}
    </AppShell>
  );
}

function ReproduceModal({
  testCase,
  reproduce,
  onClose,
}: {
  testCase: string;
  reproduce: string;
  onClose: () => void;
}) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4 animate-fade-in">
      <div className="absolute inset-0 bg-background/70 backdrop-blur-sm" onClick={onClose} />
      <div
        className="relative w-full max-w-xl rounded-2xl border border-border bg-card shadow-2xl animate-scale-in flex flex-col"
        style={{ maxHeight: "85vh" }}
      >
        {/* Header */}
        <div className="flex items-start justify-between border-b border-border px-5 py-4">
          <div>
            <h2 className="font-display text-base font-semibold">Steps to Reproduce</h2>
            <p className="mt-0.5 line-clamp-1 text-xs text-muted-foreground">{testCase}</p>
          </div>
          <button
            onClick={onClose}
            className="rounded-md p-1 text-muted-foreground hover:bg-accent hover:text-foreground"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Body — scrollable, never truncated */}
        <div className="flex-1 overflow-y-auto px-5 py-4 scrollbar-thin">
          <p className="whitespace-pre-wrap text-sm leading-relaxed text-foreground">{reproduce}</p>
        </div>

        {/* Footer */}
        <div className="flex justify-end border-t border-border px-5 py-3">
          <button
            onClick={onClose}
            className="rounded-lg border border-border bg-card px-4 py-2 text-sm font-medium hover:bg-accent"
          >
            Close
          </button>
        </div>
      </div>
    </div>
  );
}

function Th({ children, className }: { children: React.ReactNode; className?: string }) {
  return <th className={cn("px-3 py-2 font-medium", className)}>{children}</th>;
}

function Td({ children, className }: { children: React.ReactNode; className?: string }) {
  return <td className={cn("px-3 py-2.5", className)}>{children}</td>;
}

function Tally({ label, value, className }: { label: string; value: number; className: string }) {
  return (
    <span
      className={cn(
        "inline-flex items-center gap-1 rounded-full px-2.5 py-1 font-medium",
        className,
      )}
    >
      {value} {label}
    </span>
  );
}
