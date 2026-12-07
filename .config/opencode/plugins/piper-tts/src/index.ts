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
  lengthScale: "1",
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

// ============================================================================
// Streaming cleaner: turns assistant text deltas into speakable lines
// ============================================================================
export class SpeechStream {
  private text = "";
  private ticks = 0;
  private inCode = false;

  push(delta: string): string {
    for (const ch of delta) {
      if (this.inCode) {
        if (ch === "`") {
          if (++this.ticks === 3) {
            this.inCode = false;
            this.ticks = 0;
          }
        } else {
          this.ticks = 0;
        }
        continue;
      }

      if (ch === "`") {
        if (++this.ticks === 3) {
          this.text += " Code block. ";
          this.ticks = 0;
          this.inCode = true;
        }
        continue;
      }

      // Stray inline backticks are dropped; markdown emphasis is noise.
      this.ticks = 0;
      if (ch === "*" || ch === "_" || ch === "#") continue;
      this.text += ch;
    }

    return this.drain(false);
  }

  flush(): string {
    this.ticks = 0;
    this.inCode = false;
    return this.drain(true);
  }

  private drain(final: boolean): string {
    const lines: string[] = [];

    for (;;) {
      const match = /[\n]|[.!?](?=\s)/.exec(this.text);
      if (match) {
        const end = match.index + match[0].length;
        const line = this.text.slice(0, end).replace(/\s+/g, " ").trim();
        if (line) lines.push(line);
        this.text = this.text.slice(end);
        continue;
      }

      // Keep audio flowing on long unpunctuated runs.
      if (this.text.length > 240) {
        const cut = this.text.lastIndexOf(" ", 240);
        if (cut > 0) {
          const line = this.text.slice(0, cut).replace(/\s+/g, " ").trim();
          if (line) lines.push(line);
          this.text = this.text.slice(cut + 1);
          continue;
        }
      }

      break;
    }

    if (final) {
      const rest = this.text.replace(/\s+/g, " ").trim();
      if (rest) lines.push(rest);
      this.text = "";
    }

    return lines.length ? lines.join("\n") + "\n" : "";
  }
}
// ============================================================================

// ============================================================================
// Cross-instance state (the server loads this plugin once per location, and
// every instance receives every event, so coordination lives on globalThis)
// ============================================================================
type Speech = {
  pgid: number;
  started: number;
  stdin: ChildProcess["stdin"];
  sessionID: string;
};

type Shared = {
  active: Speech | null;
  sessions: Map<string, string>;
  live: Set<string>;
  owners: Map<string, { instance: string; speak: boolean }>;
  streams: Map<string, SpeechStream>;
  messages: Map<string, Set<string>>;
  streamed: Set<string>;
  canceled: Set<string>;
  seenEvents: Set<string>;
  lastSpoken: { text: string; at: number };
};

const shared: Shared = (() => {
  const key = Symbol.for("piper-tts.shared");
  const state = ((globalThis as any)[key] ??= {}) as Partial<Shared>;

  // The object survives plugin reloads, so older shapes may be missing fields.
  state.active ??= null;
  state.sessions ??= new Map();
  state.live ??= new Set();
  state.owners ??= new Map();
  state.streams ??= new Map();
  state.messages ??= new Map();
  state.streamed ??= new Set();
  state.canceled ??= new Set();
  state.seenEvents ??= new Set();
  state.lastSpoken ??= { text: "", at: 0 };

  return state as Shared;
})();

// Serializes every mutation of the speech pipe across plugin instances, so a
// turn-end cannot close stdin between a flush and the write it belongs to.
type Lock = { chain: Promise<unknown> };
const lock: Lock = ((globalThis as any)[Symbol.for("piper-tts.lock")] ??= {
  chain: Promise.resolve(),
});

function withLock<T>(fn: () => Promise<T> | T): Promise<T> {
  const result = lock.chain.then(fn, fn);
  lock.chain = result.then(
    () => undefined,
    () => undefined,
  );
  return result;
}

const INSTANCE = `${process.pid}:${Math.random().toString(36).slice(2)}`;

function ownsSession(sessionID: string): boolean {
  const owner = shared.sessions.get(sessionID);
  // Adopt a turn whose owner was unloaded (plugin reload, instance disposal).
  if (!owner || !shared.live.has(owner)) {
    shared.sessions.set(sessionID, INSTANCE);
    return true;
  }
  return owner === INSTANCE;
}

function claimEvent(id: string): boolean {
  if (shared.seenEvents.has(id)) return false;
  shared.seenEvents.add(id);
  if (shared.seenEvents.size > 256) {
    const oldest = shared.seenEvents.values().next().value;
    if (oldest !== undefined) shared.seenEvents.delete(oldest);
  }
  return true;
}
// ============================================================================

// Plugin-scoped durable storage; only the primary ever writes to it.
type Store = {
  get(key: string): Promise<unknown>;
  set(key: string, value: unknown): Promise<void>;
  remove(key: string): Promise<void>;
};
let store: Store | null = null;

// The functions below assume the lock is already held.
async function stopCore(): Promise<void> {
  let op = shared.active as { pgid?: number } | null;
  shared.active = null;

  if (!op && IS_PRIMARY && store) {
    op = (await store.get("tts/active").catch(() => undefined)) as {
      pgid?: number;
    } | null;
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

async function openCore(sessionID: string): Promise<Speech | null> {
  await stopCore();

  const child = spawn("bash", ["-lc", SPEAK_PIPELINE], {
    detached: true,
    stdio: ["pipe", "ignore", "ignore"],
  });
  child.on("error", () => {});
  if (!child.pid) return null;

  child.stdin?.on("error", () => {});

  const speech: Speech = {
    pgid: child.pid,
    started: Date.now(),
    stdin: child.stdin,
    sessionID,
  };
  shared.active = speech;

  child.on("exit", () => {
    if (shared.active?.pgid === speech.pgid) {
      shared.active = null;
      if (IS_PRIMARY && store) {
        void store.remove("tts/active").catch(() => {});
      }
    }
  });

  if (IS_PRIMARY && store) {
    await store
      .set("tts/active", { pgid: speech.pgid, started: speech.started })
      .catch(() => {});
  }

  return speech;
}

async function writeCore(sessionID: string, text: string): Promise<void> {
  if (!text) return;

  let speech = shared.active;
  if (speech?.stdin?.writableEnded || speech?.stdin?.destroyed) {
    speech = null;
  }
  if (!speech || speech.sessionID !== sessionID) {
    speech = await openCore(sessionID);
  }
  if (!speech) return;

  shared.streamed.add(sessionID);
  speech.stdin?.write(text.endsWith("\n") ? text : `${text}\n`);
}

async function endCore(sessionID: string): Promise<void> {
  const speech = shared.active;
  if (speech && speech.sessionID === sessionID) {
    speech.stdin?.end();
  }
}

async function writeRoute(sessionID: string, text: string): Promise<void> {
  if (!text) return;
  shared.streamed.add(sessionID);
  if (IS_PRIMARY) return writeCore(sessionID, text);
  return callPrimary("chunk", { sessionID, text });
}

async function flushMessage(
  sessionID: string,
  messageID: string,
): Promise<void> {
  await withLock(async () => {
    const stream = shared.streams.get(messageID);
    const text = stream?.flush() ?? "";
    shared.streams.delete(messageID);
    shared.owners.delete(messageID);
    if (text) await writeRoute(sessionID, text).catch(() => {});
  });
}

async function flushSession(sessionID: string): Promise<void> {
  await withLock(async () => {
    const ids = shared.messages.get(sessionID);
    if (!ids) return;
    for (const messageID of ids) {
      const stream = shared.streams.get(messageID);
      const text = stream?.flush() ?? "";
      if (text) await writeRoute(sessionID, text).catch(() => {});
    }
  });
}

/**
 * Speaks a complete block of text (used by /talk and by the fallback path when
 * no streaming text was seen).
 */
export async function speakText(text: string): Promise<void> {
  const cleaned = cleanForSpeech(text);
  if (!cleaned) return;

  await withLock(async () => {
    const now = Date.now();
    if (cleaned === shared.lastSpoken.text && now - shared.lastSpoken.at < 1500)
      return;
    shared.lastSpoken.text = cleaned;
    shared.lastSpoken.at = now;

    const speech = await openCore("one-shot");
    if (!speech) return;
    speech.stdin?.write(`${cleaned}\n`);
    speech.stdin?.end();
  });
}

/**
 * Kills the process group created for the current speech operation. On the
 * primary it also recovers the group id after a plugin reload, when the
 * module-level handle is gone.
 */
export async function stopSpeaking(): Promise<void> {
  await withLock(stopCore);
}

// ============================================================================
// Routing: the same call locally on the primary, over ssh from anywhere else
// ============================================================================
const RPC_ID = "piper-tts";

const EmptyOutput = { type: "object", additionalProperties: false } as const;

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
      output: EmptyOutput,
    },
    chunk: {
      input: {
        type: "object",
        properties: {
          sessionID: { type: "string" },
          text: { type: "string" },
        },
        required: ["sessionID", "text"],
        additionalProperties: false,
      },
      output: EmptyOutput,
    },
    end: {
      input: {
        type: "object",
        properties: { sessionID: { type: "string" } },
        required: ["sessionID"],
        additionalProperties: false,
      },
      output: EmptyOutput,
    },
    stop: {
      input: { type: "object", additionalProperties: false },
      output: EmptyOutput,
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
  await withLock(() => callPrimary("speak", { text }));
}

async function streamSpeech(
  sessionID: string,
  text: string,
): Promise<void> {
  if (!text) return;
  await withLock(() => writeRoute(sessionID, text));
}

async function finishSpeech(sessionID: string): Promise<void> {
  await withLock(async () => {
    if (IS_PRIMARY) return endCore(sessionID);
    return callPrimary("end", { sessionID });
  });
}

async function requestStop(): Promise<void> {
  await withLock(async () => {
    if (IS_PRIMARY) return stopCore();
    return callPrimary("stop", {});
  });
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

    shared.live.add(INSTANCE);
    for (const [sessionID, owner] of shared.sessions) {
      if (!shared.live.has(owner)) shared.sessions.delete(sessionID);
    }

    const runtimeDir = getRuntimeDir();

    function eligible(sessionID: string): boolean {
      // hyprctl describes the primary's screen; skip it anywhere else.
      if (IS_PRIMARY && !isAlacrittyFocused(runtimeDir)) return false;

      const boundTermPid = sessionToTermPid.get(sessionID);
      if (boundTermPid) {
        return getActiveNvimTermPid(runtimeDir) === boundTermPid;
      }
      return true;
    }

    function claimMessage(
      sessionID: string,
      messageID: string,
    ): boolean | undefined {
      let owner = shared.owners.get(messageID);
      if (!owner) {
        owner = { instance: INSTANCE, speak: eligible(sessionID) };
        shared.owners.set(messageID, owner);

        let ids = shared.messages.get(sessionID);
        if (!ids) {
          ids = new Set();
          shared.messages.set(sessionID, ids);
        }
        ids.add(messageID);
      }
      return owner.instance === INSTANCE ? owner.speak : undefined;
    }

    function cleanupMessages(sessionID: string): void {
      const ids = shared.messages.get(sessionID);
      if (!ids) return;
      for (const id of ids) {
        shared.owners.delete(id);
        shared.streams.delete(id);
      }
      shared.messages.delete(sessionID);
    }

    await context.rpc.register(PiperRpc, {
      speak: async (input) => {
        const text = (input as { text?: unknown } | undefined)?.text;
        if (typeof text === "string") await requestSpeak(text);
        return {};
      },
      chunk: async (input) => {
        const data = input as { sessionID?: unknown; text?: unknown };
        if (typeof data?.sessionID === "string" && typeof data.text === "string")
          await streamSpeech(data.sessionID, data.text);
        return {};
      },
      end: async (input) => {
        const sessionID = (input as { sessionID?: unknown } | undefined)
          ?.sessionID;
        if (typeof sessionID === "string") await finishSpeech(sessionID);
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
        async execute(input) {
          shared.canceled.add(input.sessionID);
          await requestStop();
        },
      });
    });

    void (async () => {
      try {
        for await (const event of context.event.subscribe({
          signal: ac.signal,
        })) {
          if (event.type === "session.execution.started") {
            // Bind sessionID to the active Neovim tab's terminal_job_pid
            const sessionID = event.data.sessionID;
            shared.sessions.set(sessionID, INSTANCE);
            shared.canceled.delete(sessionID);
            shared.streamed.delete(sessionID);
            const termPid = getActiveNvimTermPid(getRuntimeDir());
            if (termPid > 0) {
              sessionToTermPid.set(sessionID, termPid);
            }
            continue;
          }

          if (event.type === "session.text.delta") {
            const { sessionID, assistantMessageID, delta } = event.data;
            if (!ownsSession(sessionID)) continue;
            if (shared.canceled.has(sessionID)) continue;
            if (claimMessage(sessionID, assistantMessageID) !== true) continue;

            let stream = shared.streams.get(assistantMessageID);
            if (!stream) {
              stream = new SpeechStream();
              shared.streams.set(assistantMessageID, stream);
            }

            const text = stream.push(delta);
            if (text) await streamSpeech(sessionID, text).catch(() => {});
            continue;
          }

          if (event.type === "session.text.ended") {
            if (!ownsSession(event.data.sessionID)) continue;
            await flushMessage(
              event.data.sessionID,
              event.data.assistantMessageID,
            ).catch(() => {});
            continue;
          }

          if (
            event.type === "session.execution.failed" ||
            event.type === "session.execution.interrupted"
          ) {
            const sessionID = event.data.sessionID;
            if (!ownsSession(sessionID)) continue;
            await flushSession(sessionID).catch(() => {});
            if (shared.streamed.has(sessionID)) {
              await finishSpeech(sessionID).catch(() => {});
            }
            shared.streamed.delete(sessionID);
            shared.sessions.delete(sessionID);
            cleanupMessages(sessionID);
            continue;
          }

          if (event.type === "session.execution.succeeded") {
            const sessionID = event.data.sessionID;
            if (!ownsSession(sessionID)) continue;
            // Several plugin instances receive the same event; act once.
            if (!claimEvent(event.id)) continue;

            // Flush any tail that did not end on a sentence boundary.
            await flushSession(sessionID).catch(() => {});
            const wasStreaming = shared.streamed.has(sessionID);
            shared.streamed.delete(sessionID);
            shared.canceled.delete(sessionID);
            shared.sessions.delete(sessionID);
            cleanupMessages(sessionID);

            if (wasStreaming) {
              await finishSpeech(sessionID).catch(() => {});
              continue;
            }

            // Fallback for turns with no streamed text.
            if (!eligible(sessionID)) continue;

            const text = await getLastText(context, sessionID);
            if (text) await requestSpeak(text).catch(() => {});
            continue;
          }

          if (event.type === "session.revert.staged") {
            shared.canceled.add(event.data.sessionID);
            await requestStop().catch(() => {});
          }
        }
      } catch {}
    })();

    void (async () => {
      try {
        for await (const _ of voxtype()) {
          for (const sessionID of shared.streamed) {
            shared.canceled.add(sessionID);
          }
          await requestStop();
        }
      } catch {}
    })();

    return async () => {
      // Do not stop playback here: a reload (config save, plugin edit) must not
      // cut a reply mid-sentence. The detached pipe keeps playing and the next
      // instance adopts it; `stop`/`/stop` still recover the pgid from storage.
      shared.live.delete(INSTANCE);
      for (const [sessionID, owner] of shared.sessions) {
        if (owner === INSTANCE) shared.sessions.delete(sessionID);
      }
      ac.abort();
    };
  },
});
