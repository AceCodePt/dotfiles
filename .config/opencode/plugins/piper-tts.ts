import { spawn } from "node:child_process";

// ============================================================================
// Piper TTS Configuration — Tweak speed, voice, and audio settings here
// ============================================================================
const TTS_CONFIG = {
  piperBin: "piper-tts",
  modelPath:
    "/usr/share/piper-voices/en/en_US/lessac/medium/en_US-lessac-medium.onnx",
  sampleRate: "22050", // "22050" for medium/high models, "16000" for low models

  // Speech speed: 1.0 = normal, < 1.0 = faster (e.g. 0.65), > 1.0 = slower
  lengthScale: "0.5",

  // Optional expressiveness & pacing tweaks:
  noiseScale: "0.667", // Phoneme variability (default: 0.667)
  noiseW: "0.8",       // Phoneme width/cadence variability (default: 0.8)
  sentenceSilence: "0.05", // Pause in seconds between sentences (default: 0.2)
} as const;
// ============================================================================

function cleanForSpeech(raw: string): string {
  return raw
    .replace(/<(thinking|thought)>[\s\S]*?<\/\1>/gi, "")
    .replace(/```[\s\S]*?```/g, " Code block omitted. ")
    .replace(/[`*_#]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function speak(text: string) {
  const cleaned = cleanForSpeech(text);
  if (!cleaned) return;

  const piper = spawn(TTS_CONFIG.piperBin, [
    "--model",
    TTS_CONFIG.modelPath,
    "--length_scale",
    TTS_CONFIG.lengthScale,
    "--noise_scale",
    TTS_CONFIG.noiseScale,
    "--noise_w",
    TTS_CONFIG.noiseW,
    "--sentence_silence",
    TTS_CONFIG.sentenceSilence,
    "--output_raw",
  ]);

  const player = spawn("pw-play", [
    "--raw",
    "--rate",
    TTS_CONFIG.sampleRate,
    "--channels",
    "1",
    "--format",
    "s16",
    "-",
  ]);

  piper.stdout.pipe(player.stdin);
  piper.stdin.write(cleaned);
  piper.stdin.end();
}

export default {
  id: "piper-tts",
  async setup(ctx: any) {
    const ac = new AbortController();
    const sessionText = new Map<string, string[]>();

    void (async () => {
      try {
        for await (const event of ctx.event.subscribe({ signal: ac.signal })) {
          const data = event?.data ?? {};
          const sessionID = data.sessionID;
          if (!sessionID) continue;

          if (event.type === "session.text.ended" && typeof data.text === "string") {
            const chunks = sessionText.get(sessionID) ?? [];
            chunks.push(data.text);
            sessionText.set(sessionID, chunks);
          }

          if (event.type === "session.execution.succeeded") {
            const chunks = sessionText.get(sessionID) ?? [];
            sessionText.delete(sessionID);
            if (chunks.length > 0) {
              speak(chunks.join("\n"));
            }
          }

          if (
            event.type === "session.execution.failed" ||
            event.type === "session.execution.interrupted"
          ) {
            sessionText.delete(sessionID);
          }
        }
      } catch {
        // Ignore AbortError on plugin reload/unload
      }
    })();

    return () => ac.abort();
  },
};
