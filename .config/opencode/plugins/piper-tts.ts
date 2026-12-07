import type { Plugin } from "@opencode-ai/plugin";

const PIPER_BIN = "piper-tts";
const MODEL_PATH =
  "/usr/share/piper-voices/en/en_US/lessac/medium/en_US-lessac-medium.onnx";
const SAMPLE_RATE = "22050";

function cleanForSpeech(raw: string): string {
  return raw
    .replace(/<(thinking|thought)>[\s\S]*?<\/\1>/gi, "")
    .replace(/```[\s\S]*?```/g, " Code block omitted. ")
    .replace(/[`*_#]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

export const PiperTTSPlugin: Plugin = async ({ client, $ }) => {
  const spokenMessageIds = new Set<string>();

  return {
    event: async ({ event }) => {
      if (event.type !== "session.idle") return;

      const sessionID =
        (event as any).properties?.sessionID ?? (event as any).sessionID;
      if (!sessionID) return;

      try {
        const response = await client.session.messages({
          path: { id: sessionID },
        });
        const messages = response.data ?? [];

        const lastAssistant = [...messages]
          .reverse()
          .find((m: any) => m.info?.role === "assistant");

        if (!lastAssistant || spokenMessageIds.has(lastAssistant.info.id)) {
          return;
        }
        spokenMessageIds.add(lastAssistant.info.id);

        // Filter strictly for "text" parts so reasoning/thinking and tool calls are skipped
        const textParts = (lastAssistant.parts ?? [])
          .filter((p: any) => p.type === "text" && p.text)
          .map((p: any) => p.text);

        const spokenText = cleanForSpeech(textParts.join("\n"));
        if (!spokenText) return;

        await $`printf %s ${spokenText} | ${PIPER_BIN} --model ${MODEL_PATH} --output_raw | pw-play --raw --rate ${SAMPLE_RATE} --channels 1 --format s16 -`.quiet();
      } catch {
        // Keep TUI uninterrupted if audio fails
      }
    },
  };
};
