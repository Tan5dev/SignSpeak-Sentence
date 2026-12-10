// =============================================================================
// sentence-composer.js
// -----------------------------------------------------------------------------
// Client-side service for calling the backend Gemini Sentence Composer route
// (/api/compose-sentence). Never imports @google/genai or handles API keys.
// Sends only recognized gloss labels and non-sensitive linguistic metadata.
// =============================================================================

/**
 * @typedef {Object} SentenceCompositionResult
 * @property {string[]} originalGlosses
 * @property {string} translatedSentence
 * @property {"high" | "medium" | "low"} confidence
 * @property {boolean} needsClarification
 * @property {string} explanation
 * @property {string} targetLanguage
 * @property {string} model
 */

/**
 * Calls the backend Gemini endpoint to compose a natural sentence from ordered ISL glosses.
 *
 * @param {Object} params
 * @param {string[]} params.glosses
 * @param {string} [params.targetLanguage="en"]
 * @param {Object} [params.context]
 * @param {string[]} [params.context.recognitionConfidence]
 * @param {string[]} [params.context.nonManualMarkers]
 * @param {AbortSignal} [params.signal]
 * @returns {Promise<SentenceCompositionResult>}
 */
export async function composeSentence({ glosses, targetLanguage = "en", context = {}, signal } = {}) {
  if (!Array.isArray(glosses) || glosses.length === 0) {
    const err = new Error("Record or add at least one sign gloss before generating a sentence.");
    err.code = "EMPTY_GLOSSES";
    throw err;
  }

  let response;
  try {
    response = await fetch("/api/compose-sentence", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        glosses,
        targetLanguage,
        context
      }),
      signal
    });
  } catch (networkErr) {
    if (networkErr?.name === "AbortError") {
      throw networkErr;
    }
    const err = new Error("Unable to reach the sentence composition server. Your recognized glosses are preserved safely below.");
    err.code = "NETWORK_ERROR";
    throw err;
  }

  let data = null;
  try {
    data = await response.json();
  } catch {
    data = null;
  }

  if (!response.ok) {
    const err = new Error(data?.error || `Sentence generation failed (HTTP ${response.status}).`);
    err.status = response.status;
    err.code = data?.code || "SERVER_ERROR";
    throw err;
  }

  if (!data || typeof data.translatedSentence !== "string") {
    const err = new Error("Received an unexpected response format from the sentence composer.");
    err.code = "INVALID_RESPONSE";
    throw err;
  }

  return data;
}

/**
 * Checks whether the backend server & Gemini key are ready.
 * Never returns secret values.
 */
export async function checkComposerHealth() {
  try {
    const res = await fetch("/api/health");
    if (!res.ok) return { ok: false, geminiConfigured: false };
    return await res.json();
  } catch {
    return { ok: false, geminiConfigured: false };
  }
}

/**
 * Lightweight client-side sentence history store for future-ready history & replay.
 */
export function createSentenceHistory(storageKey = "signspeak_sentence_history_v1", maxEntries = 15) {
  function load() {
    try {
      const raw = localStorage.getItem(storageKey);
      if (!raw) return [];
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }

  let entries = load();

  function save() {
    try {
      localStorage.setItem(storageKey, JSON.stringify(entries));
    } catch {
      /* ignore quota */
    }
  }

  function add(result) {
    if (!result || !result.translatedSentence) return;
    entries = [
      {
        id: `hist_${Date.now()}`,
        createdAt: Date.now(),
        originalGlosses: result.originalGlosses || [],
        translatedSentence: result.translatedSentence,
        confidence: result.confidence || "low",
        needsClarification: Boolean(result.needsClarification),
        targetLanguage: result.targetLanguage || "en"
      },
      ...entries
    ].slice(0, maxEntries);
    save();
  }

  function list() {
    return [...entries];
  }

  function clear() {
    entries = [];
    save();
  }

  return { add, list, clear };
}
