import "dotenv/config";
import express from "express";
import fs from "fs";
import path from "path";
import { createServer as createViteServer } from "vite";
import { AGENT_MODEL, runAgentTurn, SYSTEM_PROMPT } from "./server/agent.ts";
import { FAILURE_MODE_LOG, runEvalSuite } from "./server/evals.ts";
import { getGuardrailRuleSpecs } from "./server/guardrails.ts";
import { getAllFaqSections, retrieveFaqChunks } from "./server/rag.ts";
import {
  cancelBooking,
  getBookings,
  getDayAvailability,
  getEvalHistory,
  getFaqMarkdown,
  getHandoffs,
  getLastEvalRun,
  getSlotsConfig,
  getTestCases,
  resetDemoState,
  saveFaqMarkdown,
  updateHandoffStatus,
} from "./server/store.ts";
import type { HandoffStatus } from "./server/types.ts";

const app = express();
const PORT = Number(process.env.PORT || 3000);

app.use(express.json({ limit: "1mb" }));

// Live agent chat turn
app.post("/api/chat", async (req, res) => {
  try {
    const message = typeof req.body?.message === "string" ? req.body.message.trim() : "";
    if (!message) {
      res.status(400).json({ error: "Message is required." });
      return;
    }
    if (message.length > 2000) {
      res.status(400).json({ error: "Message exceeds maximum length (2000 characters)." });
      return;
    }
    const rawHistory = Array.isArray(req.body?.history) ? req.body.history : [];
    const history = rawHistory
      .filter(
        (m: unknown): m is { role: "user" | "assistant"; content: string } =>
          Boolean(m) &&
          typeof m === "object" &&
          ((m as { role?: string }).role === "user" ||
            (m as { role?: string }).role === "assistant") &&
          typeof (m as { content?: string }).content === "string"
      )
      .slice(-12);

    const simulateToolFailure = Boolean(req.body?.simulateToolFailure);
    const result = await runAgentTurn({
      userMessage: message,
      history,
      simulateToolFailure,
    });
    res.json(result);
  } catch (err) {
    const msg = err instanceof Error ? err.message : "Internal agent error.";
    res.status(502).json({ error: msg });
  }
});

// Reservations & Availability
app.get("/api/bookings", (_req, res) => {
  const bookings = getBookings();
  const config = getSlotsConfig();
  res.json({
    restaurant: config.restaurant,
    max_auto_party_size: config.max_auto_party_size,
    tables_per_slot: config.tables_per_slot,
    bookings,
  });
});

app.patch("/api/bookings/:id/cancel", (req, res) => {
  const id = String(req.params.id || "").trim();
  const updated = cancelBooking(id);
  if (!updated) {
    res.status(404).json({ error: "Booking not found." });
    return;
  }
  res.json(updated);
});

app.get("/api/availability", (req, res) => {
  const dateParam =
    typeof req.query.date === "string" && req.query.date.trim()
      ? req.query.date.trim()
      : "2026-12-22";
  const dates = [
    "2026-12-21",
    "2026-12-22",
    "2026-12-23",
    "2026-12-24",
    "2026-12-25",
    "2026-12-26",
    "2026-12-27",
    "2026-12-28",
  ];
  res.json({
    selected: getDayAvailability(dateParam),
    week: dates.map((d) => {
      const day = getDayAvailability(d);
      return {
        date: day.date,
        weekday: day.weekday,
        is_closed: day.is_closed,
        open_slots: day.slots.filter((s) => s.available).length,
        total_slots: day.slots.length,
      };
    }),
  });
});

// Handoffs
app.get("/api/handoffs", (_req, res) => {
  res.json({ handoffs: getHandoffs() });
});

app.patch("/api/handoffs/:id", (req, res) => {
  const id = String(req.params.id || "").trim();
  const status = String(req.body?.status || "").trim() as HandoffStatus;
  if (!["pending", "in_review", "resolved"].includes(status)) {
    res.status(400).json({ error: "Invalid handoff status." });
    return;
  }
  const updated = updateHandoffStatus(id, status);
  if (!updated) {
    res.status(404).json({ error: "Handoff ticket not found." });
    return;
  }
  res.json(updated);
});

// Evaluations
app.get("/api/evals", async (_req, res) => {
  try {
    let report = getLastEvalRun();
    if (!report) {
      // Run real deterministic guardrail probe on first load (no mock numbers).
      report = await runEvalSuite("deterministic_probe");
    }
    res.json({
      latest: report,
      history: getEvalHistory(),
      test_cases: getTestCases(),
      failure_modes: FAILURE_MODE_LOG,
    });
  } catch (err) {
    res.status(500).json({
      error: err instanceof Error ? err.message : "Failed to load evaluations.",
    });
  }
});

app.post("/api/evals/run", async (req, res) => {
  try {
    const mode =
      req.body?.mode === "gemini_live" ? "gemini_live" : "deterministic_probe";
    const report = await runEvalSuite(mode);
    res.json({
      latest: report,
      history: getEvalHistory(),
    });
  } catch (err) {
    res.status(500).json({
      error: err instanceof Error ? err.message : "Failed to execute eval suite.",
    });
  }
});

// Knowledge Base & RAG Retriever
app.get("/api/knowledge", (_req, res) => {
  res.json({
    markdown: getFaqMarkdown(),
    sections: getAllFaqSections(),
    guardrails: getGuardrailRuleSpecs(),
    system_prompt: SYSTEM_PROMPT,
    model: AGENT_MODEL,
  });
});

app.put("/api/knowledge/faq", (req, res) => {
  try {
    const markdown = typeof req.body?.markdown === "string" ? req.body.markdown : "";
    saveFaqMarkdown(markdown);
    res.json({
      markdown: getFaqMarkdown(),
      sections: getAllFaqSections(),
    });
  } catch (err) {
    res.status(400).json({
      error: err instanceof Error ? err.message : "Unable to save FAQ markdown.",
    });
  }
});

app.post("/api/knowledge/rag-test", (req, res) => {
  const query = typeof req.body?.query === "string" ? req.body.query.trim() : "";
  if (!query) {
    res.status(400).json({ error: "Query is required." });
    return;
  }
  res.json({
    query,
    matches: retrieveFaqChunks(query, 3),
  });
});

// Reset seeded state
app.post("/api/reset", (_req, res) => {
  resetDemoState();
  res.json({ ok: true });
});

async function startServer() {
  if (process.env.NODE_ENV !== "production") {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: "spa",
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.resolve(process.cwd(), "dist");
    if (fs.existsSync(distPath)) {
      app.use(express.static(distPath));
      app.get("*", (_req, res) => {
        res.sendFile(path.resolve(distPath, "index.html"));
      });
    }
  }

  app.listen(PORT, "0.0.0.0", () => {
    console.log(`BistroGuard server listening on http://localhost:${PORT}`);
  });
}

startServer().catch((err) => {
  console.error("Failed to start BistroGuard server:", err);
  process.exit(1);
});
