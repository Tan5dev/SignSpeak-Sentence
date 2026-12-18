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
  loadVocabOverrides, saveVocabOverrides, computeEffectiveVocab,
  isValidRefStore
} from "./storage.js";
import { createRecognitionEngine } from "./recognition.js";
import { translateText } from "./translate.js";
import {
  createSpeechRecognizer, isSTTSupported, speak, stopSpeaking,
  ENGLISH_LOCALE_PRESETS, getEnglishVoices, onVoicesChanged
} from "./speech.js";
import { createPlaybackEngine } from "./playback.js";
import { composeSentence } from "./sentence-composer.js";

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
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && drawer.classList.contains("open")) {
    closeDrawer();
  }
});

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
const trainingDataStatus = document.getElementById("trainingDataStatus");
let trainingStatusTimer = null;

function setTrainingDataStatus(message, kind = "") {
  if (!trainingDataStatus) return;
  trainingDataStatus.textContent = message;
  trainingDataStatus.className = "status-line training-data-status" + (kind ? " " + kind : "");
  if (trainingStatusTimer) clearTimeout(trainingStatusTimer);
  if (message) {
    trainingStatusTimer = setTimeout(() => {
      trainingDataStatus.textContent = "";
      trainingDataStatus.className = "status-line training-data-status";
    }, 6000);
  }
}

function summarizeReferences(refs) {
  const words = Object.keys(refs || {}).filter(w => Array.isArray(refs[w]) && refs[w].length > 0);
  const takeCount = words.reduce((sum, w) => sum + refs[w].length, 0);
  return { wordCount: words.length, takeCount };
}

function normalizeImportedStore(raw) {
  let candidate = raw;
  if (candidate && typeof candidate === "object" && !Array.isArray(candidate) && candidate.references && typeof candidate.references === "object") {
    candidate = candidate.references;
  }
  if (!isValidRefStore(candidate)) {
    throw new Error("Invalid training data format — expected a SignSpeak JSON export.");
  }
  const normalized = {};
  for (const [rawWord, takes] of Object.entries(candidate)) {
    const word = String(rawWord || "").trim().toUpperCase();
    if (!word || !Array.isArray(takes) || takes.length === 0) continue;
    normalized[word] = takes;
  }
  if (Object.keys(normalized).length === 0) {
    throw new Error("The imported JSON contains no recorded signs.");
  }
  return normalized;
}

function syncImportedVocab(importedRefs) {
  let changed = false;
  for (const word of Object.keys(importedRefs)) {
    if (vocabOverrides.removed.includes(word)) {
      vocabOverrides.removed = vocabOverrides.removed.filter(w => w !== word);
      changed = true;
    }
    if (!effectiveVocab.includes(word) && !vocabOverrides.added.includes(word)) {
      vocabOverrides.added.push(word);
      changed = true;
    }
  }
  if (changed) {
    saveVocabOverrides(vocabOverrides);
    effectiveVocab = computeEffectiveVocab(vocabOverrides);
    rebuildWordSelect();
  }
}

async function applyImportedJsonText(rawText, sourceLabel) {
  let parsed;
  try {
    parsed = JSON.parse(String(rawText || ""));
  } catch {
    throw new Error(`Could not parse JSON from ${sourceLabel}.`);
  }
  const normalized = normalizeImportedStore(parsed);
  references = normalized;
  await saveReferences(references);
  syncImportedVocab(references);
  refreshRefList();
  if (typeof renderBreakdown === "function" && sentenceInput) {
    renderBreakdown(tokenize(sentenceInput.value));
  }
  const { wordCount, takeCount } = summarizeReferences(references);
  setTrainingDataStatus(`Imported ${wordCount} word(s) (${takeCount} take(s)) from ${sourceLabel}.`, "ok");
}

document.getElementById("exportBtn").addEventListener("click", () => {
  try {
    const { wordCount, takeCount } = summarizeReferences(references);
    const json = JSON.stringify(references);
    const blob = new Blob([json], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = "signspeak_india_references.json";
    a.rel = "noopener";
    a.style.display = "none";
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10000);
    setTrainingDataStatus(
      wordCount > 0
        ? `Exported ${wordCount} word(s) (${takeCount} take(s)) to signspeak_india_references.json.`
        : "Exported empty references file (nothing recorded yet).",
      wordCount > 0 ? "ok" : "warn"
    );
  } catch (err) {
    setTrainingDataStatus("Export failed: " + (err?.message || "Unknown error"), "warn");
  }
});

const copyExportBtn = document.getElementById("copyExportBtn");
if (copyExportBtn) {
  copyExportBtn.addEventListener("click", async () => {
    try {
      const json = JSON.stringify(references);
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(json);
      } else {
        const tmp = document.createElement("textarea");
        tmp.value = json;
        tmp.setAttribute("readonly", "");
        tmp.style.position = "fixed";
        tmp.style.opacity = "0";
        document.body.appendChild(tmp);
        tmp.select();
        const ok = document.execCommand("copy");
        tmp.remove();
        if (!ok) throw new Error("Clipboard access denied");
      }
      const { wordCount, takeCount } = summarizeReferences(references);
      setTrainingDataStatus(`Copied JSON (${wordCount} word(s), ${takeCount} take(s)) to clipboard.`, "ok");
    } catch {
      setTrainingDataStatus("Clipboard blocked by browser — use Export JSON instead.", "warn");
    }
  });
}

const importInputEl = document.getElementById("importInput");
importInputEl.addEventListener("change", async (e) => {
  const file = e.target.files?.[0];
  if (!file) return;
  try {
    const text = await file.text();
    await applyImportedJsonText(text, file.name);
  } catch (err) {
    setTrainingDataStatus("Import failed: " + (err?.message || "Invalid file"), "warn");
  } finally {
    // Reset input value so re-importing the same file triggers change again.
    e.target.value = "";
  }
});

const pasteImportBtn = document.getElementById("pasteImportBtn");
const pasteImportInput = document.getElementById("pasteImportInput");
if (pasteImportBtn && pasteImportInput) {
  pasteImportBtn.addEventListener("click", async () => {
    const raw = pasteImportInput.value.trim();
    if (!raw) {
      setTrainingDataStatus("Paste exported JSON first before importing.", "warn");
      return;
    }
    try {
      await applyImportedJsonText(raw, "pasted JSON");
      pasteImportInput.value = "";
    } catch (err) {
      setTrainingDataStatus("Import failed: " + (err?.message || "Invalid JSON"), "warn");
    }
  });
}

const clearAllBtn = document.getElementById("clearAllBtn");
let clearAllArmTimer = null;
clearAllBtn.addEventListener("click", async () => {
  if (clearAllBtn.dataset.armed !== "true") {
    clearAllBtn.dataset.armed = "true";
    clearAllBtn.textContent = "Click again to delete all";
    setTrainingDataStatus("Click again within 4s to delete all recorded signs.", "warn");
    if (clearAllArmTimer) clearTimeout(clearAllArmTimer);
    clearAllArmTimer = setTimeout(() => {
      clearAllBtn.dataset.armed = "false";
      clearAllBtn.textContent = "Clear all references";
    }, 4000);
    return;
  }
  if (clearAllArmTimer) clearTimeout(clearAllArmTimer);
  clearAllBtn.dataset.armed = "false";
  clearAllBtn.textContent = "Clear all references";
  references = {};
  await saveReferences(references);
  refreshRefList();
  if (typeof renderBreakdown === "function" && sentenceInput) {
    renderBreakdown(tokenize(sentenceInput.value));
  }
  setTrainingDataStatus("Cleared all recorded references.", "warn");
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
const newWordInputEl = document.getElementById("newWordInput");
function addCustomWord() {
  const word = newWordInputEl.value.trim().toUpperCase();
  if (!word) return;
  if (effectiveVocab.includes(word)) {
    newWordInputEl.value = "";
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
  newWordInputEl.value = "";
}
document.getElementById("addWordBtn").addEventListener("click", addCustomWord);
if (newWordInputEl) {
  newWordInputEl.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      addCustomWord();
    }
  });
}

// --- Remove the currently-selected word -------------------------------------
// Note: this only removes the word from the SELECTABLE list. Any references
// already recorded under that exact word string are left untouched in
// storage — re-adding the same word later makes them reappear, which is a
// deliberate safety net against an accidental removal.
const removeWordBtn = document.getElementById("removeWordBtn");
let removeWordArmTimer = null;
function resetRemoveWordArm() {
  if (removeWordArmTimer) clearTimeout(removeWordArmTimer);
  removeWordBtn.dataset.armed = "false";
  removeWordBtn.textContent = "Remove word";
}
wordSelect.addEventListener("change", resetRemoveWordArm);
removeWordBtn.addEventListener("click", () => {
  const word = wordSelect.value;
  if (!word) return;
  if (removeWordBtn.dataset.armed !== "true") {
    removeWordBtn.dataset.armed = "true";
    removeWordBtn.textContent = "Confirm remove?";
    if (removeWordArmTimer) clearTimeout(removeWordArmTimer);
    removeWordArmTimer = setTimeout(resetRemoveWordArm, 4000);
    return;
  }
  resetRemoveWordArm();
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
    const wordSpan = document.createElement("span");
    wordSpan.className = "word-name";
    wordSpan.textContent = w;
    const tagSpan = document.createElement("span");
    tagSpan.className = "tag-info";
    tagSpan.textContent = ` ${tagLabel(takes[takes.length - 1].meta)} · ${takes.length} take(s)`;
    left.append(wordSpan, tagSpan);

    const btnGroup = document.createElement("div");
    btnGroup.className = "btn-group";
    const undoBtn = document.createElement("button");
    undoBtn.type = "button";
    undoBtn.textContent = "Undo last";
    undoBtn.addEventListener("click", () => { engine.undoLast(w); });
    const clearBtn = document.createElement("button");
    clearBtn.type = "button";
    clearBtn.textContent = "Clear";
    clearBtn.className = "danger";
    let clearWordTimer = null;
    clearBtn.addEventListener("click", () => {
      if (clearBtn.dataset.armed !== "true") {
        clearBtn.dataset.armed = "true";
        clearBtn.textContent = "Confirm?";
        if (clearWordTimer) clearTimeout(clearWordTimer);
        clearWordTimer = setTimeout(() => {
          clearBtn.dataset.armed = "false";
          clearBtn.textContent = "Clear";
        }, 3500);
        return;
      }
      if (clearWordTimer) clearTimeout(clearWordTimer);
      engine.clearWord(w);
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

const engine = createRecognitionEngine({
  videoEl: document.getElementById("video"),
  canvasEl: document.getElementById("overlay"),
  getReferences: () => references,
  onReferencesChange: (refs) => {
    references = refs;
    saveReferences(references);
    refreshRefList();
    if (typeof renderBreakdown === "function" && sentenceInput) {
      renderBreakdown(tokenize(sentenceInput.value));
    }
  },
  onStatus: (text, kind) => { camStatus.textContent = text; camStatus.className = "status-line " + (kind || ""); },
  onMatch: (word, _dist, details) => {
    if (details === null || !word) {
      lastRecognizedWord = null;
      liveSignLabel.textContent = "Currently signing: —";
      liveSignLabel.className = "status-line";
      return;
    }

    if (word === lastRecognizedWord) return;
    lastRecognizedWord = word;
    liveSignLabel.textContent = "Currently signing: " + word;
    liveSignLabel.className = "status-line ok";
    recognizedText.value += word + " ";
    syncRecognizedComposerUi();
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

// --- Recognized Text box: clear + listen actions -------------------------
document.getElementById("clearRecognizedBtn").addEventListener("click", () => {
  stopSpeaking();
  isComposerSpeaking = false;
  if (composeAbortController) composeAbortController.abort();
  recognizedText.value = "";
  lastRecognizedWord = null;
  clearComposerOutputDisplay();
  syncRecognizedComposerUi();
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

function getActiveEnglishOutputText() {
  const currentGlossString = getRecognizedGlosses().join(" ");
  if (lastComposedResult?.translatedSentence && lastComposedInputText === currentGlossString) {
    return lastComposedResult.translatedSentence.trim();
  }
  return recognizedText.value.trim();
}

document.getElementById("listenOgBtn").addEventListener("click", () => {
  const text = getActiveEnglishOutputText();
  if (!text) return;
  const opts = getEnglishSpeechOptions();
  speak(text, opts.localeOverride || "en-IN", "en", apiSettings, opts);
});

document.getElementById("listenTranslatedSignBtn").addEventListener("click", async () => {
  const text = getActiveEnglishOutputText();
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
  if (tokens.length === 0) {
    playbackStatus.textContent = "Type or speak a word first (e.g. HELLO HELP)";
    playbackStatus.className = "status-line warn";
    return;
  }
  const playable = tokens.filter(t => references[t] && references[t].length > 0);
  if (playable.length === 0) {
    playbackStatus.textContent = "No saved signs for those words yet — try HELLO or HELP, or record them in Settings.";
    playbackStatus.className = "status-line warn";
    return;
  }
  playbackStatus.className = "status-line ok";
  await playback.playSentence(tokens, references, (word, meta) => {
    const parts = [];
    if (meta.right) parts.push("Right hand");
    if (meta.left) parts.push("Left hand");
    if (meta.face) parts.push("Face");
    playbackStatus.textContent = `${word} — showing ${parts.join(" + ")}`;
  });
  playbackStatus.textContent = "";
  playbackStatus.className = "status-line";
});

/* =============================================================================
   SENTENCE COMPOSER (Integrated into Recognized Output + Gemini + TTS)
   ============================================================================= */
const recognizedWordCountBadge = document.getElementById("recognizedWordCountBadge");
const composeSentenceBtn = document.getElementById("composeSentenceBtn");
const regenerateSentenceBtn = document.getElementById("regenerateSentenceBtn");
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

let isComposing = false;
let isComposerSpeaking = false;
let composeAbortController = null;
let lastComposedResult = null;
let lastComposedInputText = "";

function getRecognizedGlosses() {
  return (recognizedText?.value || "")
    .trim()
    .toUpperCase()
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 40);
}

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

function syncRecognizedComposerUi() {
  const glosses = getRecognizedGlosses();
  const count = glosses.length;
  const hasGlosses = count > 0;

  if (recognizedWordCountBadge) {
    setBadgeStyle(
      recognizedWordCountBadge,
      hasGlosses ? "high" : "idle",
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
  const hasSentence = Boolean(lastComposedResult && lastComposedResult.translatedSentence);
  if (composeSpeakBtn) composeSpeakBtn.disabled = !hasSentence;
  if (composeStopSpeakBtn) composeStopSpeakBtn.disabled = !isComposerSpeaking;
}

function clearComposerOutputDisplay() {
  lastComposedResult = null;
  lastComposedInputText = "";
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

function renderCompositionResult(result, inputGlosses = []) {
  lastComposedResult = result;
  lastComposedInputText = inputGlosses.join(" ");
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
      composerClarificationText.textContent = result.explanation || "Sequence appears incomplete or ambiguous — verify or edit recognized words before speaking.";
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
  syncRecognizedComposerUi();
}

async function runSentenceComposition() {
  const glosses = getRecognizedGlosses();
  if (glosses.length === 0) return;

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
  syncRecognizedComposerUi();

  try {
    const result = await composeSentence({
      glosses,
      targetLanguage: "en",
      signal: composeAbortController.signal
    });
    renderCompositionResult(result, glosses);
  } catch (err) {
    if (err?.name === "AbortError") return;
    if (composerErrorBanner) {
      composerErrorBanner.textContent = err?.message || "Failed to generate sentence. Your recognized text above is preserved.";
      composerErrorBanner.hidden = false;
    }
    if (composeStatus) {
      composeStatus.textContent = "Generation failed";
      composeStatus.className = "status-line warn";
    }
  } finally {
    isComposing = false;
    composeAbortController = null;
    syncRecognizedComposerUi();
  }
}

async function speakSentenceText(text, langCode = "en") {
  if (!text) return;
  const lang = LANGUAGES.find((l) => l.code === langCode) || LANGUAGES[0];
  const rate = speechRateSelect ? Number(speechRateSelect.value) || 1 : 1;
  const speechOpts = langCode === "en" ? { ...getEnglishSpeechOptions() } : { rate };

  isComposerSpeaking = true;
  syncRecognizedComposerUi();

  await speak(text, lang.ttsLocale, langCode, apiSettings, {
    ...speechOpts,
    onStart: () => {
      isComposerSpeaking = true;
      if (composeStatus) {
        composeStatus.textContent = "Speaking…";
        composeStatus.className = "status-line ok";
      }
      syncRecognizedComposerUi();
    },
    onEnd: () => {
      isComposerSpeaking = false;
      if (composeStatus && composeStatus.textContent === "Speaking…") {
        composeStatus.textContent = "Sentence ready";
      }
      syncRecognizedComposerUi();
    },
    onError: (err) => {
      isComposerSpeaking = false;
      if (composeStatus) {
        composeStatus.textContent = err?.message || "Speech playback failed";
        composeStatus.className = "status-line warn";
      }
      syncRecognizedComposerUi();
    }
  });
}

if (recognizedText) {
  recognizedText.addEventListener("input", syncRecognizedComposerUi);
}

if (composeSentenceBtn) {
  composeSentenceBtn.addEventListener("click", runSentenceComposition);
}

if (regenerateSentenceBtn) {
  regenerateSentenceBtn.addEventListener("click", runSentenceComposition);
}

if (composeSpeakBtn) {
  composeSpeakBtn.addEventListener("click", () => {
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
    syncRecognizedComposerUi();
  });
}

syncRecognizedComposerUi();


