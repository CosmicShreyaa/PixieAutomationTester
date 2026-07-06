import ExcelJS from "exceljs";
import { summarizeReproduce } from "./ollama.js";

function statusLabel(status) {
  if (status === "passed") return "Pass";
  if (status === "failed") return "Fail";
  return "Pending";
}

function artifactSummary(run) {
  return Array.isArray(run?.artifacts)
    ? run.artifacts.map((artifact) => `${artifact.label}: ${artifact.url}`)
    : [];
}

export async function buildReportRows(tests, runsByTestId = new Map()) {
  return Promise.all(
    tests.map(async (test, i) => {
      const run = runsByTestId.get(String(test.id ?? test._id));
      const steps = Array.isArray(test.steps) ? test.steps.filter(Boolean).join("\n") : "";

      // Only summarise for failed tests that have run steps recorded,
      // and skip agent-internal failures (stuck loop) — those aren't real bugs.
      const isAgentFailure = /agent got stuck repeating/i.test(
        test.failureReason || run?.failureReason || "",
      );
      const reproduce =
        test.status === "failed" && run?.steps?.length && !isAgentFailure
          ? await summarizeReproduce(run.steps, test.title).catch(() => "")
          : "";

      return {
        slNo: i + 1,
        page: test.suite || "General",
        testCase: test.title || "",
        mode: test.mode || "ui",
        steps,
        expected: test.description && test.description !== "No description" ? test.description : "",
        status: statusLabel(test.status),
        attempts: run
          ? (run.attempt != null && run.maxAttempts != null
              ? `${run.attempt}/${run.maxAttempts}`
              : "—")
          : (test.maxRetries != null
              ? `1/${(test.maxRetries ?? 0) + 1}`
              : "—"),
        failureReason: test.failureReason || run?.failureReason || "",
        reproduce,
        artifacts: run?.artifacts || [],
        artifactText: artifactSummary(run).join("\n"),
      };
    }),
  );
}

const COLUMNS = [
  { header: "Sl. No", key: "slNo", width: 7 },
  { header: "Page", key: "page", width: 20 },
  { header: "Test Case", key: "testCase", width: 32 },
  { header: "Mode", key: "mode", width: 10 },
  { header: "Steps", key: "steps", width: 40 },
  { header: "Expected Result", key: "expected", width: 40 },
  { header: "Status", key: "status", width: 11 },
  { header: "Attempts", key: "attempts", width: 12 },
  { header: "Failure Reason", key: "failureReason", width: 44 },
  { header: "Steps to Reproduce", key: "reproduce", width: 50 },
  { header: "Artifacts", key: "artifactText", width: 60 },
];

const STATUS_FILL = {
  Pass: "FFD9EAD3",
  Fail: "FFF4CCCC",
  Pending: "FFFFF2CC",
};

export function buildReportWorkbook(projectName, rows) {
  const wb = new ExcelJS.Workbook();
  wb.creator = "Pixie Agent";
  const ws = wb.addWorksheet("Test Report", {
    views: [{ state: "frozen", ySplit: 1 }],
  });
  ws.columns = COLUMNS;

  const header = ws.getRow(1);
  header.values = COLUMNS.map((c) => c.header);
  header.font = { bold: true };
  header.alignment = { vertical: "middle", horizontal: "center", wrapText: true };
  header.height = 22;
  header.eachCell((cell) => {
    cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FFFFFF00" } };
    cell.border = thin();
  });

  for (const row of rows) {
    const r = ws.addRow(row);
    r.alignment = { vertical: "top", wrapText: true };
    r.eachCell((cell) => (cell.border = thin()));
    const statusCell = r.getCell("status");
    statusCell.alignment = { vertical: "middle", horizontal: "center" };
    const fill = STATUS_FILL[row.status];
    if (fill) {
      statusCell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: fill } };
      statusCell.font = { bold: true };
    }
  }

  return wb;
}

function thin() {
  const side = { style: "thin", color: { argb: "FFD0D0D0" } };
  return { top: side, left: side, bottom: side, right: side };
}

export function reportFileName(projectName, date = new Date()) {
  const slug =
    String(projectName || "project")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 40) || "project";
  const stamp = date.toISOString().slice(0, 10);
  return `pixie-test-report-${slug}-${stamp}.xlsx`;
}

function escapeHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

export function buildReportHtml(projectName, rows) {
  const body = rows
    .map(
      (row) => `
        <tr>
          <td>${row.slNo}</td>
          <td>${escapeHtml(row.page)}</td>
          <td>${escapeHtml(row.testCase)}</td>
          <td>${escapeHtml(row.mode)}</td>
          <td><pre>${escapeHtml(row.steps)}</pre></td>
          <td>${escapeHtml(row.expected)}</td>
          <td>${escapeHtml(row.status)}</td>
          <td>${escapeHtml(row.attempts)}</td>
          <td>${escapeHtml(row.failureReason)}</td>
          <td><pre>${escapeHtml(row.reproduce)}</pre></td>
          <td>
            ${(row.artifacts || [])
              .map(
                (artifact) =>
                  `<div><a href="${escapeHtml(artifact.url)}">${escapeHtml(artifact.label)}</a></div>`,
              )
              .join("")}
          </td>
        </tr>
      `,
    )
    .join("");

  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <title>Pixie test report — ${escapeHtml(projectName)}</title>
    <style>
      body { font-family: Inter, Arial, sans-serif; margin: 24px; color: #111827; }
      table { width: 100%; border-collapse: collapse; font-size: 14px; }
      th, td { border: 1px solid #d1d5db; padding: 10px; vertical-align: top; text-align: left; }
      th { background: #fef08a; }
      pre { margin: 0; white-space: pre-wrap; font-family: ui-monospace, SFMono-Regular, monospace; }
      a { color: #2563eb; text-decoration: none; }
      a:hover { text-decoration: underline; }
    </style>
  </head>
  <body>
    <h1>Pixie test report</h1>
    <p>Project: <strong>${escapeHtml(projectName)}</strong></p>
    <table>
      <thead>
        <tr>
          ${COLUMNS.map((column) => `<th>${escapeHtml(column.header)}</th>`).join("")}
        </tr>
      </thead>
      <tbody>${body}</tbody>
    </table>
  </body>
</html>`;
}
