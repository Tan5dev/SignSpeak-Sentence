// =============================================================================
// main.js
// -----------------------------------------------------------------------------
// This file's ONLY job is wiring: connecting the DOM (index.html) to the
// engines in the other modules. It intentionally contains no algorithms of
// its own — recognition logic lives in recognition.js, matching/rendering
// logic in playback.js, translation in translate.js, speech in speech.js,
// and all persistence in storage.js. If you're looking for "how does X
// actually work", this is the wrong file; if you're looking for "what
// happens when the user clicks Y", you're in the right place.
// =============================================================================

import { LANGUAGES } from "./config.js";
import {
  loadReferences, saveReferences,
  loadApiSettings, saveApiSettings,
  loadPresetReferencesIfEmpty,
  loadVocabOverrides, saveVocabOverrides, computeEffectiveVocab
} from "./storage.js";
import { createRecognitionEngine } from "./recognition.js";
import { translateText } from "./translate.js";
import {
  createSpeechRecognizer, isSTTSupported, speak, stopSpeaking,
  ENGLISH_LOCALE_PRESETS, getEnglishVoices, onVoicesChanged
} from "./speech.js";
import { createPlaybackEngine } from "./playback.js";
import { createSentenceBuffer } from "./sentence-buffer.js";
import { composeSentence, createSentenceHistory } from "./sentence-composer.js";

/* =============================================================================
   STATE
   -----------------------------------------------------------------------------
   `references` and `apiSettings` are mutated in place throughout this file
   (rather than treated as immutable) because several engines below capture
   them by closure (`getReferences: () => references`) — reassigning the
   variable is what lets, say, an Import JSON action be immediately visible
   to the recognition engine without re-creating it.
   ============================================================================= */
let { references, wasIncompatible } = await loadReferences();

// apiSettings depends on an optional dynamic import (local-config.js) inside
// loadApiSettings(), so this is a top-level await — supported natively by
// ES modules in every modern browser, and simpler than wrapping the rest of
// this file in an async IIFE just to get one awaited value at the top.
let apiSettings = await loadApiSettings();

// If this browser has never recorded anything, silently try to load the
// bundled preset dataset (data/preset-references.json) shipped in the repo.
// This is what lets a fresh clone/deploy show a working demo immediately,
// instead of starting completely blank. See storage.js for details.
const preset = await loadPresetReferencesIfEmpty(references);
if (preset) {
  references = preset;
  await saveReferences(references);
}

// Vocabulary = the base list in config.js, plus/minus this browser's own
// custom additions/removals. Recomputed after every add/remove action.
let vocabOverrides = loadVocabOverrides();
let effectiveVocab = computeEffectiveVocab(vocabOverrides);

/* =============================================================================
   TABS — just show/hide the two top-level panels
   ============================================================================= */
document.querySelectorAll(".tab-btn").forEach(btn => {
  btn.addEventListener("click", () => {
    document.querySelectorAll(".tab-btn").forEach(b => { b.classList.remove("active"); b.setAttribute("aria-selected", "false"); });
    document.querySelectorAll(".panel").forEach(p => p.classList.remove("active"));
    btn.classList.add("active");
    btn.setAttribute("aria-selected", "true");
    document.getElementById("panel-" + btn.dataset.tab).classList.add("active");
  });
});

/* =============================================================================
   SETTINGS DRAWER — open/close, plus everything that lives inside it
   ============================================================================= */
const drawer = document.getElementById("settingsDrawer");
const backdrop = document.getElementById("drawerBackdrop");
function openDrawer() { drawer.classList.add("open"); backdrop.classList.add("open"); }
function closeDrawer() { drawer.classList.remove("open"); backdrop.classList.remove("open"); }
document.getElementById("settingsBtn").addEventListener("click", openDrawer);
backdrop.addEventListener("click", closeDrawer);

// --- Bhashini credentials --------------------------------------------------
document.getElementById("bhashiniUserId").value = apiSettings.bhashiniUserId;
document.getElementById("bhashiniApiKey").value = apiSettings.bhashiniApiKey;
document.getElementById("saveSettingsBtn").addEventListener("click", () => {
  apiSettings.bhashiniUserId = document.getElementById("bhashiniUserId").value.trim();
  apiSettings.bhashiniApiKey = document.getElementById("bhashiniApiKey").value.trim();
  saveApiSettings(apiSettings);
  const status = document.getElementById("settingsStatus");
  status.textContent = "Saved";
  status.className = "status-line ok";
  setTimeout(() => { status.textContent = ""; }, 2000);
});

// --- Training data: export / import / clear --------------------------------
document.getElementById("exportBtn").addEventListener("click", () => {
  const blob = new Blob([JSON.stringify(references)], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url; a.download = "signspeak_india_references.json"; a.click();
  URL.revokeObjectURL(url);
});
document.getElementById("importInput").addEventListener("change", async (e) => {
  const file = e.target.files[0];
  if (!file) return;
  references = JSON.parse(await file.text());
  await saveReferences(references);
  refreshRefList();
});
document.getElementById("clearAllBtn").addEventListener("click", async () => {
  if (confirm("Delete ALL recorded references? This can't be undone.")) {
    references = {};
    await saveReferences(references);
    refreshRefList();
  }
});

/* =============================================================================
   LANGUAGE SELECT (Sign -> Voice tab's "listen translated" target language)
   ============================================================================= */
const targetLangSign = document.getElementById("targetLangSign");
LANGUAGES.forEach(l => {
  const opt = document.createElement("option");
  opt.value = l.code; opt.textContent = l.name;
  if (l.code === "hi") opt.selected = true;
  targetLangSign.appendChild(opt);
});

/* =============================================================================
   VOCABULARY-DRIVEN UI (Settings: Train New Signs)
   -----------------------------------------------------------------------------
   `wordSelect` (which word you're about to record) and `refList` (what's
   already recorded) both need to stay in sync with `effectiveVocab` any
   time it changes — rebuildWordSelect() is the single place that happens.
   ============================================================================= */
const wordSelect = document.getElementById("wordSelect");

function rebuildWordSelect() {
  const previouslySelected = wordSelect.value;
  wordSelect.innerHTML = "";
  effectiveVocab.forEach(w => {
    const opt = document.createElement("option");
    opt.value = w; opt.textContent = w;
    wordSelect.appendChild(opt);
  });
  // keep the same word selected across a rebuild if it still exists
  if (effectiveVocab.includes(previouslySelected)) wordSelect.value = previouslySelected;
}
rebuildWordSelect();

// --- Add a custom word ------------------------------------------------------
document.getElementById("addWordBtn").addEventListener("click", () => {
  const input = document.getElementById("newWordInput");
  const word = input.value.trim().toUpperCase();
  if (!word) return;
  if (effectiveVocab.includes(word)) {
    input.value = "";
    wordSelect.value = word; // just select the existing one
    return;
  }
  vocabOverrides.added.push(word);
  // in case it was previously removed, un-remove it
  vocabOverrides.removed = vocabOverrides.removed.filter(w => w !== word);
  saveVocabOverrides(vocabOverrides);
  effectiveVocab = computeEffectiveVocab(vocabOverrides);
  rebuildWordSelect();
  wordSelect.value = word;
  input.value = "";
});

// --- Remove the currently-selected word -------------------------------------
// Note: this only removes the word from the SELECTABLE list. Any references
// already recorded under that exact word string are left untouched in
// storage — re-adding the same word later makes them reappear, which is a
// deliberate safety net against an accidental removal.
document.getElementById("removeWordBtn").addEventListener("click", () => {
  const word = wordSelect.value;
  if (!word) return;
  const hasRecordings = (references[word] || []).length > 0;
  const msg = hasRecordings
    ? `Remove "${word}" from the list? It has ${references[word].length} recording(s) — they will be KEPT (just hidden) unless you also clear them separately.`
    : `Remove "${word}" from the list?`;
  if (!confirm(msg)) return;
  if (!vocabOverrides.removed.includes(word)) vocabOverrides.removed.push(word);
  vocabOverrides.added = vocabOverrides.added.filter(w => w !== word);
  saveVocabOverrides(vocabOverrides);
  effectiveVocab = computeEffectiveVocab(vocabOverrides);
  rebuildWordSelect();
});

/* =============================================================================
   RECORDED REFERENCE LIST (also in Settings, right below the training controls)
   ============================================================================= */
function tagLabel(meta) {
  if (!meta) return "unknown";
  const parts = [];
  if (meta.right) parts.push("R-hand");
  if (meta.left) parts.push("L-hand");
  if (meta.face) parts.push("Face");
  return parts.join(" + ") || "none";
}

function refreshRefList() {
  const el = document.getElementById("refList");
  el.innerHTML = "";
  const words = effectiveVocab.filter(w => (references[w] || []).length > 0);
  if (words.length === 0) {
    el.innerHTML = '<div class="ref-row"><span class="tag-info">Nothing recorded yet</span></div>';
    return;
  }
  words.forEach(w => {
    const takes = references[w];
    const row = document.createElement("div");
    row.className = "ref-row";

    const left = document.createElement("div");
    left.innerHTML = `<span class="word-name">${w}</span> <span class="tag-info">${tagLabel(takes[takes.length - 1].meta)} · ${takes.length} take(s)</span>`;

    const btnGroup = document.createElement("div");
    btnGroup.className = "btn-group";
    const undoBtn = document.createElement("button");
    undoBtn.textContent = "Undo last";
    undoBtn.addEventListener("click", () => { engine.undoLast(w); });
    const clearBtn = document.createElement("button");
    clearBtn.textContent = "Clear";
    clearBtn.className = "danger";
    clearBtn.addEventListener("click", () => {
      if (confirm(`Delete all takes for "${w}"?`)) engine.clearWord(w);
    });
    btnGroup.append(undoBtn, clearBtn);

    row.append(left, btnGroup);
    el.appendChild(row);
  });
}
refreshRefList();

const camStatus = document.getElementById("camStatus");
if (wasIncompatible) {
  camStatus.textContent = "Old references from a previous version were cleared (format changed) — please re-record";
  camStatus.className = "status-line warn";
}

/* =============================================================================
   RECOGNITION ENGINE (ISL -> English tab)
   ============================================================================= */
const matchToggle = document.getElementById("matchToggle");
const recordBtn = document.getElementById("recordBtn");
const recognizedText = document.getElementById("recognizedText");
const liveSignLabel = document.getElementById("liveSignLabel");

// Tracks the previous frame's match so we only append to recognizedText on
// a genuine CHANGE (a held sign shouldn't spam the same word every frame),
// and so a null (no-match) reset lets the *same* sign be appended again
// after a brief pause — e.g. fingerspelling a double letter like "EE".
let lastRecognizedWord = null;
let sentenceBuffer = null;

const engine = createRecognitionEngine({
  videoEl: document.getElementById("video"),
  canvasEl: document.getElementById("overlay"),
  getReferences: () => references,
  onReferencesChange: (refs) => { references = refs; saveReferences(references); refreshRefList(); },
  onStatus: (text, kind) => { camStatus.textContent = text; camStatus.className = "status-line " + (kind || ""); },
  onMatch: (word, dist, details) => {
    if (details === null) {
      sentenceBuffer?.resetLiveIndicator();
      lastRecognizedWord = null;
      liveSignLabel.textContent = "Currently signing: —";
      liveSignLabel.className = "status-line";
      return;
    }

    const predictionDetails = (details && typeof details === "object") ? details : { dist };
    sentenceBuffer?.pushPrediction(word, predictionDetails);

    if (word === lastRecognizedWord) return;
    lastRecognizedWord = word;
    if (word) {
      liveSignLabel.textContent = "Currently signing: " + word;
      liveSignLabel.className = "status-line ok";
      recognizedText.value += word + " ";
    } else {
      liveSignLabel.textContent = "Currently signing: —";
      liveSignLabel.className = "status-line";
    }
  }
});

const cameraToggleBtn = document.getElementById("cameraToggleBtn");
const cameraOverlayOnBtn = document.getElementById("cameraOverlayOnBtn");
const cameraOffOverlay = document.getElementById("cameraOffOverlay");

function formatCameraError(err) {
  if (!err) return "Unknown error";
  if (err.name === "NotAllowedError" || err.name === "PermissionDeniedError") {
    return "Permission denied — allow camera access in browser/site settings and try again";
  }
  if (err.name === "NotFoundError" || err.name === "DevicesNotFoundError") {
    return "No webcam found — connect a camera and try again";
  }
  if (err.name === "NotReadableError" || err.name === "TrackStartError") {
    return "Camera is in use by another app — close it and try again";
  }
  return err.message || String(err);
}

function syncCameraUi(isOn, isStarting = false) {
  if (cameraOffOverlay) cameraOffOverlay.hidden = isOn;
  if (cameraOverlayOnBtn) cameraOverlayOnBtn.disabled = isStarting;

  if (cameraToggleBtn) {
    cameraToggleBtn.disabled = isStarting;
    if (isStarting) {
      cameraToggleBtn.textContent = "Starting Camera…";
      cameraToggleBtn.className = "ghost";
    } else if (isOn) {
      cameraToggleBtn.textContent = "📷 Turn Camera Off";
      cameraToggleBtn.className = "ghost";
    } else {
      cameraToggleBtn.textContent = "📷 Turn Camera On";
      cameraToggleBtn.className = "primary";
    }
  }

  matchToggle.disabled = !isOn;
  recordBtn.disabled = !isOn;
  if (isOn) {
    matchToggle.className = "primary";
  } else {
    matchToggle.className = "ghost";
    matchToggle.textContent = "▶ Start Recognizing";
    lastRecognizedWord = null;
    liveSignLabel.textContent = "Currently signing: —";
    liveSignLabel.className = "status-line";
  }
}

async function startCamera() {
  if (engine.isCameraOn) return;
  syncCameraUi(false, true);
  try {
    await engine.init();
    syncCameraUi(true, false);
  } catch (err) {
    syncCameraUi(false, false);
    camStatus.textContent = "Camera setup failed: " + formatCameraError(err);
    camStatus.className = "status-line warn";
  }
}

function turnCameraOff() {
  engine.stopCamera();
  syncCameraUi(false, false);
}

syncCameraUi(false, false);

if (cameraToggleBtn) {
  cameraToggleBtn.addEventListener("click", () => {
    if (engine.isCameraOn) {
      turnCameraOff();
    } else {
      startCamera();
    }
  });
}
if (cameraOverlayOnBtn) {
  cameraOverlayOnBtn.addEventListener("click", () => {
    startCamera();
  });
}

// --- Mirror-fix (fallback only — pose-based hand identity is primary; see
// recognition.js for why). Persisted per-device since the correct setting
// depends on the specific camera/driver, not on anything about the app.
const MIRROR_FIX_KEY = "signspeak_mirror_fix";
const mirrorFixToggle = document.getElementById("mirrorFixToggle");
const storedMirrorFix = localStorage.getItem(MIRROR_FIX_KEY) ?? (() => {
  const legacy = localStorage.getItem("sixthsense_mirror_fix");
  if (legacy !== null) {
    localStorage.removeItem("sixthsense_mirror_fix");
    try { localStorage.setItem(MIRROR_FIX_KEY, legacy); } catch { /* ignore quota */ }
  }
  return legacy;
})();
mirrorFixToggle.checked = storedMirrorFix === null ? true : storedMirrorFix === "true";
engine.setMirrorFix(mirrorFixToggle.checked);
mirrorFixToggle.addEventListener("change", () => {
  engine.setMirrorFix(mirrorFixToggle.checked);
  try { localStorage.setItem(MIRROR_FIX_KEY, String(mirrorFixToggle.checked)); } catch { /* ignore quota */ }
});

matchToggle.addEventListener("click", () => {
  if (engine.isMatching) {
    engine.stopMatching();
    matchToggle.textContent = "▶ Start Recognizing";
  } else {
    engine.startMatching();
    matchToggle.textContent = "■ Stop Recognizing";
  }
  if (sentenceBuffer) {
    renderSentenceBuffer(sentenceBuffer.getSnapshot());
  }
});

const recordDurationSelect = document.getElementById("recordDuration");
function syncRecordButtonLabel() {
  if (!recordDurationSelect) return;
  const ms = Number(recordDurationSelect.value) || 2000;
  const label = (ms / 1000).toFixed(ms % 1000 === 0 ? 0 : 1);
  recordBtn.textContent = `● Record Reference (${label}s)`;
}
if (recordDurationSelect) {
  syncRecordButtonLabel();
  recordDurationSelect.addEventListener("change", syncRecordButtonLabel);
}

recordBtn.addEventListener("click", async () => {
  recordBtn.disabled = true;
  const word = wordSelect.value;
  const meta = {
    right: document.getElementById("tagRight").checked,
    left: document.getElementById("tagLeft").checked,
    face: document.getElementById("tagFace").checked
  };
  const durationMs = recordDurationSelect ? Number(recordDurationSelect.value) || 2000 : 2000;
  await engine.recordReference(word, meta, durationMs);
  refreshRefList();
  recordBtn.disabled = false;
});

// --- Recognized Text box: clear + the two "listen" actions ------------------
document.getElementById("clearRecognizedBtn").addEventListener("click", () => {
  recognizedText.value = "";
});

const englishVoiceSelect = document.getElementById("englishVoiceSelect");
const speechRateSelect = document.getElementById("speechRateSelect");
const ENGLISH_VOICE_KEY = "signspeak_english_voice";
const SPEECH_RATE_KEY = "signspeak_speech_rate";

function readPrefWithMigration(newKey, legacyKey) {
  const cur = localStorage.getItem(newKey);
  if (cur !== null) return cur;
  const old = localStorage.getItem(legacyKey);
  if (old !== null) {
    localStorage.removeItem(legacyKey);
    try { localStorage.setItem(newKey, old); } catch { /* ignore quota */ }
  }
  return old;
}

function populateEnglishVoices() {
  if (!englishVoiceSelect) return;
  const savedChoice = readPrefWithMigration(ENGLISH_VOICE_KEY, "sixthsense_english_voice") || englishVoiceSelect.value || "locale:en-IN";
  englishVoiceSelect.innerHTML = "";

  const voices = getEnglishVoices();
  if (voices.length > 0) {
    const installedGroup = document.createElement("optgroup");
    installedGroup.label = "Installed Browser Voices";
    voices.forEach(v => {
      const opt = document.createElement("option");
      opt.value = `voice:${v.voiceURI}`;
      opt.textContent = `${v.name} (${v.lang})`;
      installedGroup.appendChild(opt);
    });
    englishVoiceSelect.appendChild(installedGroup);
  }

  const presetGroup = document.createElement("optgroup");
  presetGroup.label = "English Regional Accents";
  ENGLISH_LOCALE_PRESETS.forEach(p => {
    const opt = document.createElement("option");
    opt.value = `locale:${p.locale}`;
    opt.textContent = p.label;
    presetGroup.appendChild(opt);
  });
  englishVoiceSelect.appendChild(presetGroup);

  const hasSaved = [...englishVoiceSelect.options].some(o => o.value === savedChoice);
  if (hasSaved) {
    englishVoiceSelect.value = savedChoice;
  } else if (voices.length > 0) {
    englishVoiceSelect.selectedIndex = 0;
  }
}

if (englishVoiceSelect) {
  populateEnglishVoices();
  onVoicesChanged(populateEnglishVoices);
  englishVoiceSelect.addEventListener("change", () => {
    try { localStorage.setItem(ENGLISH_VOICE_KEY, englishVoiceSelect.value); } catch { /* ignore quota */ }
  });
}

if (speechRateSelect) {
  const savedRate = readPrefWithMigration(SPEECH_RATE_KEY, "sixthsense_speech_rate");
  if (savedRate) speechRateSelect.value = savedRate;
  speechRateSelect.addEventListener("change", () => {
    try { localStorage.setItem(SPEECH_RATE_KEY, speechRateSelect.value); } catch { /* ignore quota */ }
  });
}

function getEnglishSpeechOptions() {
  const selection = englishVoiceSelect?.value || "locale:en-IN";
  const rate = speechRateSelect ? Number(speechRateSelect.value) || 1 : 1;
  if (selection.startsWith("voice:")) {
    return { voiceURI: selection.slice("voice:".length), rate };
  }
  const locale = selection.startsWith("locale:") ? selection.slice("locale:".length) : "en-IN";
  return { localeOverride: locale, rate };
}

document.getElementById("listenOgBtn").addEventListener("click", () => {
  const opts = getEnglishSpeechOptions();
  speak(recognizedText.value.trim(), opts.localeOverride || "en-IN", "en", apiSettings, opts);
});

document.getElementById("listenTranslatedSignBtn").addEventListener("click", async () => {
  const text = recognizedText.value.trim();
  const status = document.getElementById("translateSignStatus");
  const translatedBox = document.getElementById("translatedTextBox");
  if (!text) { status.textContent = "Nothing to translate yet"; status.className = "status-line warn"; return; }
  const code = targetLangSign.value;
  const lang = LANGUAGES.find(l => l.code === code);
  status.textContent = "Translating…";
  status.className = "status-line";
  try {
    const { text: translated, engine: usedEngine } = await translateText(text, code, apiSettings);
    translatedBox.value = translated;
    status.textContent = `Translated via ${usedEngine}`;
    status.className = "status-line ok";
    const rate = speechRateSelect ? Number(speechRateSelect.value) || 1 : 1;
    await speak(translated, lang.ttsLocale, code, apiSettings, code === "en" ? getEnglishSpeechOptions() : { rate });
  } catch (err) {
    status.textContent = "Translation failed: " + err.message;
    status.className = "status-line warn";
  }
});

/* =============================================================================
   ENGLISH -> ISL TAB (speech/typed input, then reverse-translation playback)
   ============================================================================= */
const sentenceInput = document.getElementById("sentenceInput");
const micBtn = document.getElementById("micBtn");
const micStatus = document.getElementById("micStatus");

const recognizer = createSpeechRecognizer(
  (text) => { sentenceInput.value += text; },
  (err) => { micStatus.textContent = "Mic error: " + err; }
);
if (!isSTTSupported()) {
  micBtn.disabled = true;
  micStatus.textContent = "Speech recognition not supported — use Chrome or Edge";
}
micBtn.addEventListener("click", () => {
  if (!recognizer) return;
  if (recognizer.listening) {
    recognizer.stop();
    micBtn.textContent = "🎤 Speak";
    micBtn.classList.remove("rec");
    micStatus.textContent = "Mic idle";
  } else {
    recognizer.start();
    micBtn.textContent = "⏹ Stop";
    micBtn.classList.add("rec");
    micStatus.textContent = "Listening…";
  }
});

// --- Reverse playback --------------------------------------------------------
const playback = createPlaybackEngine({ canvasEl: document.getElementById("playbackStage") });
const wordBreakdown = document.getElementById("wordBreakdown");
const playbackStatus = document.getElementById("playbackStatus");

function tokenize(s) { return s.trim().toUpperCase().split(/\s+/).filter(Boolean); }

function renderBreakdown(tokens) {
  wordBreakdown.innerHTML = "";
  tokens.forEach(t => {
    const found = references[t] && references[t].length > 0;
    const chip = document.createElement("span");
    chip.className = "chip " + (found ? "ok" : "missing");
    chip.textContent = t + (found ? "" : " (untrained)");
    wordBreakdown.appendChild(chip);
  });
}
sentenceInput.addEventListener("input", () => renderBreakdown(tokenize(sentenceInput.value)));

document.getElementById("playBtn").addEventListener("click", async () => {
  const tokens = tokenize(sentenceInput.value);
  renderBreakdown(tokens);
  if (tokens.length === 0) return;
  await playback.playSentence(tokens, references, (word, meta) => {
    const parts = [];
    if (meta.right) parts.push("Right hand");
    if (meta.left) parts.push("Left hand");
    if (meta.face) parts.push("Face");
    playbackStatus.textContent = `${word} — showing ${parts.join(" + ")}`;
  });
  playbackStatus.textContent = "";
});

/* =============================================================================
   AI SENTENCE COMPOSER (Sentence Buffer + Gemini Gloss-to-Sentence + TTS)
   ============================================================================= */
const composerLiveDot = document.getElementById("composerLiveDot");
const composerLiveText = document.getElementById("composerLiveText");
const composerLiveConfBadge = document.getElementById("composerLiveConfBadge");
const bufferPhaseStatus = document.getElementById("bufferPhaseStatus");
const bufferWordCountBadge = document.getElementById("bufferWordCountBadge");
const markCompleteBtn = document.getElementById("markCompleteBtn");
const bufferConfidenceSelect = document.getElementById("bufferConfidenceSelect");
const bufferStabilitySelect = document.getElementById("bufferStabilitySelect");
const composerTargetLang = document.getElementById("composerTargetLang");
const glossEmptyState = document.getElementById("glossEmptyState");
const glossChipList = document.getElementById("glossChipList");
const manualGlossInput = document.getElementById("manualGlossInput");
const addManualGlossBtn = document.getElementById("addManualGlossBtn");
const composeSentenceBtn = document.getElementById("composeSentenceBtn");
const regenerateSentenceBtn = document.getElementById("regenerateSentenceBtn");
const clearComposerBtn = document.getElementById("clearComposerBtn");
const composerAiConfBadge = document.getElementById("composerAiConfBadge");
const composeStatus = document.getElementById("composeStatus");
const composerErrorBanner = document.getElementById("composerErrorBanner");
const composerClarificationBanner = document.getElementById("composerClarificationBanner");
const composerClarificationText = document.getElementById("composerClarificationText");
const composedSentencePlaceholder = document.getElementById("composedSentencePlaceholder");
const composedSentenceText = document.getElementById("composedSentenceText");
const composerExplanation = document.getElementById("composerExplanation");
const composerVerification = document.getElementById("composerVerification");
const composerOriginalGlosses = document.getElementById("composerOriginalGlosses");
const composeSpeakBtn = document.getElementById("composeSpeakBtn");
const composeStopSpeakBtn = document.getElementById("composeStopSpeakBtn");
const composeReplayBtn = document.getElementById("composeReplayBtn");
const composerHistoryWrap = document.getElementById("composerHistoryWrap");
const composerHistoryList = document.getElementById("composerHistoryList");
const clearHistoryBtn = document.getElementById("clearHistoryBtn");

const BUFFER_CONF_KEY = "signspeak_buffer_conf";
const BUFFER_STABILITY_KEY = "signspeak_buffer_stability";
const sentenceHistory = createSentenceHistory();

let isComposing = false;
let isComposerSpeaking = false;
let composeAbortController = null;
let lastComposedResult = null;

function formatConfLabel(level) {
  if (level === "high") return "High";
  if (level === "medium") return "Medium";
  return "Low";
}

function setBadgeStyle(el, level, text) {
  if (!el) return;
  el.classList.remove("conf-high", "conf-medium", "conf-low", "conf-idle");
  if (level === "high" || level === "medium" || level === "low") {
    el.classList.add(`conf-${level}`);
  } else {
    el.classList.add("conf-idle");
  }
  el.textContent = text;
}

function syncComposerActionStates(snapshot) {
  const count = snapshot.items.length;
  const hasGlosses = snapshot.glosses.length > 0;
  if (bufferWordCountBadge) {
    setBadgeStyle(
      bufferWordCountBadge,
      count > 0 ? "high" : "idle",
      `${count} ${count === 1 ? "word" : "words"}`
    );
  }
  if (composeSentenceBtn) {
    composeSentenceBtn.disabled = !hasGlosses || isComposing;
    composeSentenceBtn.textContent = isComposing ? "⏳ Generating…" : "✨ Generate Sentence";
    composeSentenceBtn.classList.toggle("btn-loading", isComposing);
  }
  if (regenerateSentenceBtn) {
    regenerateSentenceBtn.disabled = !hasGlosses || !lastComposedResult || isComposing;
  }
  if (markCompleteBtn) {
    markCompleteBtn.disabled = !hasGlosses || snapshot.manuallyCompleted || isComposing;
  }
  if (clearComposerBtn) {
    clearComposerBtn.disabled = (!hasGlosses && !lastComposedResult) || isComposing;
  }
  const hasSentence = Boolean(lastComposedResult && lastComposedResult.translatedSentence);
  if (composeSpeakBtn) composeSpeakBtn.disabled = !hasSentence;
  if (composeReplayBtn) composeReplayBtn.disabled = !hasSentence;
  if (composeStopSpeakBtn) composeStopSpeakBtn.disabled = !isComposerSpeaking;
}

function renderGlossChips(snapshot) {
  if (!glossChipList || !glossEmptyState) return;
  glossChipList.innerHTML = "";
  const items = snapshot.items;
  glossEmptyState.hidden = items.length > 0;

  items.forEach((item, index) => {
    const chip = document.createElement("div");
    chip.className = "gloss-chip";

    const dot = document.createElement("span");
    dot.className = `gloss-conf-dot ${item.confidence}`;
    const distInfo = typeof item.dist === "number" ? ` (distance ${item.dist.toFixed(2)})` : "";
    dot.title = `Recognition confidence: ${formatConfLabel(item.confidence)}${distInfo}`;
    chip.appendChild(dot);

    const labelBtn = document.createElement("button");
    labelBtn.type = "button";
    labelBtn.className = "gloss-label-btn";
    labelBtn.textContent = item.gloss;
    labelBtn.title = "Click to edit this gloss";
    labelBtn.addEventListener("click", () => {
      const input = document.createElement("input");
      input.type = "text";
      input.className = "gloss-inline-input";
      input.value = item.gloss;
      input.setAttribute("aria-label", `Edit gloss ${item.gloss}`);

      let committed = false;
      const commit = () => {
        if (committed) return;
        committed = true;
        sentenceBuffer.updateGloss(item.id, input.value);
      };
      const cancel = () => {
        if (committed) return;
        committed = true;
        renderSentenceBuffer(sentenceBuffer.getSnapshot());
      };

      input.addEventListener("keydown", (ev) => {
        if (ev.key === "Enter") {
          ev.preventDefault();
          commit();
        } else if (ev.key === "Escape") {
          ev.preventDefault();
          cancel();
        }
      });
      input.addEventListener("blur", commit);
      chip.replaceChild(input, labelBtn);
      input.focus();
      input.select();
    });
    chip.appendChild(labelBtn);

    if (item.source !== "recognized") {
      const src = document.createElement("span");
      src.className = "gloss-source-tag";
      src.textContent = item.source === "manual" ? "Manual" : "Edited";
      chip.appendChild(src);
    }

    if (index > 0) {
      const leftBtn = document.createElement("button");
      leftBtn.type = "button";
      leftBtn.className = "gloss-chip-btn";
      leftBtn.textContent = "←";
      leftBtn.title = "Move left";
      leftBtn.setAttribute("aria-label", `Move ${item.gloss} left`);
      leftBtn.addEventListener("click", () => sentenceBuffer.moveItem(item.id, -1));
      chip.appendChild(leftBtn);
    }

    if (index < items.length - 1) {
      const rightBtn = document.createElement("button");
      rightBtn.type = "button";
      rightBtn.className = "gloss-chip-btn";
      rightBtn.textContent = "→";
      rightBtn.title = "Move right";
      rightBtn.setAttribute("aria-label", `Move ${item.gloss} right`);
      rightBtn.addEventListener("click", () => sentenceBuffer.moveItem(item.id, 1));
      chip.appendChild(rightBtn);
    }

    const removeBtn = document.createElement("button");
    removeBtn.type = "button";
    removeBtn.className = "gloss-chip-btn remove";
    removeBtn.textContent = "×";
    removeBtn.title = `Remove ${item.gloss}`;
    removeBtn.setAttribute("aria-label", `Remove ${item.gloss}`);
    removeBtn.addEventListener("click", () => sentenceBuffer.removeItem(item.id));
    chip.appendChild(removeBtn);

    glossChipList.appendChild(chip);
  });
}

function renderLiveIndicator(snapshot) {
  if (!composerLiveDot || !composerLiveText || !composerLiveConfBadge) return;
  const live = snapshot.liveCandidate;
  composerLiveDot.classList.remove("active", "paused");

  if (!engine.isMatching) {
    composerLiveText.textContent = "Live sign: —";
    setBadgeStyle(composerLiveConfBadge, "idle", snapshot.phase === "paused" ? "Paused" : "Idle");
    if (snapshot.phase === "paused") composerLiveDot.classList.add("paused");
    return;
  }

  if (!live) {
    if (snapshot.phase === "paused") {
      composerLiveDot.classList.add("paused");
      composerLiveText.textContent = "Paused between signs — ready for next sign";
      setBadgeStyle(composerLiveConfBadge, "idle", "Paused");
    } else {
      composerLiveDot.classList.add("active");
      composerLiveText.textContent = "Listening for sign…";
      setBadgeStyle(composerLiveConfBadge, "idle", "Scanning");
    }
    return;
  }

  composerLiveDot.classList.add("active");
  const confWord = formatConfLabel(live.confidence);
  if (live.status === "stabilizing") {
    composerLiveText.textContent = `Detecting: ${live.word} (${live.progress}/${live.required})`;
    setBadgeStyle(composerLiveConfBadge, live.confidence, `${confWord} conf`);
  } else if (live.status === "held-duplicate") {
    composerLiveText.textContent = `Holding: ${live.word} (pause briefly to repeat)`;
    setBadgeStyle(composerLiveConfBadge, live.confidence, `${confWord} conf`);
  } else if (live.status === "below-threshold") {
    composerLiveText.textContent = `Weak match ignored: ${live.word}`;
    setBadgeStyle(composerLiveConfBadge, "low", "Below threshold");
  } else if (live.status === "unconfirmed") {
    composerLiveText.textContent = `Candidate: ${live.word} (unconfirmed)`;
    setBadgeStyle(composerLiveConfBadge, live.confidence, `${confWord} conf`);
  } else {
    composerLiveText.textContent = `Buffered: ${live.word}`;
    setBadgeStyle(composerLiveConfBadge, live.confidence, `${confWord} conf`);
  }
}

function renderPhaseStatus(snapshot) {
  if (!bufferPhaseStatus) return;
  const count = snapshot.items.length;
  bufferPhaseStatus.className = "status-line";
  if (snapshot.phase === "ready") {
    bufferPhaseStatus.textContent = `Sequence ready (${count} gloss${count === 1 ? "" : "es"}) — click Generate Sentence`;
    bufferPhaseStatus.classList.add("ok");
  } else if (snapshot.phase === "paused") {
    bufferPhaseStatus.textContent = `Paused between signs (${count} buffered) — keep signing or click Generate Sentence`;
    bufferPhaseStatus.classList.add("warn");
  } else if (snapshot.phase === "collecting") {
    bufferPhaseStatus.textContent = `Collecting signs (${count} buffered) — pauses are kept until you generate`;
  } else if (snapshot.phase === "detecting") {
    bufferPhaseStatus.textContent = "Stabilizing incoming sign prediction…";
  } else {
    bufferPhaseStatus.textContent = "Buffer idle — sign in front of camera or add glosses below";
  }
}

function renderSentenceBuffer(snapshot) {
  renderLiveIndicator(snapshot);
  renderPhaseStatus(snapshot);
  renderGlossChips(snapshot);
  syncComposerActionStates(snapshot);
}

const savedBufferConf = localStorage.getItem(BUFFER_CONF_KEY) || "balanced";
const savedBufferStability = Number(localStorage.getItem(BUFFER_STABILITY_KEY)) || 1;
if (bufferConfidenceSelect) bufferConfidenceSelect.value = savedBufferConf;
if (bufferStabilitySelect) bufferStabilitySelect.value = String(savedBufferStability);

sentenceBuffer = createSentenceBuffer({
  confidencePreset: savedBufferConf,
  stabilityCount: savedBufferStability,
  onChange: renderSentenceBuffer
});

function renderComposerHistory() {
  if (!composerHistoryWrap || !composerHistoryList) return;
  const entries = sentenceHistory.list();
  composerHistoryWrap.hidden = entries.length === 0;
  composerHistoryList.innerHTML = "";
  entries.forEach((entry) => {
    const row = document.createElement("div");
    row.className = "composer-history-item";

    const copy = document.createElement("div");
    copy.className = "composer-history-copy";

    const sent = document.createElement("div");
    sent.className = "composer-history-sentence";
    sent.textContent = entry.translatedSentence;

    const glosses = document.createElement("div");
    glosses.className = "composer-history-glosses";
    glosses.textContent = (entry.originalGlosses || []).join(" → ");

    copy.append(sent, glosses);

    const speakBtn = document.createElement("button");
    speakBtn.type = "button";
    speakBtn.className = "ghost btn-sm";
    speakBtn.textContent = "🔊";
    speakBtn.title = "Listen to saved sentence";
    speakBtn.addEventListener("click", () => {
      speakSentenceText(entry.translatedSentence, entry.targetLanguage || "en");
    });

    row.append(copy, speakBtn);
    composerHistoryList.appendChild(row);
  });
}

function clearComposerOutputDisplay() {
  lastComposedResult = null;
  if (composerErrorBanner) {
    composerErrorBanner.hidden = true;
    composerErrorBanner.textContent = "";
  }
  if (composerClarificationBanner) composerClarificationBanner.hidden = true;
  if (composerClarificationText) composerClarificationText.textContent = "";
  if (composedSentencePlaceholder) composedSentencePlaceholder.hidden = false;
  if (composedSentenceText) {
    composedSentenceText.hidden = true;
    composedSentenceText.textContent = "";
  }
  if (composerExplanation) {
    composerExplanation.hidden = true;
    composerExplanation.textContent = "";
  }
  if (composerVerification) composerVerification.hidden = true;
  if (composerOriginalGlosses) composerOriginalGlosses.textContent = "";
  if (composerAiConfBadge) composerAiConfBadge.hidden = true;
  if (composeStatus) {
    composeStatus.textContent = "";
    composeStatus.className = "status-line";
  }
}

function renderCompositionResult(result) {
  lastComposedResult = result;
  if (composerErrorBanner) {
    composerErrorBanner.hidden = true;
    composerErrorBanner.textContent = "";
  }
  if (composedSentencePlaceholder) composedSentencePlaceholder.hidden = true;
  if (composedSentenceText) {
    composedSentenceText.textContent = result.translatedSentence || "(No sentence generated)";
    composedSentenceText.hidden = false;
  }
  if (composerAiConfBadge) {
    composerAiConfBadge.hidden = false;
    setBadgeStyle(
      composerAiConfBadge,
      result.confidence,
      `Confidence: ${formatConfLabel(result.confidence)}`
    );
  }
  if (composerClarificationBanner && composerClarificationText) {
    if (result.needsClarification) {
      composerClarificationText.textContent = result.explanation || "Sequence appears incomplete or ambiguous — verify or edit glosses before speaking.";
      composerClarificationBanner.hidden = false;
    } else {
      composerClarificationBanner.hidden = true;
    }
  }
  if (composerExplanation) {
    if (result.explanation && !result.needsClarification) {
      composerExplanation.textContent = result.explanation;
      composerExplanation.hidden = false;
    } else {
      composerExplanation.hidden = true;
    }
  }
  if (composerVerification && composerOriginalGlosses) {
    composerOriginalGlosses.textContent = (result.originalGlosses || []).join(" → ");
    composerVerification.hidden = false;
  }
  if (composeStatus) {
    composeStatus.textContent = "Sentence ready";
    composeStatus.className = "status-line ok";
  }
  renderComposerHistory();
  syncComposerActionStates(sentenceBuffer.getSnapshot());
}

async function runSentenceComposition() {
  const snapshot = sentenceBuffer.getSnapshot();
  if (snapshot.glosses.length === 0) return;

  if (composeAbortController) {
    composeAbortController.abort();
  }
  composeAbortController = new AbortController();

  isComposing = true;
  if (composerErrorBanner) {
    composerErrorBanner.hidden = true;
    composerErrorBanner.textContent = "";
  }
  if (composeStatus) {
    composeStatus.textContent = "Composing with Gemini…";
    composeStatus.className = "status-line";
  }
  syncComposerActionStates(snapshot);

  try {
    const targetLanguage = composerTargetLang ? composerTargetLang.value : "en";
    const recognitionConfidence = snapshot.items.map((it) => it.confidence);
    const result = await composeSentence({
      glosses: snapshot.glosses,
      targetLanguage,
      context: { recognitionConfidence },
      signal: composeAbortController.signal
    });
    sentenceHistory.add(result);
    renderCompositionResult(result);
  } catch (err) {
    if (err?.name === "AbortError") return;
    if (composerErrorBanner) {
      composerErrorBanner.textContent = err?.message || "Failed to generate sentence. Your recognized glosses are preserved.";
      composerErrorBanner.hidden = false;
    }
    if (composeStatus) {
      composeStatus.textContent = "Generation failed";
      composeStatus.className = "status-line warn";
    }
  } finally {
    isComposing = false;
    composeAbortController = null;
    syncComposerActionStates(sentenceBuffer.getSnapshot());
  }
}

async function speakSentenceText(text, langCode = "en") {
  if (!text) return;
  const lang = LANGUAGES.find((l) => l.code === langCode) || LANGUAGES[0];
  const rate = speechRateSelect ? Number(speechRateSelect.value) || 1 : 1;
  const speechOpts = langCode === "en" ? { ...getEnglishSpeechOptions() } : { rate };

  isComposerSpeaking = true;
  syncComposerActionStates(sentenceBuffer.getSnapshot());

  await speak(text, lang.ttsLocale, langCode, apiSettings, {
    ...speechOpts,
    onStart: () => {
      isComposerSpeaking = true;
      if (composeStatus) {
        composeStatus.textContent = "Speaking…";
        composeStatus.className = "status-line ok";
      }
      syncComposerActionStates(sentenceBuffer.getSnapshot());
    },
    onEnd: () => {
      isComposerSpeaking = false;
      if (composeStatus && composeStatus.textContent === "Speaking…") {
        composeStatus.textContent = "Sentence ready";
      }
      syncComposerActionStates(sentenceBuffer.getSnapshot());
    },
    onError: (err) => {
      isComposerSpeaking = false;
      if (composeStatus) {
        composeStatus.textContent = err?.message || "Speech playback failed";
        composeStatus.className = "status-line warn";
      }
      syncComposerActionStates(sentenceBuffer.getSnapshot());
    }
  });
}

if (bufferConfidenceSelect) {
  bufferConfidenceSelect.addEventListener("change", () => {
    const val = bufferConfidenceSelect.value;
    try { localStorage.setItem(BUFFER_CONF_KEY, val); } catch { /* ignore */ }
    sentenceBuffer.setConfig({ confidencePreset: val });
  });
}

if (bufferStabilitySelect) {
  bufferStabilitySelect.addEventListener("change", () => {
    const val = Number(bufferStabilitySelect.value) || 1;
    try { localStorage.setItem(BUFFER_STABILITY_KEY, String(val)); } catch { /* ignore quota */ }
    sentenceBuffer.setConfig({ stabilityCount: val });
  });
}

if (addManualGlossBtn && manualGlossInput) {
  const handleManualAdd = () => {
    const added = sentenceBuffer.addManualGloss(manualGlossInput.value);
    if (added.length > 0) manualGlossInput.value = "";
  };
  addManualGlossBtn.addEventListener("click", handleManualAdd);
  manualGlossInput.addEventListener("keydown", (ev) => {
    if (ev.key === "Enter") {
      ev.preventDefault();
      handleManualAdd();
    }
  });
}

if (markCompleteBtn) {
  markCompleteBtn.addEventListener("click", () => sentenceBuffer.markSentenceComplete());
}

if (composeSentenceBtn) {
  composeSentenceBtn.addEventListener("click", runSentenceComposition);
}

if (regenerateSentenceBtn) {
  regenerateSentenceBtn.addEventListener("click", runSentenceComposition);
}

if (clearComposerBtn) {
  clearComposerBtn.addEventListener("click", () => {
    stopSpeaking();
    isComposerSpeaking = false;
    if (composeAbortController) composeAbortController.abort();
    sentenceBuffer.clear();
    clearComposerOutputDisplay();
    syncComposerActionStates(sentenceBuffer.getSnapshot());
  });
}

if (composeSpeakBtn) {
  composeSpeakBtn.addEventListener("click", () => {
    if (!lastComposedResult?.translatedSentence) return;
    speakSentenceText(lastComposedResult.translatedSentence, lastComposedResult.targetLanguage || "en");
  });
}

if (composeReplayBtn) {
  composeReplayBtn.addEventListener("click", () => {
    if (!lastComposedResult?.translatedSentence) return;
    speakSentenceText(lastComposedResult.translatedSentence, lastComposedResult.targetLanguage || "en");
  });
}

if (composeStopSpeakBtn) {
  composeStopSpeakBtn.addEventListener("click", () => {
    stopSpeaking();
    isComposerSpeaking = false;
    if (composeStatus) {
      composeStatus.textContent = lastComposedResult ? "Speech stopped" : "";
      composeStatus.className = "status-line";
    }
    syncComposerActionStates(sentenceBuffer.getSnapshot());
  });
}

if (clearHistoryBtn) {
  clearHistoryBtn.addEventListener("click", () => {
    sentenceHistory.clear();
    renderComposerHistory();
  });
}

renderSentenceBuffer(sentenceBuffer.getSnapshot());
renderComposerHistory();

