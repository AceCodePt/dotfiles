import { spawn, execFileSync, type ChildProcess } from "node:child_process";
import { readdirSync } from "node:fs";
import { hostname } from "node:os";
import { Plugin } from "@opencode/plugin";
import { Rpc } from "@opencode/plugin/rpc";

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

// ============================================================================
// Fleet: which tailscale machine owns the audio pipeline
// ============================================================================
const PRIMARY = "omarchy"; // tailscale host name
const SSH_USER = "sagi"; // local user on the primary
const SSH_TARGET = `${SSH_USER}@${PRIMARY}`;
// Over ssh the login PATH may expose an old opencode; call the V2 binary directly.
const PRIMARY_OPENCODE = "$HOME/.opencode/bin/opencode";

function selfName(): string {
  try {
    const raw = execFileSync("tailscale", ["status", "--json"], {
      encoding: "utf8",
      timeout: 1500,
    });
    const self = JSON.parse(raw)?.Self ?? {};
    const name = String(self.HostName || self.DNSName || "").replace(/\.$/, "");
    return name.split(".")[0];
  } catch {
    return hostname();
  }
}

const IS_PRIMARY = selfName() === PRIMARY;
// ============================================================================

const SPEAK_PIPELINE = [
  TTS_CONFIG.piperBin,
  "--model",
  TTS_CONFIG.modelPath,
  "--length_scale",
  TTS_CONFIG.lengthScale,
  "--sentence_silence",
  TTS_CONFIG.sentenceSilence,
  "--output_raw",
].join(" ") +
  ` | pw-play --raw --rate ${TTS_CONFIG.sampleRate} --channels 1 --format s16 -`;

// The server loads this plugin once per location, and every instance receives
// every session event. Only the instance for the session's location, and only
// the first one to see a given event, may act on it.
const seenEvents: Set<string> = ((globalThis as any)[
  Symbol.for("piper-tts.seen-events")
] ??= new Set<string>());

function claimEvent(id: string): boolean {
  if (seenEvents.has(id)) return false;
  seenEvents.add(id);
  if (seenEvents.size > 256) {
    const oldest = seenEvents.values().next().value;
    if (oldest !== undefined) seenEvents.delete(oldest);
  }
  return true;
}

type Op = { pgid: number; started: number };

// The operation currently being spoken on this machine (and only here).
let active: Op | null = null;

// Plugin-scoped durable storage; only the primary ever writes to it.
type Store = {
  get(key: string): Promise<unknown>;
  set(key: string, value: unknown): Promise<void>;
  remove(key: string): Promise<void>;
};
let store: Store | null = null;

function shq(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

function cleanForSpeech(raw: string): string {
  return raw
    .replace(/<(thinking|thought)>[\s\S]*?<\/\1>/gi, "")
    .replace(/```[\s\S]*?```/g, " Code block. ")
    .replace(/[`*_#]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

// Guard against the same reply being spoken twice by duplicated event handlers.
const lastSpoken: { text: string; at: number } = ((globalThis as any)[
  Symbol.for("piper-tts.last-spoken")
] ??= { text: "", at: 0 });

/**
 * Starts the piper | pw-play pipeline as its own process group and records the
 * group id, so stopping kills exactly these children and nothing else.
 */
export async function speakText(text: string): Promise<void> {
  const cleaned = cleanForSpeech(text);
  if (!cleaned) return;

  const now = Date.now();
  if (cleaned === lastSpoken.text && now - lastSpoken.at < 1500) return;
  lastSpoken.text = cleaned;
  lastSpoken.at = now;

  await stopSpeaking();

  const child = spawn("bash", ["-lc", SPEAK_PIPELINE], {
    detached: true,
    stdio: ["pipe", "ignore", "ignore"],
  });
  child.on("error", () => {});
  if (!child.pid) return;

  child.stdin?.on("error", () => {});
  child.stdin?.write(cleaned);
  child.stdin?.end();

  active = { pgid: child.pid, started: Date.now() };
  if (IS_PRIMARY && store) {
    await store.set("tts/active", active).catch(() => {});
  }
}

/**
 * Kills the process group created for the current speech operation. On the
 * primary it also recovers the group id after a plugin reload, when the
 * module-level handle is gone.
 */
export async function stopSpeaking(): Promise<void> {
  let op = active;
  active = null;

  if (!op && IS_PRIMARY && store) {
    op = (await store.get("tts/active").catch(() => undefined)) as Op | null;
  }

  if (op?.pgid) {
    try {
      process.kill(-op.pgid, "SIGTERM");
    } catch {}
  }

  if (IS_PRIMARY && store) {
    await store.remove("tts/active").catch(() => {});
  }
}

// ============================================================================
// Routing: the same call locally on the primary, over ssh from anywhere else
// ============================================================================
const RPC_ID = "piper-tts";

const PiperRpc = Rpc.define({
  id: RPC_ID,
  methods: {
    speak: {
      input: {
        type: "object",
        properties: { text: { type: "string" } },
        required: ["text"],
        additionalProperties: false,
      },
      output: { type: "object", additionalProperties: false },
    },
    stop: {
      input: { type: "object", additionalProperties: false },
      output: { type: "object", additionalProperties: false },
    },
  },
  events: {},
});

function callPrimary(method: string, input: unknown): Promise<void> {
  const command = `${PRIMARY_OPENCODE} api POST /api/rpc/${RPC_ID}/${method} --data ${shq(
    JSON.stringify({ input }),
  )}`;

  return new Promise((resolve, reject) => {
    const child = spawn(
      "ssh",
      [
        "-T",
        "-o",
        "BatchMode=yes",
        "-o",
        "ConnectTimeout=5",
        SSH_TARGET,
        command,
      ],
      { stdio: ["ignore", "ignore", "pipe"] },
    );

    let stderr = "";
    child.stderr?.on("data", (chunk) => {
      stderr += String(chunk);
    });
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) resolve();
      else
        reject(
          new Error(`ssh ${SSH_TARGET} exited ${code}: ${stderr.trim()}`),
        );
    });
  });
}

async function requestSpeak(text: string): Promise<void> {
  if (IS_PRIMARY) return speakText(text);
  return callPrimary("speak", { text });
}

async function requestStop(): Promise<void> {
  if (IS_PRIMARY) return stopSpeaking();
  return callPrimary("stop", {});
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

async function* voxtype() {
  const proc = Bun.spawn(
    ["voxtype", "status", "--follow", "--format", "json"],
    {
      stdout: "pipe",
    },
  );

  let lastState = "";

  const reader = proc.stdout.getReader();
  const decoder = new TextDecoder();
  let buffer = "";

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;

    buffer += decoder.decode(value, { stream: true });
    const lines = buffer.split("\n");
    buffer = lines.pop() ?? "";

    for (const line of lines) {
      if (!line.trim()) continue;
      try {
        const status = JSON.parse(line); // { text, alt, class, tooltip }
        if (status.alt === "recording" && lastState !== "recording") {
          yield;
        }
        lastState = status.alt;
      } catch {
        // Ignore malformed lines
      }
    }
  }

  proc.kill();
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
    store = context.storage as unknown as Store;

    await context.rpc.register(PiperRpc, {
      speak: async (input) => {
        const text = (input as { text?: unknown } | undefined)?.text;
        if (typeof text === "string") await requestSpeak(text);
        return {};
      },
      stop: async () => {
        await requestStop();
        return {};
      },
    });

    const ac = new AbortController();
    // Maps each OpenCode sessionID -> unique Neovim tab terminal_job_pid
    const sessionToTermPid = new Map<string, number>();
    context.command.transform((input) => {
      input.add({
        name: "talk",
        description:
          "Speak the last assistant reply aloud via Piper TTS (no AI call)",
        async execute(input) {
          const text =
            input.prompt.text.trim() ||
            (await getLastText(context, input.sessionID));
          if (text) await requestSpeak(text);
        },
      });
      input.add({
        name: "stop",
        description: "Stop Piper TTS playback immediately",
        async execute() {
          await requestStop();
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
            // Several plugin instances receive the same event; speak once.
            if (!claimEvent(event.id)) continue;

            const runtimeDir = getRuntimeDir();
            // hyprctl describes the primary's screen; skip it anywhere else.
            if (IS_PRIMARY && !isAlacrittyFocused(runtimeDir)) continue;

            const boundTermPid = sessionToTermPid.get(event.data.sessionID);
            if (boundTermPid) {
              const currentTermPid = getActiveNvimTermPid(runtimeDir);
              if (currentTermPid !== boundTermPid) continue;
            }

            const text = await getLastText(context, event.data.sessionID);
            if (text) await requestSpeak(text).catch(() => {});
          }

          if (event.type === "session.revert.staged") {
            await requestStop().catch(() => {});
          }
        }
      } catch {}
    })();
    void (async () => {
      try {
        for await (const _ of voxtype()) {
          await requestStop();
        }
      } catch {}
    })();

    return async () => {
      await requestStop().catch(() => {});
      ac.abort();
    };
  },
});
