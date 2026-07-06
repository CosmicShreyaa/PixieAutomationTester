import { Router } from "express";
import { Project } from "../models/project.model.js";
import { config } from "../config.js";
import { listOllamaModels, resolveAvailableModel } from "../services/ollama.js";

export const modelsRouter = Router();

modelsRouter.get("/", async (req, res, next) => {
  try {
    const { projectId } = req.query;
    const project = projectId ? await Project.findById(projectId) : null;
    const selectedModel = project?.agentModel || config.ollamaCodeModel;
    const models = await listOllamaModels();
    const modelNames = models.map((model) => model.name);
    const resolvedModel = await resolveAvailableModel(selectedModel, config.ollamaCodeModel);

    res.json({
      reachable: models.length > 0,
      selectedModel,
      resolvedModel,
      fallbackModel: config.ollamaCodeModel,
      selectedAvailable: modelNames.includes(selectedModel),
      models,
    });
  } catch (err) {
    next(err);
  }
});

modelsRouter.patch("/", async (req, res, next) => {
  try {
    const { projectId, agentModel } = req.body ?? {};
    if (!projectId) return res.status(400).json({ error: "projectId is required" });

    const project = await Project.findByIdAndUpdate(
      projectId,
      { agentModel: String(agentModel ?? "").trim() },
      { new: true },
    );
    if (!project) return res.status(404).json({ error: "Project not found" });

    res.json({
      projectId: project.id,
      agentModel: project.agentModel || "",
    });
  } catch (err) {
    next(err);
  }
});
