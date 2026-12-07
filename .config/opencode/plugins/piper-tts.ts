import { spawn, execFileSync, type ChildProcess } from "node:child_process";
import { readdirSync } from "node:fs";
import { Plugin } from "@opencode/plugin";

// ============================================================================
// Piper TTS Configuration
// ============================================================================
const TTS_CONFIG = {
  piperBin: "piper-tts",
  modelPath:
    "/usr/share/piper-voices/en/en_US/lessac/medium/en_US-lessac-medium.onnx",
  sampleRate: "22050",
  lengthScale: "0.5",
  sentenceSilence: "0.1",
} as const;
// ============================================================================

let activePiper: ChildProcess | null = null;
let activePlayer: ChildProcess | null = null;

function stopSpeaking() {
  try {
    activePiper?.kill("SIGTERM");
    activePlayer?.kill("SIGTERM");
  } catch {}
  activePiper = null;
  activePlayer = null;
}

function cleanForSpeech(raw: string): string {
  return raw
    .replace(/<(thinking|thought)>[\s\S]*?<\/\1>/gi, "")
    .replace(/```[\s\S]*?```/g, " Code block omitted. ")
    .replace(/[`*_#]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function speakText(text: string) {
  const cleaned = cleanForSpeech(text);
  if (!cleaned) return;

  stopSpeaking();

  const piper = spawn(TTS_CONFIG.piperBin, [
    "--model",
    TTS_CONFIG.modelPath,
    "--length_scale",
    TTS_CONFIG.lengthScale,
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

  activePiper = piper;
  activePlayer = player;

  piper.stdout.pipe(player.stdin);
  piper.stdin.write(cleaned);
  piper.stdin.end();
}

function getRuntimeDir(): string {
  return (
    process.env.XDG_RUNTIME_DIR || `/run/user/${process.getuid?.() ?? 1000}`
  );
}

function findNvimSockets(runtimeDir: string): string[] {
  const found: string[] = [];
  for (const dir of [runtimeDir, `${runtimeDir}/nvim`]) {
    try {
      for (const f of readdirSync(dir)) {
        if (f.startsWith("nvim.")) {
          found.push(`${dir}/${f}`);
        }
      }
    } catch {}
  }
  return found;
}

function isAlacrittyFocused(runtimeDir: string): boolean {
  try {
    const sig =
      process.env.HYPRLAND_INSTANCE_SIGNATURE ||
      readdirSync(`${runtimeDir}/hypr`)[0] ||
      "";

    const raw = execFileSync("hyprctl", ["activewindow", "-j"], {
      encoding: "utf8",
      timeout: 500,
      env: {
        ...process.env,
        XDG_RUNTIME_DIR: runtimeDir,
        HYPRLAND_INSTANCE_SIGNATURE: sig,
      },
    });

    const win = JSON.parse(raw);
    return (
      win?.class === "Alacritty" ||
      (Array.isArray(win?.tags) &&
        win.tags.some((t: string) => t.startsWith("terminal")))
    );
  } catch {
    return false;
  }
}

/**
 * Returns the unique terminal_job_pid of the currently active Neovim 0.12 tab,
 * or 0 if not in Neovim / not on a terminal buffer.
 */
function getActiveNvimTermPid(runtimeDir: string): number {
  const sockets = process.env.NVIM
    ? [process.env.NVIM]
    : findNvimSockets(runtimeDir);

  for (const sock of sockets) {
    try {
      const raw = execFileSync(
        "nvim",
        [
          "--server",
          sock,
          "--remote-expr",
          "getbufvar(bufnr('%'), 'terminal_job_pid')",
        ],
        { encoding: "utf8", timeout: 300 },
      ).trim();
      const pid = Number(raw);
      if (pid > 0) return pid;
    } catch {}
  }
  return 0;
}

async function getLastText(context: any, sessionID: string): Promise<string> {
  const messages = await context.session.context({ sessionID });
  const lastMessage = messages
    .filter((message: any) => "content" in message)
    .at(-1);
  if (!lastMessage) return "";

  const lastContent = lastMessage.content.at(-1);
  return lastContent?.type === "text" ? lastContent.text : "";
}

export default Plugin.define({
  id: "piper-tts",
  async setup(context) {
    const ac = new AbortController();
    // Maps each OpenCode sessionID -> unique Neovim tab terminal_job_pid
    const sessionToTermPid = new Map<string, number>();

    context.command.transform((input) => {
      input.add({
        name: "talk",
        description:
          "Speak the last assistant reply aloud via Piper TTS (no AI call)",
        async execute(input) {
          const text = await getLastText(context, input.sessionID);
          text && speakText(text);
        },
      });
      input.add({
        name: "stop",
        description: "Stop Piper TTS playback immediately",
        async execute() {
          stopSpeaking();
        },
      });
    });

    void (async () => {
      try {
        for await (const event of context.event.subscribe({
          signal: ac.signal,
        })) {
          // Bind sessionID to the active Neovim tab's terminal_job_pid when the turn starts
          if (event.type === "session.execution.started") {
            const termPid = getActiveNvimTermPid(getRuntimeDir());
            if (termPid > 0) {
              sessionToTermPid.set(event.data.sessionID, termPid);
            }
          }

          // When the turn finishes, verify BOTH Alacritty focus AND exact Neovim tab PID
          if (event.type === "session.execution.succeeded") {
            const runtimeDir = getRuntimeDir();
            if (!isAlacrittyFocused(runtimeDir)) continue;

            const boundTermPid = sessionToTermPid.get(event.data.sessionID);
            if (boundTermPid) {
              const currentTermPid = getActiveNvimTermPid(runtimeDir);
              if (currentTermPid !== boundTermPid) continue;
            }

            const text = await getLastText(context, event.data.sessionID);
            text && speakText(text);
          }

          if (event.type === "session.revert.staged") {
            stopSpeaking();
          }
        }
      } catch {}
    })();

    return async () => {
      stopSpeaking();
      ac.abort();
    };
  },
});
