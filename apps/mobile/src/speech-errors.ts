// Apple's speech errors ("Failed to initialize recognizer", kAFAssistantErrorDomain 1101) don't say what to do.
// Lead with a next step and keep Apple's text only for the generic fallback.
const NO_SPEECH = /no speech detected|1110\b/i;
export function speechError(raw: string | undefined): string {
  const detail = (raw ?? "").trim();
  if (!detail || /cancel/i.test(detail) || NO_SPEECH.test(detail)) return "";
  if (/allow microphone|not authorized|denied|permission/i.test(detail))
    return "Dictation needs the microphone. Allow Microphone and Speech Recognition for Cold Open in Settings, then try again.";
  if (/unavailable for this iPhone|language|locale|not supported/i.test(detail))
    return "On-device dictation isn’t available for this iPhone’s language. Type instead, or add a supported language in Settings → General → Keyboard.";
  if (/no microphone/i.test(detail))
    return "No microphone is available. Disconnect other audio devices, then try again.";
  const step = "Dictation stopped. Check that Dictation is on in Settings → General → Keyboard, then try again.";
  return step === detail ? step : `${step}\n(${detail})`;
}
