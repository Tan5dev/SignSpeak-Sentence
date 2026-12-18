import express from "express";
import path from "path";
import { fileURLToPath } from "url";
import { composeSentenceFromGlosses } from "./services/gemini-sentence.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

if (!process.env.GEMINI_API_KEY && typeof process.loadEnvFile === "function") {
  try {
    process.loadEnvFile(path.join(__dirname, ".env"));
  } catch {
    // .env is optional when secrets are injected via environment
  }
}

const app = express();
const PORT = Number(process.env.PORT) || 3000;
const HOST = "0.0.0.0";

app.use(express.json({ limit: "32kb" }));

// Prevent direct static HTTP access to server-side modules and config files.
app.use((req, res, next) => {
  const p = req.path.toLowerCase();
  if (
    p.startsWith("/services/") ||
    p.startsWith("/node_modules/") ||
    p === "/server.js" ||
    p === "/package.json" ||
    p === "/package-lock.json" ||
    p.startsWith("/.env")
  ) {
    return res.status(404).end();
  }
  next();
});

app.get("/api/health", (_req, res) => {
  res.json({
    ok: true,
    geminiConfigured: Boolean(process.env.GEMINI_API_KEY && process.env.GEMINI_API_KEY.trim())
  });
});

app.post("/api/compose-sentence", async (req, res) => {
  try {
    const { glosses, targetLanguage, context } = req.body || {};
    const result = await composeSentenceFromGlosses({ glosses, targetLanguage, context });
    return res.json(result);
  } catch (err) {
    const statusCode = Number(err?.statusCode) || 500;
    return res.status(statusCode).json({
      error: err?.message || "Sentence generation failed.",
      code: err?.code || "COMPOSE_FAILED"
    });
  }
});

app.use("/api", (_req, res) => {
  res.status(404).json({ error: "API route not found", code: "NOT_FOUND" });
});

app.use(express.static(__dirname, {
  setHeaders: (res, filePath) => {
    if (/\.(html|js|css)$/i.test(filePath)) {
      res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate");
    }
  }
}));

app.use((req, res, next) => {
  if (req.method === "GET" && !path.extname(req.path)) {
    res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate");
    return res.sendFile(path.join(__dirname, "index.html"));
  }
  next();
});

app.listen(PORT, HOST, () => {
  console.log(`SignSpeak India server listening on http://${HOST}:${PORT}`);
});

