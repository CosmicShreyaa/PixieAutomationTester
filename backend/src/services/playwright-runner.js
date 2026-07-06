import fs from "node:fs/promises";
import path from "node:path";
import { chromium, devices } from "playwright";
import AxeBuilder from "@axe-core/playwright";
import pixelmatch from "pixelmatch";
import { PNG } from "pngjs";
import { config } from "../config.js";
import {
  baselinePathForTest,
  ensureArtifactDir,
  fileExists,
  writeArtifact,
} from "./artifact-service.js";
import { decideAction } from "./ollama.js";

const MAX_STEPS = 32;

// A stable fingerprint of the page's meaningful state (URL + the interactive
// element list + the visible text). Comparing consecutive fingerprints tells us
// whether an action actually changed anything — the real "stuck" signal, far
// better than only catching literally-identical repeated actions.
function pageFingerprint(obs) {
  const els = (obs.elements || []).map((e) => e.descriptor).join("~");
  return `${obs.url}::${els}::${(obs.text || "").slice(0, 400)}`;
}

// Emulate a device form-factor while staying on Chromium. We borrow Playwright's
// device descriptors (viewport, userAgent, deviceScaleFactor, isMobile, touch) —
// isMobile/touch are Chromium-only, which is exactly the browser we use.
function viewportContextOptions(viewport) {
  if (viewport === "mobile") {
    const d = devices["Pixel 7"] || devices["Pixel 5"];
    return d ? { ...d } : { viewport: { width: 393, height: 851 }, isMobile: true, hasTouch: true };
  }
  if (viewport === "tablet") {
    const d = devices["iPad (gen 7)"] || devices["iPad Mini"];
    return d ? { ...d } : { viewport: { width: 810, height: 1080 }, isMobile: true, hasTouch: true };
  }
  return { viewport: { width: 1280, height: 720 } };
}

// Video size must match the emulated viewport, else Playwright letterboxes it.
function videoSizeFor(opts) {
  return opts.viewport || { width: 1280, height: 720 };
}

// Replace {{KEY}} placeholders with decrypted environment secrets. Unknown keys
// are left as-is.
function substituteSecrets(text, secrets) {
  if (!text || !secrets) return text;
  return text.replace(/\{\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*\}\}/g, (match, key) =>
    Object.prototype.hasOwnProperty.call(secrets, key) ? secrets[key] : match,
  );
}

const truncate = (s, n = 120) => {
  const t = String(s ?? "")
    .replace(/\s+/g, " ")
    .trim();
  return t.length > n ? t.slice(0, n) + "…" : t;
};

// A bare domain ("example.com") gets an https:// scheme so it isn't treated as a path.
function normalizeUrl(raw) {
  const url = String(raw ?? "").trim();
  if (url && !/^https?:\/\//i.test(url) && /\.[a-z]/i.test(url)) {
    return "https://" + url.replace(/^\/+/, "");
  }
  return url;
}

// Resolve the model's navigate target into an absolute URL:
// - empty            -> the URL stated in the task
// - absolute http(s) -> as-is
// - bare domain      -> add https://
// - relative path    -> resolve against the CURRENT page (or task URL)
function resolveNav(raw, current, taskUrl) {
  const r = String(raw ?? "").trim();
  if (!r) return taskUrl || "";
  if (/^https?:\/\//i.test(r)) return r;
  if (/^[^/\s]+\.[a-z]{2,}/i.test(r)) return "https://" + r.replace(/^\/+/, "");
  const base = current && current !== "about:blank" ? current : taskUrl;
  try {
    return new URL(r, base).href;
  } catch {
    return taskUrl || r;
  }
}

// IANA reserved placeholder domains never host a real app — if the model
// hallucinates one (a common failure, e.g. "glide.example.com"), rewrite it to
// the real base origin, keeping the path/query so the intent is preserved.
const PLACEHOLDER_HOST = /(^|\.)example\.(com|org|net)$/i;
function redirectPlaceholder(url, base) {
  if (!base) return url;
  try {
    const u = new URL(url);
    if (!PLACEHOLDER_HOST.test(u.hostname)) return url;
    const b = new URL(normalizeUrl(base));
    return new URL(u.pathname + u.search + u.hash, b.origin).href;
  } catch {
    return url;
  }
}

// Observe the live page. Tags visible, *innermost* interactive elements — including
// SPA-clickable divs/spans (cursor:pointer, click handlers, role, tabindex), not just
// real <a>/<button> — then grabs Playwright ElementHandles for them. We act on the
// handles directly so React re-renders can't break our refs.
const MAX_ELEMENTS = 60;

// Tag visible, innermost interactive elements in one frame's document with
// data-pixie-ref numbers starting at `startRef`, and return their descriptors.
// Runs inside the browser (via frame.evaluate). Cross-origin frames throw and
// are skipped by the caller.
function tagFrameElements({ startRef, max }) {
  document.querySelectorAll("[data-pixie-ref]").forEach((e) => e.removeAttribute("data-pixie-ref"));

  const visible = (el) => {
    if (!el.getClientRects().length) return false;
    const s = getComputedStyle(el);
    if (s.visibility === "hidden" || s.display === "none" || Number(s.opacity) === 0) return false;
    const r = el.getBoundingClientRect();
    return r.width > 2 && r.height > 2;
  };
  const ROLE = /^(button|link|tab|menuitem|option|checkbox|radio|switch)$/i;
  const FORM = new Set(["a", "button", "input", "textarea", "select"]);
  const interactive = (el) => {
    const tag = el.tagName.toLowerCase();
    if (FORM.has(tag)) return true;
    const role = el.getAttribute("role");
    if (role && ROLE.test(role)) return true;
    if (el.hasAttribute("onclick")) return true;
    if (el.getAttribute("tabindex") !== null) return true;
    if (el.isContentEditable) return true;
    if (getComputedStyle(el).cursor === "pointer") return true;
    return false;
  };

  const cand = Array.from(document.querySelectorAll("body *")).filter(
    (el) => visible(el) && interactive(el),
  );
  const pick = cand.filter((el) => !cand.some((o) => o !== el && el.contains(o)));

  const CONTROL = new Set(["input", "textarea", "select"]);
  const out = [];
  let ref = startRef;
  for (const el of pick) {
    if (out.length >= max) break;
    const tag = el.tagName.toLowerCase();
    const type = el.getAttribute("type") || "";
    let label =
      el.getAttribute("aria-label") ||
      el.getAttribute("placeholder") ||
      el.getAttribute("title") ||
      "";
    if (!label && el.id) {
      const lbl = document.querySelector(`label[for="${CSS.escape(el.id)}"]`);
      if (lbl) label = lbl.innerText;
    }
    const text = (el.innerText || el.value || el.getAttribute("value") || "")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 60);
    const shown = (label || text).slice(0, 80);
    if (!shown && !CONTROL.has(tag)) continue;

    ref += 1;
    el.setAttribute("data-pixie-ref", String(ref));
    let d = tag;
    if (type) d += ` type=${type}`;
    if (shown) d += ` "${shown}"`;
    out.push({ ref, descriptor: d });
  }
  return out;
}

// Observe the live page across the main document AND same-origin iframes, so
// embedded forms/widgets are reachable. Element refs are numbered globally and
// their handles come from whichever frame they live in.
async function observe(page) {
  const elements = [];
  const byRef = {};
  let refCount = 0;

  for (const frame of page.frames()) {
    if (refCount >= MAX_ELEMENTS) break;
    const frameEls = await frame
      .evaluate(tagFrameElements, { startRef: refCount, max: MAX_ELEMENTS - refCount })
      .catch(() => []); // cross-origin frame → not accessible, skip
    if (!frameEls.length) continue;

    const tagged = await frame.$$("[data-pixie-ref]").catch(() => []);
    for (const h of tagged) {
      const r = await h.getAttribute("data-pixie-ref").catch(() => null);
      const n = r ? Number(r) : null;
      if (n && !byRef[n]) byRef[n] = h;
      else await h.dispose().catch(() => {});
    }
    elements.push(...frameEls);
    refCount += frameEls.length;
  }

  const text = await page
    .evaluate(() =>
      (document.body?.innerText || "")
        .replace(/[ \t]+\n/g, "\n")
        .replace(/\n{3,}/g, "\n\n")
        .trim()
        .slice(0, 3000),
    )
    .catch(() => "");
  const title = await page.title().catch(() => "");

  const hasLoginSection = await detectAuthForm(page);

  return { url: page.url(), title, elements, text, byRef, hasLoginSection };
}

// Detect that the page is actually presenting a login/account-creation FORM the
// agent would have to fill — not merely that the word "login" appears somewhere
// (a header "Log in" link matches on almost every site). We require a real,
// visible credential control:
//   - a visible password field (covers login + most signup), OR
//   - a visible email/username field next to a submit whose label reads like
//     sign-up/register/sign-in (covers passwordless / multi-step auth).
async function detectAuthForm(page) {
  return page
    .evaluate(() => {
      const visible = (el) => {
        if (!el || !el.getClientRects().length) return false;
        const s = getComputedStyle(el);
        if (s.visibility === "hidden" || s.display === "none" || Number(s.opacity) === 0)
          return false;
        const r = el.getBoundingClientRect();
        return r.width > 2 && r.height > 2;
      };

      // Strongest, lowest-false-positive signal: a visible password input.
      const passwords = Array.from(document.querySelectorAll('input[type="password"]'));
      if (passwords.some(visible)) return true;

      // Passwordless / first-step auth: a visible email or username field paired
      // with a clearly auth-labelled submit control.
      const AUTH_LABEL = /\b(sign\s*in|log\s*in|sign\s*up|register|create\s+(an\s+)?account)\b/i;
      const idField = Array.from(
        document.querySelectorAll(
          'input[type="email"], input[name*="email" i], input[name*="user" i], input[autocomplete="username"]',
        ),
      ).find(visible);
      if (!idField) return false;

      const submits = Array.from(
        document.querySelectorAll('button, input[type="submit"], [role="button"]'),
      );
      return submits.some(
        (el) =>
          visible(el) &&
          AUTH_LABEL.test((el.innerText || el.value || el.getAttribute("aria-label") || "").trim()),
      );
    })
    .catch(() => false);
}

function throwIfAborted(signal) {
  if (signal?.aborted) throw new Error("Stopped by user.");
}

async function screenshotDataUrl(page, quality = 50) {
  try {
    const buf = await page.screenshot({ type: "jpeg", quality });
    return `data:image/jpeg;base64,${buf.toString("base64")}`;
  } catch {
    return undefined;
  }
}

async function captureOutput(page, artifactScope) {
  const [url, title, text] = await Promise.all([
    Promise.resolve(page.url()),
    page.title().catch(() => ""),
    page
      .locator("body")
      .innerText({ timeout: 2000 })
      .catch(() => ""),
  ]);

  let screenshot;
  if (artifactScope) {
    try {
      await page.screenshot({
        path: path.join(artifactScope.dir, "final-screenshot.png"),
        fullPage: true,
      });
      screenshot = `${artifactScope.publicUrlBase}/final-screenshot.png`;
    } catch {
      screenshot = undefined;
    }
  } else {
    screenshot = await screenshotDataUrl(page, 55);
  }

  return {
    url,
    title,
    text: String(text)
      .replace(/\n{3,}/g, "\n\n")
      .slice(0, 4000),
    screenshot,
  };
}

async function runPostAssertions({ page, test, artifactScope, steps, onEvent, startIndex }) {
  const artifacts = [];
  let failureReason;
  let index = startIndex;

  const finish = (label, status, detail) => {
    const step = { index, label, status, detail };
    steps.push(step);
    onEvent({ type: "step", ...step });
    index += 1;
  };

  if (test.mode !== "ui") {
    return { artifacts, failureReason, nextIndex: index };
  }

  if (test.assertionTypes?.includes("visual")) {
    const baseline = baselinePathForTest(test.id);
    const actualPath = path.join(artifactScope.dir, "visual-actual.png");
    const diffPath = path.join(artifactScope.dir, "visual-diff.png");
    try {
      const actualBuffer = await page.screenshot({ path: actualPath, fullPage: true });
      artifacts.push({
        kind: "image",
        label: "Visual actual",
        url: `${artifactScope.publicUrlBase}/visual-actual.png`,
      });
      if (!(await fileExists(baseline.absolutePath))) {
        await fs.mkdir(path.dirname(baseline.absolutePath), { recursive: true });
        await fs.writeFile(baseline.absolutePath, actualBuffer);
        artifacts.push({ kind: "image", label: "Visual baseline", url: baseline.publicUrl });
        finish("Visual diff", "pass", "Created baseline screenshot.");
      } else {
        const [baselineBuffer, actual] = await Promise.all([
          fs.readFile(baseline.absolutePath),
          fs.readFile(actualPath),
        ]);
        const baselinePng = PNG.sync.read(baselineBuffer);
        const actualPng = PNG.sync.read(actual);
        if (baselinePng.width !== actualPng.width || baselinePng.height !== actualPng.height) {
          finish(
            "Visual diff",
            "fail",
            `Screenshot size changed from ${baselinePng.width}x${baselinePng.height} to ${actualPng.width}x${actualPng.height}.`,
          );
          failureReason ||= "Visual baseline dimensions changed.";
        } else {
          const diff = new PNG({ width: baselinePng.width, height: baselinePng.height });
          const mismatchedPixels = pixelmatch(
            baselinePng.data,
            actualPng.data,
            diff.data,
            baselinePng.width,
            baselinePng.height,
            { threshold: 0.1 },
          );
          await fs.writeFile(diffPath, PNG.sync.write(diff));
          artifacts.push({ kind: "image", label: "Visual baseline", url: baseline.publicUrl });
          artifacts.push({
            kind: "image",
            label: "Visual diff",
            url: `${artifactScope.publicUrlBase}/visual-diff.png`,
          });
          const ok = mismatchedPixels <= config.visualDiffThreshold;
          finish(
            "Visual diff",
            ok ? "pass" : "fail",
            ok
              ? `Matched baseline (${mismatchedPixels} differing pixels).`
              : `${mismatchedPixels} pixels differed from baseline.`,
          );
          if (!ok) failureReason ||= `Visual diff failed (${mismatchedPixels} differing pixels).`;
        }
      }
    } catch (err) {
      finish("Visual diff", "fail", err.message);
      failureReason ||= `Visual diff failed: ${err.message}`;
    }
  }

  if (test.assertionTypes?.includes("a11y")) {
    try {
      const results = await new AxeBuilder({ page }).analyze();
      const artifact = await writeArtifact(
        artifactScope.relativePath,
        "axe-results.json",
        JSON.stringify(results, null, 2),
      );
      artifacts.push({ kind: "json", label: "axe results", url: artifact.url });
      const violationCount = results.violations.length;
      const ok = violationCount === 0;
      finish(
        "Accessibility audit",
        ok ? "pass" : "fail",
        ok
          ? "No accessibility violations found."
          : `${violationCount} accessibility violation(s) found.`,
      );
      if (!ok) failureReason ||= `${violationCount} accessibility violation(s) found.`;
    } catch (err) {
      finish("Accessibility audit", "fail", err.message);
      failureReason ||= `Accessibility audit failed: ${err.message}`;
    }
  }

  return { artifacts, failureReason, nextIndex: index };
}

// Let a SPA settle after a navigation/click that changes the view: wait for the
// network to go idle, then for common loading indicators (spinners/skeletons/
// aria-busy) to disappear, so the agent observes a stable page — not a
// half-rendered one it would misread and act on.
async function settle(page) {
  await page.waitForLoadState("domcontentloaded", { timeout: 4000 }).catch(() => {});
  await page.waitForLoadState("networkidle", { timeout: 5000 }).catch(() => {});
  await page
    .waitForFunction(
      () => {
        const loaders = document.querySelectorAll(
          '[aria-busy="true"], [role="progressbar"], .spinner, .loading, .loader, [class*="skeleton"], [class*="Skeleton"]',
        );
        return Array.from(loaders).every((el) => !el.getClientRects().length);
      },
      { timeout: 2500 },
    )
    .catch(() => {});
  await page.waitForTimeout(300);
}

// Click the first visible element matching a piece of text/label — a robust
// fallback for when the numbered [ref] list is stale or the target isn't listed.
async function clickByText(page, text) {
  const name = String(text ?? "").trim();
  if (!name) throw new Error("clickText needs a non-empty text");
  const candidates = [
    page.getByRole("button", { name, exact: false }),
    page.getByRole("link", { name, exact: false }),
    page.getByRole("tab", { name, exact: false }),
    page.getByRole("menuitem", { name, exact: false }),
    page.getByText(name, { exact: false }),
  ];
  for (const loc of candidates) {
    const el = loc.first();
    if (
      (await el.count().catch(() => 0)) > 0 &&
      (await el.isVisible().catch(() => false))
    ) {
      await el.scrollIntoViewIfNeeded({ timeout: 4000 }).catch(() => {});
      try {
        await el.click({ timeout: 8000 });
      } catch {
        await el.click({ force: true, timeout: 5000 });
      }
      return true;
    }
  }
  return false;
}

// Perform one (non-terminal) action. `handle` is the ElementHandle for d.ref (if any).
// Returns a human "what happened".
async function applyAction(page, d, handle) {
  switch (d.action) {
    case "navigate": {
      await page.goto(normalizeUrl(d.url), {
        waitUntil: "domcontentloaded",
        timeout: config.playwrightNavTimeoutMs,
      });
      await settle(page);
      return `Loaded ${page.url()}`;
    }
    case "type": {
      if (!handle) throw new Error(`No element [${d.ref}] in the current page`);
      const text = String(d.text ?? "");
      await handle.scrollIntoViewIfNeeded({ timeout: 4000 }).catch(() => {});
      try {
        await handle.fill(text, { timeout: 8000 });
      } catch {
        try {
          await handle.focus({ timeout: 4000 });
          await page.keyboard.type(text, { delay: 15 });
        } catch {
          await handle.click({ force: true, timeout: 4000 });
          await page.keyboard.type(text, { delay: 15 });
        }
      }
      return `Typed "${truncate(text, 60)}"`;
    }
    case "click": {
      if (!handle) throw new Error(`No element [${d.ref}] in the current page`);
      await handle.scrollIntoViewIfNeeded({ timeout: 4000 }).catch(() => {});
      try {
        await handle.click({ timeout: 10000 });
      } catch {
        await handle.click({ force: true, timeout: 5000 });
      }
      await settle(page);
      return "Clicked";
    }
    case "clickText": {
      const found = await clickByText(page, d.text);
      if (!found) throw new Error(`No visible element found with text "${truncate(d.text, 40)}"`);
      await settle(page);
      return `Clicked "${truncate(d.text, 40)}" (by text)`;
    }
    case "press": {
      if (handle) await handle.press(d.key || "Enter", { timeout: 8000 });
      else await page.keyboard.press(d.key || "Enter");
      await settle(page);
      return `Pressed ${d.key || "Enter"}`;
    }
    case "select": {
      if (!handle) throw new Error(`No element [${d.ref}] in the current page`);
      await handle.selectOption(String(d.value ?? ""), { timeout: 8000 });
      return `Selected "${truncate(d.value, 40)}"`;
    }
    case "hover": {
      if (!handle) throw new Error(`No element [${d.ref}] in the current page`);
      await handle.scrollIntoViewIfNeeded({ timeout: 4000 }).catch(() => {});
      await handle.hover({ timeout: 8000 });
      await page.waitForTimeout(500);
      return "Hovered (revealing any fly-out menu)";
    }
    case "scroll": {
      await page.evaluate((dir) => window.scrollBy(0, dir === "up" ? -700 : 700), d.direction);
      await page.waitForTimeout(400);
      return `Scrolled ${d.direction || "down"}`;
    }
    default:
      throw new Error(`Unknown action "${d.action}"`);
  }
}

// Recover a ref the model mentioned in prose ("input #4", "element 7", "field 3")
// but forgot to put in the structured `ref` field.
function extractRef(textParts) {
  const m = String(textParts).match(
    /(?:\bref\b|\belement\b|\bfield\b|\binput\b|\bbutton\b|#)\s*#?\s*(\d{1,3})/i,
  );
  return m ? Number(m[1]) : null;
}

function actionLabel(d) {
  switch (d.action) {
    case "navigate":
      return `Go to ${d.url}`;
    case "type":
      return `Type "${truncate(d.text, 40)}"`;
    case "click":
      return `Click element [${d.ref}]`;
    case "clickText":
      return `Click "${truncate(d.text, 40)}"`;
    case "press":
      return `Press ${d.key || "Enter"}`;
    case "select":
      return `Select "${truncate(d.value, 40)}"`;
    case "hover":
      return `Hover element [${d.ref}]`;
    case "wait":
      return `Wait ${d.ms || 1000}ms`;
    case "scroll":
      return `Scroll ${d.direction || "down"}`;
    case "ask":
      return `Ask: ${truncate(d.question, 60)}`;
    case "finish":
      return "Finish";
    default:
      return d.action || "Step";
  }
}

// A step is a verifiable assertion if it reads like one ("assert/expect/verify…"
// or "…is visible/displayed/shown"). Action steps (type/click/open) are ignored.
export function isAssertionStep(step) {
  return /\b(assert|expect|verif(?:y|ies)|ensure|confirm|should\s+(?:see|show|display|contain|be|have|redirect|land)|is\s+(?:visible|displayed|shown|present)|are\s+(?:visible|displayed|shown))\b/i.test(
    step,
  );
}

// Pull quoted substrings out of a step, e.g. Assert toast 'Saved' -> ["Saved"].
function extractQuoted(step) {
  const out = [];
  const re = /['"“”]([^'"“”]{2,})['"“”]/g;
  let m;
  while ((m = re.exec(step))) out.push(m[1].trim());
  return out;
}

/**
 * Concretely verify a test's stated assertion steps against EVERYTHING observed
 * during the run (transient toasts included, via the accumulated text) plus the
 * URLs visited. Returns pass/fail results; steps with no concretely-checkable
 * target are skipped so we never falsely fail. This turns the agent's
 * self-judged "success" into an evidence-backed pass.
 */
export function verifyAssertions({ steps, seenText, seenUrls, finalUrl }) {
  const results = [];
  const hay = (seenText || "").toLowerCase();
  const urls = [...(seenUrls || []), finalUrl || ""].map((u) => String(u || "").toLowerCase());

  for (const raw of steps || []) {
    const step = String(raw || "").trim();
    if (!step || !isAssertionStep(step)) continue;

    // URL / redirect assertions: "…url contains /dashboard", "redirects to /home".
    const urlMatch = step.match(
      /\b(?:url|redirect(?:ed|s)?(?:\s+to)?|navigates?\s+to|lands?\s+on)\b[^\n]*?(https?:\/\/[^\s'"]+|\/[\w\-./?=&%#]+)/i,
    );
    if (urlMatch) {
      const target = urlMatch[1].toLowerCase();
      const ok = urls.some((u) => u.includes(target));
      results.push({
        ok,
        label: truncate(step, 80),
        detail: ok
          ? `URL matched "${target}"`
          : `Expected the URL to contain "${target}", but it never did`,
      });
      continue;
    }

    // Quoted-text assertions: check the text was seen at any point in the run.
    for (const q of extractQuoted(step)) {
      const ok = hay.includes(q.toLowerCase());
      results.push({
        ok,
        label: truncate(step, 80),
        detail: ok ? `Found "${q}" on the page` : `Expected to see "${q}", but it never appeared`,
      });
    }
  }
  return results;
}

// Check if test has any login/authentication instructions
function hasLoginInstructions(test) {
  const allText = [test.title, test.description, ...(test.steps || [])].join(" ").toLowerCase();

  return /login|sign\s*in|authenticate|password|username|email/i.test(allText);
}

/**
 * Run a test as a DOM-aware agent: observe the page, decide one action, execute,
 * re-observe — until the model finishes (or the step budget is exhausted).
 * @returns { status, durationMs, failureReason?, actions, steps, output, artifacts }
 */
export async function runTest({
  test,
  environment,
  onEvent = () => {},
  ask = async () => null,
  savedLogin = "",
  onLearnLogin = async () => {},
  onUsage = () => {},
  secrets = {},
  storageStateLoad = undefined,
  storageStatePath = undefined,
  onSaveStorageState = async () => {},
  signal,
  runId = "run",
  attempt = 1,
  model,
}) {
  const startedAt = Date.now();
  const steps = [];
  const history = [];
  const artifacts = [];
  const artifactScope = await ensureArtifactDir("runs", runId, `attempt-${attempt}`);

  let task = [
    `${test.code} — ${test.title}`,
    test.description && test.description !== "No description provided." ? test.description : "",
    test.steps && test.steps.length ? `Stated steps: ${test.steps.join("; ")}` : "",
    environment?.url ? `Base URL for relative paths: ${environment.url}` : "",
    savedLogin ? `Login instructions (saved for this environment): ${savedLogin}` : "",
    test.attachments && test.attachments.length
      ? `Reference screenshots attached: ${test.attachments.length} image(s) provided for visual context.`
      : "",
  ]
    .filter(Boolean)
    .join("\n");

  // Inject environment secrets: any {{KEY}} in the task is replaced with the
  // decrypted value before it reaches the model.
  task = substituteSecrets(task, secrets);

  const taskUrl = (task.match(/https?:\/\/[^\s"'<>]+/) || [])[0];

  const finish = (i, label, status, detail) => {
    steps.push({ index: i, label, status, detail });
    onEvent({ type: "step", index: i, label, status, detail });
  };

  let browser;
  let context;
  let page;
  let video;

  // Failure forensics, collected live via page event listeners (see below).
  const consoleErrors = [];
  const networkFailures = [];
  const CAP = 50;

  // Everything observed during the run — used to verify assertions at the end
  // (so a transient toast that appeared mid-run still counts).
  const seenTextParts = [];
  const seenUrls = new Set();

  // Attach forensics + safety listeners to a page. Called for the main page and
  // any popup/new tab we switch into, so nothing is missed.
  function attachPageHandlers(p) {
    p.on("console", (msg) => {
      const type = msg.type();
      if ((type === "error" || type === "warning") && consoleErrors.length < CAP) {
        consoleErrors.push({ type, text: truncate(msg.text(), 300) });
      }
    });
    p.on("pageerror", (err) => {
      if (consoleErrors.length < CAP) {
        consoleErrors.push({ type: "pageerror", text: truncate(err?.message || String(err), 300) });
      }
    });
    p.on("requestfailed", (req) => {
      if (networkFailures.length < CAP) {
        networkFailures.push({
          url: truncate(req.url(), 200),
          method: req.method(),
          failure: req.failure()?.errorText || "request failed",
        });
      }
    });
    p.on("response", (resp) => {
      const status = resp.status();
      if (status >= 400 && networkFailures.length < CAP) {
        networkFailures.push({ url: truncate(resp.url(), 200), method: resp.request().method(), status });
      }
    });
    // Auto-handle JS dialogs (alert/confirm/prompt/beforeunload). Left unhandled,
    // these BLOCK the page until timeout and freeze the whole run. Accept by
    // default so flows that pop a "are you sure?" confirm proceed.
    p.on("dialog", async (dialog) => {
      history.push(`Auto-accepted a ${dialog.type()} dialog: "${truncate(dialog.message(), 80)}"`);
      try {
        await dialog.accept();
      } catch {
        await dialog.dismiss().catch(() => {});
      }
    });
  }

  async function finalize(status, failureReason, explicitOutput) {
    let output = explicitOutput;
    if (!output && page) output = await captureOutput(page, artifactScope).catch(() => undefined);

    // Save a DOM-at-end snapshot for inline triage (before we close the page).
    let domSnapshotUrl;
    if (page) {
      try {
        const html = await page.content();
        await fs.writeFile(path.join(artifactScope.dir, "dom-snapshot.html"), html);
        domSnapshotUrl = `${artifactScope.publicUrlBase}/dom-snapshot.html`;
        artifacts.push({ kind: "html", label: "DOM snapshot", url: domSnapshotUrl });
      } catch {
        /* best-effort */
      }
    }

    // Evidence-backed assertion check: verify the test's stated "assert/expect"
    // steps actually happened (against everything seen during the run), so the
    // agent can't declare a false pass.
    if (status === "passed" && page) {
      if (output?.text) seenTextParts.push(output.text);
      const seenText = seenTextParts.join("\n").slice(-40000);
      const results = verifyAssertions({
        steps: test.steps,
        seenText,
        seenUrls: [...seenUrls],
        finalUrl: page.url(),
      });
      for (const r of results) {
        const step = {
          index: steps.length,
          label: `Verify: ${r.label}`,
          status: r.ok ? "pass" : "fail",
          detail: r.detail,
        };
        steps.push(step);
        onEvent({ type: "step", ...step });
      }
      const failedCheck = results.find((r) => !r.ok);
      if (failedCheck) {
        status = "failed";
        failureReason = `Assertion not met — ${failedCheck.detail}`;
      }
    }

    if (status === "passed" && page) {
      const assertionResult = await runPostAssertions({
        page,
        test,
        artifactScope,
        steps,
        onEvent,
        startIndex: steps.length,
      });
      artifacts.push(...assertionResult.artifacts);
      if (assertionResult.failureReason) {
        status = "failed";
        failureReason = assertionResult.failureReason;
      }
    }

    if (page && output?.screenshot) {
      artifacts.push({ kind: "image", label: "Final screenshot", url: output.screenshot });
    }

    // Persist the logged-in session for reuse on the next run (only on success,
    // so we never cache a broken/half-authenticated state).
    if (status === "passed" && context && storageStatePath) {
      try {
        await context.storageState({ path: storageStatePath });
        await onSaveStorageState();
      } catch {
        /* non-fatal: session reuse is best-effort */
      }
    }

    if (context) {
      const tracePath = path.join(artifactScope.dir, "trace.zip");
      await context.tracing.stop({ path: tracePath }).catch(() => {});
      if (await fileExists(tracePath)) {
        artifacts.push({
          kind: "trace",
          label: "Playwright trace",
          url: `${artifactScope.publicUrlBase}/trace.zip`,
        });
      }
    }

    await page?.close().catch(() => {});
    await context?.close().catch(() => {});

    // The HAR is flushed on context.close(); attach it if present.
    const harPath = path.join(artifactScope.dir, "network.har");
    if (await fileExists(harPath)) {
      artifacts.push({
        kind: "har",
        label: "Network (HAR)",
        url: `${artifactScope.publicUrlBase}/network.har`,
      });
    }

    if (video) {
      const videoPath = await video.path().catch(() => null);
      if (videoPath) {
        artifacts.push({
          kind: "video",
          label: "Playwright video",
          url: `${artifactScope.publicUrlBase}/${path.basename(videoPath)}`,
        });
      }
    }

    await browser?.close().catch(() => {});

    return {
      status,
      durationMs: Date.now() - startedAt,
      failureReason,
      actions: [],
      steps,
      output,
      artifacts: artifacts.filter(
        (artifact, index, list) =>
          artifact?.url && list.findIndex((item) => item.url === artifact.url) === index,
      ),
      forensics: {
        console: consoleErrors.slice(-CAP),
        network: networkFailures.slice(-CAP),
        domSnapshotUrl,
      },
    };
  }

  try {
    throwIfAborted(signal);
    browser = await chromium.launch({ headless: config.playwrightHeadless });
    const deviceOpts = viewportContextOptions(test.viewport);
    context = await browser.newContext({
      ...deviceOpts,
      recordVideo: { dir: artifactScope.dir, size: videoSizeFor(deviceOpts) },
      // Capture all network traffic to a HAR file (written on context close).
      recordHar: { path: path.join(artifactScope.dir, "network.har") },
      // Reuse a previously saved logged-in session for this environment, if any.
      ...(storageStateLoad ? { storageState: storageStateLoad } : {}),
    });
    if (storageStateLoad) {
      history.push("Reusing a saved login session for this environment.");
    }
    if (test.viewport && test.viewport !== "desktop") {
      history.push(`Emulating a ${test.viewport} viewport.`);
    }
    await context.tracing.start({ screenshots: true, snapshots: true });
    page = await context.newPage();
    video = page.video();
    attachPageHandlers(page);

    // Follow popups / new tabs: a click that opens a new tab would otherwise
    // leave the agent driving the old, stale page. Switch to the newest tab.
    context.on("page", async (p) => {
      if (p === page) return;
      await p.waitForLoadState("domcontentloaded", { timeout: 5000 }).catch(() => {});
      attachPageHandlers(p);
      page = p;
      history.push(`A new tab opened (${truncate(p.url(), 80)}) — switched the agent to it.`);
    });

    let lastSig = "";
    let repeat = 0;
    let decisionFails = 0;
    let askedAboutLogin = hasLoginInstructions(test) || !!savedLogin;
    let asksUsed = 0;
    const MAX_ASKS = 5;
    // Stuck detection + recovery: a fingerprint of the last page state, how many
    // consecutive actions produced no visible change, and how many recovery
    // attempts we've spent before giving up.
    let lastFp = "";
    let noProgress = 0;
    let nudges = 0;
    const MAX_NUDGES = 3;

    // Seed the browser at the environment's base URL up front, so the agent
    // starts on the real app instead of guessing a URL for its first move
    // (which frequently hallucinates a placeholder like example.com). Skipped
    // when reusing a saved session (that already navigates) or with no URL.
    let preNavCount = 0;
    const startUrl = normalizeUrl(environment?.url || taskUrl || "");
    if (startUrl && !storageStateLoad) {
      onEvent({ type: "step", index: 0, label: `Open ${startUrl}`, status: "running" });
      try {
        await page.goto(startUrl, {
          waitUntil: "domcontentloaded",
          timeout: config.playwrightNavTimeoutMs,
        });
        await settle(page);
        finish(0, `Open ${startUrl}`, "pass", `Loaded ${page.url()}`);
        history.push(`#0 navigate -> Loaded ${page.url()} (starting page — already here)`);
      } catch (err) {
        const detail = (err.message || String(err)).split("\n")[0];
        finish(0, `Open ${startUrl}`, "fail", detail);
        history.push(`#0 navigate to ${startUrl} FAILED: ${truncate(detail, 80)}`);
      }
      preNavCount = 1;
    }

    for (let step = 1; step <= MAX_STEPS; step++) {
      throwIfAborted(signal);
      const i = step - 1 + preNavCount;
      const obs = await observe(page).catch(() => ({
        url: page.url(),
        title: "",
        elements: [],
        text: "",
        byRef: {},
        hasLoginSection: false,
      }));

      // Record what we saw for end-of-run assertion verification.
      if (obs.text) seenTextParts.push(obs.text);
      if (obs.url) seenUrls.add(obs.url);

      // Did the previous action actually change the page? Track consecutive
      // no-change steps and tell the model, so it stops retrying dead actions.
      const fp = pageFingerprint(obs);
      if (lastFp && fp === lastFp) {
        noProgress += 1;
        history.push(
          `#${step} NOTE: the previous action produced NO visible change — try a DIFFERENT approach.`,
        );
      } else {
        noProgress = 0;
      }
      lastFp = fp;

      if (obs.hasLoginSection && !askedAboutLogin) {
        askedAboutLogin = true;
        let host = "the page";
        try {
          host = new URL(page.url()).hostname || host;
        } catch {
          /* keep fallback */
        }
        const answer = await ask({
          question:
            `I found a login / account-creation form on ${host}, but this test has no login instructions. ` +
            `Reply with the credentials or steps to use (e.g. "log in with admin@example.com / hunter2") and I'll continue, ` +
            `or reply "skip" to test the public areas without signing in.`,
          testCode: test.code,
        });

        const reply = (answer ?? "").trim();
        if (reply && !/^(skip|no|ignore)\b/i.test(reply)) {
          task += `\nLogin instructions (provided by the user): ${reply}`;
          history.push(`User provided login instructions: ${truncate(reply, 100)}`);
          await onLearnLogin(reply).catch(() => {});
        } else {
          history.push(
            reply
              ? "User chose to skip login — testing public areas only."
              : "No login instructions provided (timed out) — testing public areas only.",
          );
        }
      }

      try {
        const shot = await screenshotDataUrl(page, 45);
        if (shot) onEvent({ type: "screenshot", index: i, dataUrl: shot });

        let d;
        try {
          d = await decideAction({
            task,
            url: obs.url,
            elements: obs.elements,
            text: obs.text,
            history,
            stepNo: step,
            maxSteps: MAX_STEPS,
            imageBase64: config.ollamaVision && shot ? shot.split(",")[1] : undefined,
            contextImages:
              config.ollamaVision && step === 1 && test.attachments?.length
                ? test.attachments.map((data) => data.split(",")[1]).filter(Boolean)
                : undefined,
            onUsage,
            model,
            signal, // lets Stop cancel the in-flight model call immediately
          });
          decisionFails = 0;
        } catch (err) {
          // A Stop aborts the model fetch — end the run promptly, don't retry.
          if (signal?.aborted || err.message === "Stopped by user.") {
            return finalize("failed", "Stopped by user.");
          }
          decisionFails += 1;
          finish(i, "Decide next action", "fail", `Model response error: ${err.message}`);
          history.push(`#${step} decide FAILED: ${truncate(err.message, 80)}`);
          if (decisionFails >= 4) {
            return finalize(
              "failed",
              `Agent could not get a valid decision after ${decisionFails} tries: ${err.message}`,
            );
          }
          continue;
        }

        // Stop may have been requested while the model was thinking.
        throwIfAborted(signal);

        const label = d.thought?.trim() ? truncate(d.thought, 90) : actionLabel(d);
        const sig = `${d.action}|${d.ref ?? ""}|${d.url ?? ""}|${d.text ?? ""}|${d.question ?? ""}`;
        repeat = sig === lastSig ? repeat + 1 : 0;
        lastSig = sig;

        // Stuck = the exact same action 3× in a row, OR 3 consecutive actions
        // with no visible page change. Rather than fail instantly, escalate:
        // nudge the model AND auto-recover (scroll to reveal hidden content, wait
        // for late loads) for a few rounds. Only give up if recovery keeps
        // failing — but never on a benign wait, which is a valid stall tactic.
        const stuck = (repeat >= 2 || noProgress >= 3) && d.action !== "wait" && d.action !== "ask";
        if (stuck) {
          if (nudges >= MAX_NUDGES) {
            finish(i, label, "fail", "Agent is stuck — the page isn't changing after repeated attempts.");
            return finalize(
              "failed",
              "Agent got stuck: repeated actions with no progress after several recovery attempts.",
            );
          }
          nudges += 1;
          history.push(
            `⚠ STUCK: your recent actions aren't changing the page` +
              (repeat >= 2 ? ` and you repeated "${d.action}"` : "") +
              `. STOP repeating it. Try something DIFFERENT: pick another element by [ref], ` +
              `SCROLL to reveal more, WAIT for content to load, dismiss any overlay/modal, navigate ` +
              `to a likely path, or if truly blocked use "ask", or "finish" with success:false.`,
          );
          // Auto-recovery: alternate scrolling down/up to surface off-screen
          // controls, then wait — a common cause is a target that's not in view.
          const dy = nudges % 2 === 1 ? 700 : -700;
          await page.evaluate((y) => window.scrollBy(0, y), dy).catch(() => {});
          await page.waitForTimeout(600);
          history.push(`#${step} recovery ${nudges}/${MAX_NUDGES}: scrolled ${dy > 0 ? "down" : "up"} + waited.`);
          onEvent({
            type: "step",
            index: i,
            label: "Recovering from a stuck state",
            status: "pass",
            detail: `Nudged the agent and scrolled to reveal more (attempt ${nudges}/${MAX_NUDGES}).`,
          });
          // Give the recovery a fair re-evaluation on the next observe.
          lastFp = "";
          noProgress = 0;
          repeat = 0;
          lastSig = "";
          continue;
        }

        if (d.action === "finish") {
          const wantsValue =
            /\b(get|read|fetch|find|retrieve|extract|how many|what is|value of)\b/i.test(task);
          const hasResult = !!(d.result && d.result.trim());
          const ok = d.success !== false && (!wantsValue || hasResult);
          const detail = ok
            ? d.result || "Task complete."
            : d.result ||
              (wantsValue && !hasResult
                ? "Finished without returning the requested value."
                : "Task could not be completed.");
          finish(i, ok ? "Finished" : "Gave up", ok ? "pass" : "fail", detail);
          const output = (await captureOutput(page, artifactScope).catch(() => undefined)) ?? {};
          if (output) output.result = d.result;
          return finalize(ok ? "passed" : "failed", ok ? undefined : detail, output);
        }

        if (d.action === "ask") {
          const question =
            (d.question ?? "").trim() || "I'm unsure how to proceed — what should I do?";
          if (asksUsed >= MAX_ASKS) {
            history.push(
              `#${step} ask SKIPPED (already asked ${MAX_ASKS} times) — proceeding on your best judgement.`,
            );
            continue;
          }
          asksUsed += 1;
          onEvent({ type: "step", index: i, label, status: "running" });
          throwIfAborted(signal);
          const answer = (await ask({ question, testCode: test.code })) ?? "";
          const reply = answer.trim();
          history.push(
            reply
              ? `#${step} asked: "${truncate(question, 80)}" -> user said: "${truncate(reply, 120)}"`
              : `#${step} asked: "${truncate(question, 80)}" -> no reply; use your best judgement.`,
          );
          steps.push({ index: i, label, status: "pass", detail: reply || "No reply." });
          onEvent({ type: "step", index: i, label, status: "pass", detail: reply || "No reply." });
          continue;
        }

        if (d.action === "navigate") {
          d.url = resolveNav(d.url, page.url(), taskUrl);
          d.url = redirectPlaceholder(d.url, environment?.url || taskUrl);
        }

        const needsRef = ["type", "click", "select", "hover"].includes(d.action);
        if (needsRef) {
          if (typeof d.ref === "string" && /^\d+$/.test(d.ref.trim())) d.ref = Number(d.ref.trim());
          if (!obs.byRef[d.ref]) {
            const guess = extractRef(`${d.thought ?? ""} ${d.text ?? ""}`);
            if (guess != null && obs.byRef[guess]) d.ref = guess;
          }
          if (!obs.byRef[d.ref]) {
            const detail = `Action "${d.action}" referenced element [${d.ref ?? "?"}] which isn't in the list — pick a valid [ref] number.`;
            finish(i, label, "fail", detail);
            history.push(`#${step} ${d.action} INVALID ref ${d.ref ?? "?"}`);
            continue;
          }
        }

        onEvent({ type: "step", index: i, label, status: "running" });
        try {
          throwIfAborted(signal);
          let detail;
          if (d.action === "wait") {
            const ms = Math.min(Math.max(Number(d.ms) || 1000, 100), 8000);
            await page.waitForTimeout(ms);
            detail = `Waited ${ms}ms`;
          } else {
            detail = await applyAction(page, d, obs.byRef[d.ref]);
          }
          throwIfAborted(signal);
          steps.push({ index: i, label, status: "pass", detail });
          onEvent({ type: "step", index: i, label, status: "pass", detail });
          history.push(
            `#${step} ${d.action}${d.ref != null ? ` [${d.ref}]` : ""} -> ${truncate(detail, 80)}`,
          );
        } catch (err) {
          const detail = (err.message || String(err)).split("\n")[0];
          steps.push({ index: i, label, status: "fail", detail });
          onEvent({ type: "step", index: i, label, status: "fail", detail });
          history.push(`#${step} ${d.action} FAILED: ${truncate(detail, 80)}`);
          if (detail === "Stopped by user.") return finalize("failed", detail);
        }
      } finally {
        for (const h of Object.values(obs.byRef ?? {})) await h.dispose().catch(() => {});
      }
    }

    return finalize("failed", `Did not complete within ${MAX_STEPS} steps.`);
  } catch (err) {
    return finalize(
      "failed",
      err.message === "Stopped by user." ? err.message : `Browser error: ${err.message}`,
    );
  }
}
