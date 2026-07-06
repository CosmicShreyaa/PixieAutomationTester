import express from "express";
import cors from "cors";
import { pathToFileURL } from "node:url";
import fs from "node:fs/promises";
import { config, describeConfig } from "./config.js";
import { connectDb, isDbConnected } from "./db.js";
import { ollamaReachable } from "./services/ollama.js";
import { testsRouter } from "./routes/tests.routes.js";
import { environmentsRouter } from "./routes/environments.routes.js";
import { reportsRouter } from "./routes/reports.routes.js";
import { chatRouter } from "./routes/chat.routes.js";
import { runsRouter } from "./routes/runs.routes.js";
import { statsRouter } from "./routes/stats.routes.js";
import { projectsRouter, columnsRouter, categoriesRouter } from "./routes/projects.routes.js";
import { modelsRouter } from "./routes/models.routes.js";
import {
  automationProjectsRouter,
  schedulesRouter,
  webhooksRouter,
} from "./routes/automation.routes.js";
import { authRouter } from "./routes/auth.routes.js";
import { auditRouter } from "./routes/audit.routes.js";
import { requireAuth } from "./services/auth-service.js";
import { reclaimOrphanRuns } from "./services/run-service.js";
import { ensureDefaultEnvironment, ensureSampleProject } from "./services/project-service.js";
import { startScheduleTicker } from "./services/schedule-service.js";
import { startHealthSampler } from "./services/environment-health.js";
import { Project } from "./models/project.model.js";
import { Test } from "./models/test.model.js";

export function createApp() {
  const app = express();
  app.use(cors({ origin: config.corsOrigin ?? true }));
  app.use(express.json({ limit: "1mb" }));
  app.use("/artifacts", express.static(config.artifactsDir));

  app.get("/api/health", async (_req, res) => {
    const ollama = await ollamaReachable();
    res.json({
      ok: true,
      mongo: isDbConnected(),
      ollama: { reachable: ollama, baseUrl: config.ollamaBaseUrl },
      notifications: {
        emailConfigured: Boolean(config.smtpHost && config.smtpFrom && config.notifyEmails.length),
        webhookConfigured: config.notifyWebhookUrls.length > 0,
      },
    });
  });

  // Auth gate is public so the client can ask whether login is needed / log in.
  app.use("/api/auth", authRouter);
  // Everything below requires auth when PIXIE_AUTH_PASSWORD is set (else open).
  app.use("/api", requireAuth);

  app.use("/api/projects", projectsRouter);
  app.use("/api/columns", columnsRouter);
  app.use("/api/categories", categoriesRouter);
  app.use("/api/audit", auditRouter);
  app.use("/api/tests", testsRouter);
  app.use("/api/environments", environmentsRouter);
  app.use("/api/reports", reportsRouter);
  app.use("/api/chat", chatRouter);
  app.use("/api/runs", runsRouter);
  app.use("/api/stats", statsRouter);
  app.use("/api/models", modelsRouter);
  app.use("/api/automation/projects", automationProjectsRouter);
  app.use("/api/automation/schedules", schedulesRouter);
  app.use("/api/automation/webhooks", webhooksRouter);

  // Centralised error handler.
  app.use((err, _req, res, _next) => {
    console.error("[error]", err);
    res.status(500).json({ error: err.message ?? "Internal error" });
  });

  return app;
}

async function main() {
  console.log("[config]", describeConfig());
  await fs.mkdir(config.artifactsDir, { recursive: true }).catch(() => {});

  // Listen immediately so the server is responsive even if Mongo is slow/down…
  const app = createApp();
  app.listen(config.port, config.host, () => {
    console.log(`[server] Pixie backend listening on http://${config.host}:${config.port}`);
  });

  // …then connect to Mongo in the background and report what's already there
  // (so a restart visibly preserves your data — the server never wipes it).
  connectDb()
    .then(async () => {
      const [projects, tests] = await Promise.all([
        Project.estimatedDocumentCount(),
        Test.estimatedDocumentCount(),
      ]);
      console.log(
        `[db] data present: ${projects} project(s), ${tests} test(s) — preserved across restarts`,
      );
      // Clear any test left "running" by a previous crash/restart so it isn't stuck.
      const reclaimed = await reclaimOrphanRuns().catch((err) => {
        console.error("[db] could not reclaim orphaned runs:", err.message);
        return 0;
      });
      if (reclaimed) console.log(`[db] reclaimed ${reclaimed} interrupted run(s) → marked failed`);
      // Ensure the run-target picker is never empty on a fresh database.
      const seededEnv = await ensureDefaultEnvironment().catch(() => 0);
      if (seededEnv) console.log("[db] created a default environment (Local)");
      // Seed a demo project on a brand-new install so the board isn't empty.
      const sample = await ensureSampleProject().catch(() => null);
      if (sample) console.log("[db] seeded a sample project");
      // Begin evaluating cron schedules once the DB is reachable.
      startScheduleTicker();
      console.log("[schedules] ticker started (evaluates every 30s)");
      // Sample environment health periodically for uptime history.
      startHealthSampler();
    })
    .catch((err) => {
      console.error(
        `[db] could not connect to MongoDB (${config.mongoUri}). ` +
          `The server is up, but data routes will fail until Mongo is reachable: `,
        err.message,
      );
    });
}

// Only auto-start when run directly (not when imported by smoke tests).
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
