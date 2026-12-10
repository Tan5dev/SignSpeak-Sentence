// ---------------------------------------------------------------------------
// Speech — STT always via the browser's built-in Web Speech API (already
// reliable, free, no setup). TTS defaults to whatever voices the browser/OS
// has installed (with selectable English voices/accents & speech rate), and
// Bhashini as an optional higher-coverage engine when credentials are present.
// ---------------------------------------------------------------------------

const BHASHINI_CONFIG_URL = "https://meity-auth.ulcacontrib.org/ulca/apis/v0/model/getModelsPipeline";
const BHASHINI_PIPELINE_ID = "64392f96daac500b55c543cd";

const SpeechRecognitionImpl = window.SpeechRecognition || window.webkitSpeechRecognition;

export const ENGLISH_LOCALE_PRESETS = [
  { locale: "en-IN", label: "English (India — en-IN)" },
  { locale: "en-US", label: "English (United States — en-US)" },
  { locale: "en-GB", label: "English (United Kingdom — en-GB)" },
  { locale: "en-AU", label: "English (Australia — en-AU)" },
  { locale: "en-CA", label: "English (Canada — en-CA)" },
  { locale: "en-IE", label: "English (Ireland — en-IE)" },
  { locale: "en-NZ", label: "English (New Zealand — en-NZ)" },
  { locale: "en-ZA", label: "English (South Africa — en-ZA)" }
];

/**
 * @param {(finalText:string) => void} onResult
 * @param {(error:string) => void} onError
 */
export function createSpeechRecognizer(onResult, onError) {
  if (!SpeechRecognitionImpl) return null;
  const recognizer = new SpeechRecognitionImpl();
  recognizer.continuous = true;
  recognizer.interimResults = true;
  recognizer.lang = "en-IN";
  let isListening = false;

  recognizer.onresult = (e) => {
    let finalText = "";
    for (let i = e.resultIndex; i < e.results.length; i++) {
      if (e.results[i].isFinal) finalText += e.results[i][0].transcript + " ";
    }
    if (finalText) onResult(finalText);
  };
  recognizer.onerror = (e) => onError(e.error);
  recognizer.onend = () => { if (isListening) recognizer.start(); };

  return {
    start() { isListening = true; recognizer.start(); },
    stop() { isListening = false; recognizer.stop(); },
    get listening() { return isListening; }
  };
}

export function isSTTSupported() {
  return !!SpeechRecognitionImpl;
}

// ---------------------------------------------------------------------------
// TTS
// ---------------------------------------------------------------------------

let voiceCache = [];
const voiceListeners = new Set();

function refreshVoices() {
  if (!("speechSynthesis" in window)) return;
  voiceCache = speechSynthesis.getVoices();
  voiceListeners.forEach(cb => {
    try { cb(voiceCache); } catch { /* ignore listener error */ }
  });
}

if ("speechSynthesis" in window) {
  speechSynthesis.onvoiceschanged = refreshVoices;
  refreshVoices();
}

export function onVoicesChanged(callback) {
  voiceListeners.add(callback);
  if (voiceCache.length > 0) callback(voiceCache);
  return () => voiceListeners.delete(callback);
}

export function getEnglishVoices() {
  const enVoices = voiceCache.filter(v => (v.lang || "").toLowerCase().startsWith("en"));
  const priority = ["en-IN", "en-US", "en-GB", "en-AU", "en-CA"];
  return [...enVoices].sort((a, b) => {
    const ai = priority.indexOf(a.lang);
    const bi = priority.indexOf(b.lang);
    const pa = ai === -1 ? 99 : ai;
    const pb = bi === -1 ? 99 : bi;
    if (pa !== pb) return pa - pb;
    return a.name.localeCompare(b.name);
  });
}

function findBrowserVoice(locale) {
  return voiceCache.find(v => v.lang === locale) || voiceCache.find(v => v.lang.startsWith(locale.split("-")[0]));
}

export function hasBrowserVoiceFor(locale) {
  return !!findBrowserVoice(locale);
}

let activeAudio = null;

export function stopSpeaking() {
  if ("speechSynthesis" in window) {
    speechSynthesis.cancel();
  }
  if (activeAudio) {
    try {
      activeAudio.pause();
      activeAudio.currentTime = 0;
    } catch { /* ignore */ }
    activeAudio = null;
  }
}

function speakViaBrowser(text, locale, options = {}) {
  if (!("speechSynthesis" in window)) {
    options.onError?.(new Error("Browser speech synthesis is unavailable"));
    return;
  }
  const utter = new SpeechSynthesisUtterance(text);

  let chosenVoice = null;
  if (options.voiceURI) {
    chosenVoice = voiceCache.find(v => v.voiceURI === options.voiceURI) || null;
  }
  if (!chosenVoice) {
    chosenVoice = findBrowserVoice(options.localeOverride || locale);
  }

  if (chosenVoice) {
    utter.voice = chosenVoice;
    utter.lang = chosenVoice.lang;
  } else {
    utter.lang = options.localeOverride || locale;
  }

  if (typeof options.rate === "number" && options.rate > 0) {
    utter.rate = options.rate;
  }
  if (typeof options.pitch === "number" && options.pitch > 0) {
    utter.pitch = options.pitch;
  }

  utter.onstart = () => options.onStart?.();
  utter.onend = () => options.onEnd?.();
  utter.onerror = (ev) => options.onError?.(new Error(ev?.error || "Speech synthesis error"));

  stopSpeaking();
  speechSynthesis.speak(utter);
}

async function speakViaBhashini(text, langCode, userId, apiKey, options = {}) {
  const configRes = await fetch(BHASHINI_CONFIG_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json", userID: userId, ulcaApiKey: apiKey },
    body: JSON.stringify({
      pipelineTasks: [{ taskType: "tts", config: { language: { sourceLanguage: langCode } } }],
      pipelineRequestConfig: { pipelineId: BHASHINI_PIPELINE_ID }
    })
  });
  if (!configRes.ok) throw new Error("Bhashini TTS config call failed");
  const config = await configRes.json();
  const serviceId = config?.pipelineResponseConfig?.[0]?.config?.[0]?.serviceId;
  const endpoint = config?.pipelineInferenceAPIEndPoint;
  if (!serviceId || !endpoint) throw new Error("Bhashini didn't return a usable TTS pipeline for this language");

  const computeRes = await fetch(endpoint.callbackUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json", [endpoint.inferenceApiKey.name]: endpoint.inferenceApiKey.value },
    body: JSON.stringify({
      pipelineTasks: [{ taskType: "tts", config: { language: { sourceLanguage: langCode }, serviceId, gender: "female" } }],
      inputData: { input: [{ source: text }] }
    })
  });
  if (!computeRes.ok) throw new Error("Bhashini TTS compute call failed");
  const result = await computeRes.json();
  const audioBase64 = result?.pipelineResponse?.[0]?.audio?.[0]?.audioContent;
  if (!audioBase64) throw new Error("Bhashini returned no audio");

  stopSpeaking();
  const audio = new Audio("data:audio/wav;base64," + audioBase64);
  activeAudio = audio;
  audio.onended = () => {
    if (activeAudio === audio) activeAudio = null;
    options.onEnd?.();
  };
  audio.onerror = () => {
    if (activeAudio === audio) activeAudio = null;
    options.onError?.(new Error("Audio playback failed"));
  };
  options.onStart?.();
  await audio.play();
}

/**
 * @param {string} text
 * @param {string} locale - e.g. "hi-IN" (used for browser fallback)
 * @param {string} langCode - e.g. "hi" (used for Bhashini)
 * @param {{bhashiniUserId:string, bhashiniApiKey:string}} apiSettings
 * @param {{voiceURI?:string, localeOverride?:string, rate?:number, pitch?:number, onStart?:Function, onEnd?:Function, onError?:Function}} [options]
 */
export async function speak(text, locale, langCode, apiSettings, options = {}) {
  if (!text) return;
  const forceBrowserVoice = Boolean(options.voiceURI || options.localeOverride);
  const hasBhashini = apiSettings?.bhashiniUserId && apiSettings?.bhashiniApiKey;
  if (hasBhashini && !forceBrowserVoice) {
    try {
      await speakViaBhashini(text, langCode, apiSettings.bhashiniUserId, apiSettings.bhashiniApiKey, options);
      return "Bhashini";
    } catch (err) {
      console.warn("Bhashini TTS failed, falling back to browser voice:", err.message);
    }
  }
  speakViaBrowser(text, locale, options);
  return "Browser (fallback)";
}
