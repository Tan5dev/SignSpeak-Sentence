import { GoogleGenAI, Type } from "@google/genai";

const MODEL_NAME = "gemini-4-hydrogen";

const ALLOWED_LANGUAGES = new Map([
  ["en", "English"],
  ["hi", "Hindi"],
  ["mr", "Marathi"],
  ["ta", "Tamil"],
  ["te", "Telugu"],
  ["bn", "Bengali"],
  ["gu", "Gujarati"],
  ["kn", "Kannada"],
  ["ml", "Malayalam"],
  ["pa", "Punjabi"],
  ["ur", "Urdu"]
]);

const RESPONSE_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    originalGlosses: {
      type: Type.ARRAY,
      items: { type: Type.STRING },
      description: "The ordered sequence of recognized ISL glosses preserved verbatim."
    },
    translatedSentence: {
      type: Type.STRING,
      description: "Grammatically natural sentence in the requested target language preserving only the meaning conveyed by the glosses."
    },
    confidence: {
      type: Type.STRING,
      description: "Qualitative confidence rating only: 'high', 'medium', or 'low'."
    },
    needsClarification: {
      type: Type.BOOLEAN,
      description: "True when the gloss sequence is incomplete, contradictory, or too ambiguous to determine meaning reliably without guessing."
    },
    explanation: {
      type: Type.STRING,
      description: "Brief, honest explanation of the interpretation or what clarification is needed."
    }
  },
  required: ["originalGlosses", "translatedSentence", "confidence", "needsClarification", "explanation"]
};

const SYSTEM_INSTRUCTION = [
  "You are an assistive Indian Sign Language (ISL) gloss-to-sentence composer.",
  "Your input is an ordered sequence of isolated ISL gloss labels produced by a sign recognition system — NOT ordinary English prose.",
  "Convert the supplied glosses into a natural, grammatically correct sentence in the requested target language while strictly preserving the original meaning.",
  "Rules:",
  "1. Preserve every communicated concept in order; do NOT add new facts, subjects, objects, locations, time references, or actions that were not communicated.",
  "2. You may supply standard grammatical glue words (such as 'is', 'am', 'are', 'a', 'the', 'to', commas, periods, or question marks) when clearly implied by ISL gloss structure (for example: ['I', 'WANT', 'WATER', 'PLEASE'] -> 'I want water, please.'; ['MY', 'NAME', 'TANMAY'] -> 'My name is Tanmay.').",
  "3. Handle incomplete, noisy, or ambiguous gloss sequences carefully. Never invent missing signs or pretend certainty.",
  "4. If the meaning cannot be reliably determined (e.g., an unclear fragment, contradictory tokens, or insufficient context), set needsClarification to true, set confidence to 'low', provide at most a cautious literal reading or clarification prompt in translatedSentence, and explain what is unclear.",
  "5. Never fabricate a numerical confidence score. Set confidence strictly to 'high', 'medium', or 'low'.",
  "6. Always return originalGlosses matching the supplied ordered glosses."
].join("\n");

function createHttpError(message, statusCode, code) {
  const err = new Error(message);
  err.statusCode = statusCode;
  if (code) err.code = code;
  return err;
}

function getGeminiClient() {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey || !apiKey.trim()) {
    throw createHttpError(
      "Gemini API key is not configured on the server. Add GEMINI_API_KEY in Settings > Secrets.",
      503,
      "GEMINI_NOT_CONFIGURED"
    );
  }
  return new GoogleGenAI({
    apiKey: apiKey.trim(),
    httpOptions: {
      headers: {
        "User-Agent": "aistudio-build"
      }
    }
  });
}

function normalizeGlosses(rawGlosses) {
  if (!Array.isArray(rawGlosses)) {
    throw createHttpError("glosses must be a non-empty array of strings.", 400, "INVALID_INPUT");
  }
  if (rawGlosses.length === 0) {
    throw createHttpError("Add at least one recognized sign gloss before generating a sentence.", 400, "EMPTY_GLOSSES");
  }
  if (rawGlosses.length > 40) {
    throw createHttpError("A single sentence composition request supports up to 40 sign glosses.", 400, "TOO_MANY_GLOSSES");
  }

  const cleaned = rawGlosses.map((g) => {
    if (typeof g !== "string") {
      throw createHttpError("Every gloss entry must be a string.", 400, "INVALID_GLOSS");
    }
    return g.trim().replace(/\s+/g, " ").slice(0, 64);
  }).filter(Boolean);

  if (cleaned.length === 0) {
    throw createHttpError("Add at least one non-empty sign gloss before generating a sentence.", 400, "EMPTY_GLOSSES");
  }
  return cleaned;
}

function normalizeQualitativeConfidence(value) {
  const v = String(value || "").trim().toLowerCase();
  if (v === "high" || v === "medium" || v === "low") return v;
  return "low";
}

function isTransientError(err) {
  const status = err?.status ?? err?.statusCode ?? err?.response?.status;
  if (status === 429 || status === 500 || status === 502 || status === 503 || status === 504) return true;
  const msg = String(err?.message || "").toUpperCase();
  return /UNAVAILABLE|RESOURCE_EXHAUSTED|DEADLINE_EXCEEDED|ECONNRESET|ETIMEDOUT|FETCH FAILED/.test(msg);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function generateWithRetry(ai, params, maxRetries = 2) {
  let attempt = 0;
  let lastErr;
  while (attempt <= maxRetries) {
    try {
      return await ai.models.generateContent(params);
    } catch (err) {
      lastErr = err;
      if (attempt === maxRetries || !isTransientError(err)) break;
      const delayMs = 450 * Math.pow(2, attempt);
      await sleep(delayMs);
      attempt++;
    }
  }
  throw lastErr;
}

/**
 * Composes a natural language sentence from an ordered list of recognized ISL glosses.
 * Receives ONLY gloss labels and non-sensitive linguistic metadata (never camera frames or landmarks).
 */
export async function composeSentenceFromGlosses({ glosses, targetLanguage = "en", context = {} }) {
  const normalizedGlosses = normalizeGlosses(glosses);
  const langCode = typeof targetLanguage === "string" && ALLOWED_LANGUAGES.has(targetLanguage.trim().toLowerCase())
    ? targetLanguage.trim().toLowerCase()
    : "en";
  const langName = ALLOWED_LANGUAGES.get(langCode);

  const nonManualMarkers = Array.isArray(context?.nonManualMarkers)
    ? context.nonManualMarkers.filter((m) => typeof m === "string").map((m) => m.trim().slice(0, 48)).filter(Boolean).slice(0, 10)
    : [];
  const recognitionConfidenceSummary = Array.isArray(context?.recognitionConfidence)
    ? context.recognitionConfidence
        .filter((c) => c === "high" || c === "medium" || c === "low")
        .slice(0, normalizedGlosses.length)
    : [];

  const promptPayload = {
    orderedGlosses: normalizedGlosses,
    targetLanguage: `${langName} (${langCode})`,
    ...(recognitionConfidenceSummary.length ? { recognitionConfidencePerGloss: recognitionConfidenceSummary } : {}),
    ...(nonManualMarkers.length ? { nonManualMarkers } : {})
  };

  const ai = getGeminiClient();

  let response;
  try {
    response = await generateWithRetry(ai, {
      model: MODEL_NAME,
      contents: [
        "Compose a sentence from these ordered Indian Sign Language (ISL) glosses.",
        "Return structured JSON matching the schema.",
        JSON.stringify(promptPayload)
      ].join("\n"),
      config: {
        systemInstruction: SYSTEM_INSTRUCTION,
        responseMimeType: "application/json",
        responseSchema: RESPONSE_SCHEMA
      }
    });
  } catch (err) {
    const status = err?.status ?? err?.statusCode;
    const msg = String(err?.message || "Failed to generate sentence with Gemini.");
    if (status === 400 && /API_KEY_INVALID/i.test(msg)) {
      throw createHttpError("Gemini API key was rejected. Check GEMINI_API_KEY in Settings > Secrets.", 401, "API_KEY_INVALID");
    }
    if (status === 403 || /PERMISSION_DENIED/i.test(msg)) {
      throw createHttpError("Gemini permission denied. Verify GEMINI_API_KEY in Settings > Secrets.", 403, "PERMISSION_DENIED");
    }
    if (status === 429 || /RESOURCE_EXHAUSTED/i.test(msg)) {
      throw createHttpError("Gemini rate limit reached. Please wait a moment and try again.", 429, "RESOURCE_EXHAUSTED");
    }
    throw createHttpError(`Gemini sentence generation error: ${msg}`, status && status >= 400 && status < 600 ? status : 502, "GEMINI_ERROR");
  }

  const rawText = (response?.text ?? "").trim();
  if (!rawText) {
    throw createHttpError("Gemini returned an empty response.", 502, "EMPTY_RESPONSE");
  }

  let parsed;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    throw createHttpError("Gemini returned an invalid JSON payload.", 502, "INVALID_MODEL_JSON");
  }

  return {
    originalGlosses: normalizedGlosses,
    translatedSentence: typeof parsed.translatedSentence === "string" ? parsed.translatedSentence.trim() : "",
    confidence: normalizeQualitativeConfidence(parsed.confidence),
    needsClarification: Boolean(parsed.needsClarification),
    explanation: typeof parsed.explanation === "string" ? parsed.explanation.trim() : "",
    targetLanguage: langCode,
    model: MODEL_NAME
  };
}
