// =============================================================================
// sentence-buffer.js
// -----------------------------------------------------------------------------
// Manages the ordered sequence of recognized ISL glosses between the existing
// sign recognition engine and the Gemini AI Sentence Composer.
//
// Responsibilities:
// - Collect recognized signs in order with temporal stability filtering
// - Suppress duplicate predictions from holding a sign across frames
// - Apply configurable recognition confidence thresholds
// - Track pauses between signs without prematurely ending the sentence
// - Support manual gloss entry, inline editing, reordering, and deletion
// - Support offline sentence-buffer persistence in localStorage
// =============================================================================

export const CONFIDENCE_PRESETS = {
  strict: { label: "Strict", maxDist: 0.65, maxMarginRatio: 0.68 },
  balanced: { label: "Balanced", maxDist: 0.85, maxMarginRatio: 0.75 },
  lenient: { label: "Lenient", maxDist: 1.0, maxMarginRatio: 0.85 }
};

/**
 * Computes a qualitative recognition confidence rating from DTW distances.
 * Never fabricates a numerical probability percentage.
 *
 * @param {number} dist
 * @param {number} runnerUpDist
 * @returns {"high" | "medium" | "low"}
 */
export function classifyRecognitionConfidence(dist, runnerUpDist = Infinity) {
  if (!Number.isFinite(dist)) return "low";
  const marginRatio = Number.isFinite(runnerUpDist) && runnerUpDist > 0 ? dist / runnerUpDist : 0;
  if (dist <= 0.56 && marginRatio <= 0.64) return "high";
  if (dist <= 0.74 && marginRatio <= 0.74) return "medium";
  return "low";
}

function normalizeGlossToken(raw) {
  if (typeof raw !== "string") return "";
  return raw.trim().toUpperCase().replace(/\s+/g, " ").slice(0, 64);
}

/**
 * Creates a Sentence Buffer instance.
 *
 * @param {Object} [options]
 * @param {"strict"|"balanced"|"lenient"} [options.confidencePreset="balanced"]
 * @param {number} [options.stabilityCount=2]
 * @param {number} [options.pauseResetMs=900]
 * @param {number} [options.pauseHintMs=1600]
 * @param {number} [options.maxLength=40]
 * @param {string} [options.storageKey]
 * @param {(snapshot: Object) => void} [options.onChange]
 */
export function createSentenceBuffer(options = {}) {
  const storageKey = options.storageKey || "signspeak_sentence_buffer_v1";
  const maxLength = Number(options.maxLength) || 40;
  const pauseResetMs = Number(options.pauseResetMs) || 450;
  const pauseHintMs = Number(options.pauseHintMs) || 1600;
  const onChange = typeof options.onChange === "function" ? options.onChange : () => {};

  let config = {
    confidencePreset: CONFIDENCE_PRESETS[options.confidencePreset] ? options.confidencePreset : "balanced",
    stabilityCount: Math.max(1, Math.min(4, Number(options.stabilityCount) || 1))
  };

  let items = loadSavedItems();
  let nextId = items.reduce((max, it) => Math.max(max, Number(it.numId) || 0), 0) + 1;

  // Temporal stability & duplicate suppression state (always uses consistent ms clock)
  let candidateWord = null;
  let candidateCount = 0;
  let nullSince = null;
  let allowSameWordRepeat = true;
  let lastCommittedAt = items.length ? items[items.length - 1].timestamp : null;
  let manuallyCompleted = false;
  let liveCandidate = null;

  function loadSavedItems() {
    try {
      const raw = localStorage.getItem(storageKey);
      if (!raw) return [];
      const parsed = JSON.parse(raw);
      if (!Array.isArray(parsed)) return [];
      return parsed
        .filter((it) => it && typeof it.gloss === "string" && normalizeGlossToken(it.gloss))
        .slice(0, maxLength)
        .map((it, idx) => ({
          id: String(it.id || `g_${idx + 1}`),
          numId: Number(it.numId) || idx + 1,
          gloss: normalizeGlossToken(it.gloss),
          confidence: it.confidence === "high" || it.confidence === "medium" ? it.confidence : "low",
          dist: typeof it.dist === "number" ? it.dist : null,
          runnerUpDist: typeof it.runnerUpDist === "number" ? it.runnerUpDist : null,
          timestamp: Number(it.timestamp) || Date.now(),
          source: it.source === "manual" || it.source === "edited" ? it.source : "recognized"
        }));
    } catch {
      return [];
    }
  }

  function persist() {
    try {
      localStorage.setItem(storageKey, JSON.stringify(items));
    } catch {
      /* ignore storage quota */
    }
  }

  function computePhase(now = Date.now()) {
    if (manuallyCompleted && items.length > 0) return "ready";
    if (items.length === 0) return liveCandidate ? "detecting" : "idle";
    if (nullSince !== null && lastCommittedAt !== null && (now - lastCommittedAt) >= pauseHintMs) {
      return "paused";
    }
    return "collecting";
  }

  function getSnapshot(now = Date.now()) {
    return {
      items: items.map((it) => ({ ...it })),
      glosses: items.map((it) => it.gloss),
      phase: computePhase(now),
      manuallyCompleted,
      liveCandidate: liveCandidate ? { ...liveCandidate } : null,
      config: { ...config },
      lastCommittedAt
    };
  }

  function emit(now = Date.now()) {
    persist();
    onChange(getSnapshot(now));
  }

  /**
   * Feeds a recognition frame prediction into the sentence buffer.
   * Does not send anything to Gemini automatically.
   */
  function pushPrediction(rawWord, details = {}) {
    const safeDetails = details && typeof details === "object" ? details : {};
    const now = typeof safeDetails.clockMs === "number" ? safeDetails.clockMs : Date.now();
    const dist = typeof safeDetails.dist === "number" ? safeDetails.dist : Infinity;
    const runnerUpDist = typeof safeDetails.runnerUpDist === "number" ? safeDetails.runnerUpDist : Infinity;
    const preset = CONFIDENCE_PRESETS[config.confidencePreset] || CONFIDENCE_PRESETS.balanced;

    // Defensive extraction in case a caller accidentally passes an object instead of a string.
    const wordStr = typeof rawWord === "string"
      ? rawWord
      : (rawWord && typeof rawWord === "object" ? (rawWord.word || rawWord.label || "") : "");
    const normalizedWord = normalizeGlossToken(wordStr);

    if (!normalizedWord) {
      candidateWord = null;
      candidateCount = 0;
      if (nullSince === null) nullSince = now;
      if (now - nullSince >= pauseResetMs) {
        allowSameWordRepeat = true;
      }

      const rawBest = normalizeGlossToken(
        typeof safeDetails.rawBestWord === "string" ? safeDetails.rawBestWord : ""
      );
      if (rawBest && Number.isFinite(dist)) {
        liveCandidate = {
          word: rawBest,
          confidence: classifyRecognitionConfidence(dist, runnerUpDist),
          dist,
          status: "unconfirmed",
          progress: 0,
          required: config.stabilityCount
        };
      } else {
        liveCandidate = null;
      }
      emit(now);
      return { added: false };
    }

    // Balanced preset mirrors recognition.js thresholds without floating-point rejection;
    // when dist is Infinity/unprovided, accept the upstream recognition match.
    const passesDist = !Number.isFinite(dist) || dist <= preset.maxDist + 1e-9;
    const passesMargin = !Number.isFinite(dist) || !Number.isFinite(runnerUpDist) ||
      dist <= runnerUpDist * preset.maxMarginRatio + 1e-9;
    const passesBufferThreshold = config.confidencePreset === "balanced"
      ? ((safeDetails.passesAbsolute !== false && safeDetails.passesMargin !== false) && passesDist && passesMargin)
      : (passesDist && passesMargin);

    const confidence = classifyRecognitionConfidence(dist, runnerUpDist);

    if (!passesBufferThreshold) {
      candidateWord = null;
      candidateCount = 0;
      liveCandidate = {
        word: normalizedWord,
        confidence,
        dist,
        status: "below-threshold",
        progress: 0,
        required: config.stabilityCount
      };
      emit(now);
      return { added: false };
    }

    if (nullSince !== null && now - nullSince >= pauseResetMs) {
      allowSameWordRepeat = true;
    }
    nullSince = null;
    if (normalizedWord === candidateWord) {
      candidateCount += 1;
    } else {
      candidateWord = normalizedWord;
      candidateCount = 1;
    }

    if (candidateCount < config.stabilityCount) {
      liveCandidate = {
        word: normalizedWord,
        confidence,
        dist,
        status: "stabilizing",
        progress: candidateCount,
        required: config.stabilityCount
      };
      emit(now);
      return { added: false };
    }

    const lastItem = items[items.length - 1];
    if (lastItem && lastItem.gloss === normalizedWord && !allowSameWordRepeat) {
      liveCandidate = {
        word: normalizedWord,
        confidence,
        dist,
        status: "held-duplicate",
        progress: config.stabilityCount,
        required: config.stabilityCount
      };
      emit(now);
      return { added: false };
    }

    if (items.length >= maxLength) {
      liveCandidate = {
        word: normalizedWord,
        confidence,
        dist,
        status: "buffer-full",
        progress: config.stabilityCount,
        required: config.stabilityCount
      };
      emit(now);
      return { added: false };
    }

    const numId = nextId++;
    const newItem = {
      id: `g_${numId}`,
      numId,
      gloss: normalizedWord,
      confidence,
      dist: Number.isFinite(dist) ? dist : null,
      runnerUpDist: Number.isFinite(runnerUpDist) ? runnerUpDist : null,
      timestamp: now,
      source: "recognized"
    };

    items.push(newItem);
    allowSameWordRepeat = false;
    lastCommittedAt = now;
    manuallyCompleted = false;
    liveCandidate = {
      word: normalizedWord,
      confidence,
      dist,
      status: "committed",
      progress: config.stabilityCount,
      required: config.stabilityCount
    };

    emit(now);
    return { added: true, item: newItem };
  }

  /**
   * Adds one or more space-separated glosses manually (supports offline composition & corrections).
   */
  function addManualGloss(rawInput) {
    const tokens = String(rawInput || "")
      .trim()
      .toUpperCase()
      .split(/\s+/)
      .map(normalizeGlossToken)
      .filter(Boolean);

    if (tokens.length === 0) return [];
    const added = [];
    for (const token of tokens) {
      if (items.length >= maxLength) break;
      const numId = nextId++;
      const item = {
        id: `g_${numId}`,
        numId,
        gloss: token,
        confidence: "high",
        dist: null,
        runnerUpDist: null,
        timestamp: Date.now(),
        source: "manual"
      };
      items.push(item);
      added.push(item);
    }
    if (added.length > 0) {
      manuallyCompleted = false;
      allowSameWordRepeat = true;
      lastCommittedAt = Date.now();
      emit();
    }
    return added;
  }

  function updateGloss(id, nextText) {
    const cleaned = normalizeGlossToken(nextText);
    if (!cleaned) {
      removeItem(id);
      return;
    }
    const target = items.find((it) => it.id === id);
    if (!target || target.gloss === cleaned) return;
    target.gloss = cleaned;
    target.source = "edited";
    manuallyCompleted = false;
    emit();
  }

  function removeItem(id) {
    const before = items.length;
    items = items.filter((it) => it.id !== id);
    if (items.length !== before) {
      manuallyCompleted = false;
      allowSameWordRepeat = true;
      emit();
    }
  }

  function moveItem(id, delta) {
    const idx = items.findIndex((it) => it.id === id);
    if (idx === -1) return;
    const nextIdx = idx + delta;
    if (nextIdx < 0 || nextIdx >= items.length) return;
    const copy = [...items];
    const [moved] = copy.splice(idx, 1);
    copy.splice(nextIdx, 0, moved);
    items = copy;
    manuallyCompleted = false;
    emit();
  }

  function markSentenceComplete() {
    if (items.length === 0) return;
    manuallyCompleted = true;
    emit();
  }

  function clear() {
    items = [];
    candidateWord = null;
    candidateCount = 0;
    nullSince = null;
    allowSameWordRepeat = true;
    lastCommittedAt = null;
    manuallyCompleted = false;
    liveCandidate = null;
    emit();
  }

  function setConfig(partial = {}) {
    if (partial.confidencePreset && CONFIDENCE_PRESETS[partial.confidencePreset]) {
      config.confidencePreset = partial.confidencePreset;
    }
    if (partial.stabilityCount !== undefined) {
      config.stabilityCount = Math.max(1, Math.min(4, Number(partial.stabilityCount) || 1));
    }
    emit();
  }

  function resetLiveIndicator() {
    candidateWord = null;
    candidateCount = 0;
    nullSince = null;
    allowSameWordRepeat = true;
    liveCandidate = null;
    emit();
  }

  return {
    pushPrediction,
    addManualGloss,
    updateGloss,
    removeItem,
    moveItem,
    markSentenceComplete,
    clear,
    setConfig,
    resetLiveIndicator,
    getSnapshot
  };
}
