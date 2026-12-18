// =============================================================================
// storage.js
// -----------------------------------------------------------------------------
// Every piece of persistent state the app needs, in one place:
//   1. Recorded sign references   (what the recognition/playback engines use)
//   2. Preset/bundled reference data (so a fresh browser isn't empty on load)
//   3. Vocabulary overrides        (user-added/removed words on top of config.js)
//   4. API settings                (optional Bhashini credentials)
//
// Nothing here talks to a server except the one-time fetch of the bundled
// preset JSON file, which ships inside this same repo — no external network
// call, no tracking, nothing leaves the browser except deliberate,
// user-configured translation/speech API calls made elsewhere in the app.
// =============================================================================

import { LEGACY_STORAGE_KEYS, STORAGE_KEYS, VOCAB as BASE_VOCAB } from "./config.js";

function readWithMigration(newKey, legacyKey) {
  try {
    const current = localStorage.getItem(newKey);
    if (current !== null) return current;
    const legacy = legacyKey ? localStorage.getItem(legacyKey) : null;
    if (legacy !== null) {
      // Remove legacy key first so copying never doubles storage usage against quota.
      localStorage.removeItem(legacyKey);
      try {
        localStorage.setItem(newKey, legacy);
      } catch (err) {
        console.warn("Unable to write migrated preference to localStorage:", err);
      }
      return legacy;
    }
  } catch (err) {
    console.warn("localStorage read failed:", err);
  }
  return null;
}

/* =============================================================================
   IndexedDB helper (handles multi-MB reference datasets without hitting
   localStorage's ~5MB QuotaExceededError limit)
   ============================================================================= */

const IDB_NAME = "signspeak_india_db";
const IDB_STORE = "keyval";

function openDb() {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === "undefined") {
      reject(new Error("IndexedDB unavailable"));
      return;
    }
    const req = indexedDB.open(IDB_NAME, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(IDB_STORE)) {
        db.createObjectStore(IDB_STORE);
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error("IndexedDB open failed"));
  });
}

async function idbGet(key) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(IDB_STORE, "readonly");
    const req = tx.objectStore(IDB_STORE).get(key);
    req.onsuccess = () => resolve(req.result ?? null);
    req.onerror = () => reject(req.error);
  });
}

async function idbSet(key, value) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(IDB_STORE, "readwrite");
    tx.objectStore(IDB_STORE).put(value, key);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

function clearLegacyRefLocalStorage() {
  try {
    localStorage.removeItem(STORAGE_KEYS.references);
    localStorage.removeItem(LEGACY_STORAGE_KEYS.references);
  } catch { /* ignore */ }
}

/* =============================================================================
   1. References (recorded sign templates)
   ============================================================================= */

// A reference store looks like: { WORD: [ {meta, frames}, {meta, frames}, ... ] }
// This guard exists because the on-disk *shape* of that data has changed a
// few times during development (e.g. adding per-part tagging) — rather than
// crash on an old/foreign shape, we detect it and reset cleanly.
export function isValidRefStore(refs) {
  if (!refs || typeof refs !== "object" || Array.isArray(refs)) return false;
  for (const word in refs) {
    const takes = refs[word];
    if (!Array.isArray(takes)) return false;
    for (const t of takes) {
      if (!t || typeof t !== "object" || !t.meta || !Array.isArray(t.frames)) return false;
    }
  }
  return true;
}

export async function loadReferences() {
  // 1. Try IndexedDB first (primary store — supports large multi-MB datasets).
  try {
    const idbRefs = await idbGet(STORAGE_KEYS.references);
    if (idbRefs !== null) {
      if (isValidRefStore(idbRefs)) {
        clearLegacyRefLocalStorage();
        return { references: idbRefs, wasIncompatible: false };
      }
      await idbSet(STORAGE_KEYS.references, {});
      clearLegacyRefLocalStorage();
      return { references: {}, wasIncompatible: true };
    }
  } catch (err) {
    console.warn("IndexedDB load failed, falling back to localStorage:", err);
  }

  // 2. Fallback / migrate from localStorage (current or legacy key).
  let refs = {};
  let hadLocalData = false;
  try {
    const raw =
      localStorage.getItem(STORAGE_KEYS.references) ??
      localStorage.getItem(LEGACY_STORAGE_KEYS.references);
    if (raw) {
      hadLocalData = true;
      refs = JSON.parse(raw);
    }
  } catch {
    refs = {};
  }

  if (hadLocalData && !isValidRefStore(refs)) {
    clearLegacyRefLocalStorage();
    return { references: {}, wasIncompatible: true };
  }

  if (hadLocalData && Object.keys(refs).length > 0) {
    try {
      await idbSet(STORAGE_KEYS.references, refs);
      clearLegacyRefLocalStorage();
    } catch { /* keep localStorage copy if IDB failed */ }
  }

  return { references: refs, wasIncompatible: false };
}

export async function saveReferences(refs) {
  try {
    await idbSet(STORAGE_KEYS.references, refs);
    clearLegacyRefLocalStorage();
    return;
  } catch (err) {
    console.warn("IndexedDB save failed, trying localStorage:", err);
  }

  try {
    localStorage.removeItem(LEGACY_STORAGE_KEYS.references);
    localStorage.setItem(STORAGE_KEYS.references, JSON.stringify(refs));
  } catch (err) {
    console.warn("Reference persistence skipped (storage quota exceeded):", err);
  }
}

/* =============================================================================
   2. Preset/bundled reference data
   -----------------------------------------------------------------------------
   `localStorage` is per-browser: whatever you record only exists on the
   machine you recorded it on. To hand someone (a judge, a teammate on a new
   laptop, a future contributor) a working demo without asking them to
   re-record everything, the trained data needs to ship as an actual file in
   the repo. This function is called once, only when the browser's own
   storage is empty, and loads `data/preset-references.json` as the starting
   dataset. See that file's own comment for how to update it with your real
   recordings before submission/deployment.
   ============================================================================= */

export async function loadPresetReferencesIfEmpty(currentReferences) {
  if (Object.keys(currentReferences).length > 0) return null; // already have local data — never overwrite it
  try {
    const res = await fetch("./data/preset-references.json");
    if (!res.ok) return null;
    const preset = await res.json();
    if (!isValidRefStore(preset) || Object.keys(preset).length === 0) return null;
    return preset;
  } catch {
    return null; // no bundled file, or not served over http(s) — fine, just start empty
  }
}

/* =============================================================================
   3. Vocabulary overrides — let the user add/remove trainable words without
   touching config.js. Stored as a small diff (added/removed) on top of the
   base list in config.js, so config.js stays the single source of truth for
   the DEFAULT vocabulary, and per-browser customization layers on top of it.
   ============================================================================= */

const DEFAULT_VOCAB_OVERRIDES = { added: [], removed: [] };

export function loadVocabOverrides() {
  try {
    const parsed = JSON.parse(readWithMigration(STORAGE_KEYS.vocabOverrides, LEGACY_STORAGE_KEYS.vocabOverrides) || "null");
    if (!parsed || !Array.isArray(parsed.added) || !Array.isArray(parsed.removed)) {
      return { ...DEFAULT_VOCAB_OVERRIDES };
    }
    return parsed;
  } catch {
    return { ...DEFAULT_VOCAB_OVERRIDES };
  }
}

export function saveVocabOverrides(overrides) {
  try {
    localStorage.setItem(STORAGE_KEYS.vocabOverrides, JSON.stringify(overrides));
  } catch (err) {
    console.warn("Unable to save vocab overrides:", err);
  }
}

// Combines config.js's base list with this browser's add/remove overrides
// into the actual list the UI should show. Kept as a pure function (no
// storage access) so it's easy to call repeatedly after any edit.
export function computeEffectiveVocab(overrides) {
  const withoutRemoved = BASE_VOCAB.filter(w => !overrides.removed.includes(w));
  const customAdded = overrides.added.filter(w => !overrides.removed.includes(w) && !withoutRemoved.includes(w));
  return [...withoutRemoved, ...customAdded];
}

/* =============================================================================
   4. API settings (optional — Bhashini credentials, or left blank for the
   free fallbacks: MyMemory for translation, the browser's own voices for
   speech). Nothing here is ever sent anywhere except directly from the
   user's own browser to the chosen API.
   -----------------------------------------------------------------------------
   Background/default keys: if you want the app to work with Bhashini
   out-of-the-box (without every user having to open Settings and paste in
   credentials), copy `js/local-config.example.js` to `js/local-config.js`
   and fill in real values there. That file is listed in `.gitignore` — it
   is never committed, so your keys never end up in a public repo. It only
   supplies a DEFAULT the very first time the app runs in a browser; once a
   user saves their own Settings, that always takes priority.
   ============================================================================= */

const DEFAULT_SETTINGS = {
  bhashiniUserId: "",
  bhashiniApiKey: "",
  preferBhashini: false
};

export async function loadApiSettings() {
  let background = {};
  try {
    // Dynamic import so a missing file fails gracefully instead of breaking
    // the build — this module is optional and gitignored by design.
    const mod = await import("./local-config.js");
    background = mod.default || {};
  } catch {
    background = {}; // no local-config.js present — perfectly normal
  }

  let saved = {};
  try {
    saved = JSON.parse(readWithMigration(STORAGE_KEYS.apiSettings, LEGACY_STORAGE_KEYS.apiSettings) || "{}");
  } catch {
    saved = {};
  }

  // Priority: explicit user-saved Settings > local background defaults > built-in defaults.
  return { ...DEFAULT_SETTINGS, ...background, ...saved };
}

export function saveApiSettings(settings) {
  try {
    localStorage.setItem(STORAGE_KEYS.apiSettings, JSON.stringify(settings));
  } catch (err) {
    console.warn("Unable to save API settings:", err);
  }
}
