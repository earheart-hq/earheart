// Cohere Transcribe models, run by sherpa-onnx's `cohereTranscribe` config
// (encoder + decoder .onnx and tokens.txt, no joiner).
//
// Unlike Parakeet and Whisper, sherpa's Cohere recognizer does not detect the
// language: it builds the decoder prompt from a language token and decodes
// nothing without one. So a Cohere model needs `stt.language` set to one of
// the languages the model was trained on, and this module is the one place
// that says which those are and how a setting maps onto them. Shared by the
// engine worker (which passes the language to the stream) and the engines
// facade (which refuses a missing one before loading the model).

// The modelType a Cohere `sherpa` map carries; sherpa itself routes on the
// cohereTranscribe sub-config, so this is Earheart's own marker.
const COHERE_MODEL_TYPE = "cohere_transcribe";

// The 14 languages of Cohere Transcribe (03-2026 and 2.0), as sherpa-onnx's
// IsValidCohereTranscribeLanguage accepts them.
const COHERE_LANGUAGES = Object.freeze([
  "ar",
  "de",
  "el",
  "en",
  "es",
  "fr",
  "it",
  "ja",
  "ko",
  "nl",
  "pl",
  "pt",
  "vi",
  "zh",
]);

/**
 * The Cohere language code for a language setting, or null when the setting
 * is empty or names a language the model doesn't know. A region or script
 * suffix is dropped ("en-US", "pt_BR", "zh-Hans" → "en", "pt", "zh").
 * @param {unknown} value
 * @returns {string | null}
 */
function cohereLanguage(value) {
  if (typeof value !== "string") return null;
  const base = value.trim().toLowerCase().split(/[-_]/)[0];
  return COHERE_LANGUAGES.includes(base) ? base : null;
}

/**
 * Whether a model's `sherpa` map is a Cohere Transcribe one.
 * @param {{ modelType?: string } | null | undefined} sherpa
 */
function isCohere(sherpa) {
  return sherpa?.modelType === COHERE_MODEL_TYPE;
}

module.exports = { COHERE_MODEL_TYPE, COHERE_LANGUAGES, cohereLanguage, isCohere };
