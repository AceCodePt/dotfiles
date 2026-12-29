import { spawn, execFileSync, type ChildProcess } from "node:child_process";
import { readdirSync, readFileSync, readlinkSync } from "node:fs";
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
  lengthScale: "0.4",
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

// Sent with every chunk so the primary can tell local from remote callers.
const SELF_NAME = selfName();
const IS_PRIMARY = SELF_NAME === PRIMARY;
// ============================================================================

const SPEAK_PIPELINE =
  [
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

/**
 * Piper drops "|" without pausing, so table cells run together. Read a row as
 * clauses separated by periods, and skip the |---|---| delimiter row.
 */
function fixTableRow(line: string): string {
  const trimmed = line.trim();
  if (!trimmed.includes("|")) return line;
  if (/^[\s:|-]+$/.test(trimmed) && trimmed.includes("-")) return "";

  const spoken = trimmed
    .replace(/\|/g, ". ")
    .replace(/^\.\s*/, "")
    .replace(/(\.\s*){2,}/g, ". ")
    .replace(/\s+/g, " ")
    .trim();

  return /[A-Za-z0-9]/.test(spoken) ? spoken : "";
}

function cleanForSpeech(raw: string): string {
  return raw
    .replace(/<(thinking|thought)>[\s\S]*?<\/\1>/gi, "")
    .replace(/```[\s\S]*?```/g, " Code block. ")
    .split("\n")
    .map(fixTableRow)
    .join(" ")
    .replace(/[`*_#]/g, "")
    .replace(/\s+/g, " ")
    .replace(/^\.\s*/, "")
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
        const line = fixTableRow(
          this.text.slice(0, end).replace(/\s+/g, " ").trim(),
        );
        if (line) lines.push(line);
        this.text = this.text.slice(end);
        continue;
      }

      // Keep audio flowing on long unpunctuated runs.
      if (this.text.length > 240) {
        const cut = this.text.lastIndexOf(" ", 240);
        if (cut > 0) {
          const line = fixTableRow(
            this.text.slice(0, cut).replace(/\s+/g, " ").trim(),
          );
          if (line) lines.push(line);
          this.text = this.text.slice(cut + 1);
          continue;
        }
      }

      break;
    }

    if (final) {
      const rest = fixTableRow(this.text.replace(/\s+/g, " ").trim());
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
  remote: boolean;
};

type Shared = {
  active: Speech | null;
  // True while Voxtype is recording, streaming or transcribing: keep Piper quiet.
  dictationActive: boolean;
  sessions: Map<string, string>;
  live: Set<string>;
  owners: Map<string, { instance: string; speak: boolean }>;
  streams: Map<string, SpeechStream>;
  messages: Map<string, Set<string>>;
  streamed: Set<string>;
  canceled: Set<string>;
  seenEvents: Set<string>;
  lastSpoken: { text: string; at: number };
  inbound: Map<string, { lastSeq: number }>;
  outbound: Map<string, { streamID: string; seq: number }>;
  deferred: Map<string, string>;
  endTimers: Map<string, ReturnType<typeof setTimeout>>;
  focusTimer: ReturnType<typeof setInterval> | null;
  dictationTimer: ReturnType<typeof setInterval> | null;
};

const shared: Shared = (() => {
  const key = Symbol.for("piper-tts.shared");
  const state = ((globalThis as any)[key] ??= {}) as Partial<Shared>;

  // The object survives plugin reloads, so older shapes may be missing fields.
  state.active ??= null;
  state.dictationActive ??= false;
  state.sessions ??= new Map();
  state.live ??= new Set();
  state.owners ??= new Map();
  state.streams ??= new Map();
  state.messages ??= new Map();
  state.streamed ??= new Set();
  state.canceled ??= new Set();
  state.seenEvents ??= new Set();
  state.lastSpoken ??= { text: "", at: 0 };
  state.inbound ??= new Map();
  state.outbound ??= new Map();
  state.deferred ??= new Map();
  state.endTimers ??= new Map();
  state.focusTimer ??= null;
  state.dictationTimer ??= null;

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

/**
 * Halts everything still owed to one session: playback, buffered sentences,
 * queued text and any pending close. Used by /stop, voxtype and revert so the
 * rest of a streamed reply never resumes mid-turn.
 */
async function cancelCore(sessionID: string): Promise<void> {
  shared.canceled.add(sessionID);
  cancelEnd(sessionID);
  shared.deferred.delete(sessionID);

  const ids = shared.messages.get(sessionID);
  if (ids) {
    for (const id of ids) {
      shared.streams.delete(id);
      shared.owners.delete(id);
    }
  }

  if (shared.active?.sessionID === sessionID) {
    await stopCore();
  }
}

/**
 * The first chunk decides whether a remote turn may start, but the user can
 * move to another window mid-reply. Watch focus while audio is playing and
 * stop as soon as the desktop leaves the terminal.
 */
function ensureFocusWatch(): void {
  if (!IS_PRIMARY || shared.focusTimer) return;
  shared.focusTimer = setInterval(() => {
    const speech = shared.active;
    if (!speech) {
      if (shared.focusTimer) {
        clearInterval(shared.focusTimer);
        shared.focusTimer = null;
      }
      return;
    }
    const runtime = getRuntimeDir();
    const visible = speech.remote
      ? isTerminalWindow(activeWindow(runtime))
      : homeVisible(runtime);
    if (!visible) {
      shared.canceled.add(speech.sessionID);
      void withLock(() => stopCore()).catch(() => {});
    }
  }, 400);
}

async function openCore(sessionID: string, remote = false): Promise<Speech | null> {
  if (shared.dictationActive) return null;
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
    remote,
  };
  shared.active = speech;
  ensureFocusWatch();

  child.on("exit", () => {
    if (shared.active?.pgid !== speech.pgid) return;
    shared.active = null;
    if (IS_PRIMARY && store) {
      void store.remove("tts/active").catch(() => {});
    }

    // Play anything that was queued behind this pipe, intact and in order.
    void withLock(async () => {
      if (shared.active) return;
      const next = shared.deferred.entries().next();
      if (next.done) return;
      const [sessionID, text] = next.value;
      shared.deferred.delete(sessionID);
      const following = await openCore(sessionID, speech.remote);
      if (!following) return;
      following.stdin?.write(text);
      scheduleEndCore(sessionID);
    }).catch(() => {});
  });

  if (IS_PRIMARY && store) {
    await store
      .set("tts/active", { pgid: speech.pgid, started: speech.started })
      .catch(() => {});
  }

  return speech;
}

async function writeCore(sessionID: string, text: string, remote = false): Promise<void> {
  if (!text || shared.dictationActive) return;

  cancelEnd(sessionID);

  const speech = shared.active;
  if (
    speech &&
    (speech.stdin?.writableEnded ||
      speech.stdin?.destroyed ||
      speech.sessionID !== sessionID)
  ) {
    // Never cut a pipe mid-sentence for another stream; queue behind it.
    const line = text.endsWith("\n") ? text : `${text}\n`;
    shared.deferred.set(
      sessionID,
      (shared.deferred.get(sessionID) ?? "") + line,
    );
    shared.streamed.add(sessionID);
    return;
  }

  const target = speech ?? (await openCore(sessionID, remote));
  if (!target) return;

  shared.streamed.add(sessionID);
  target.stdin?.write(text.endsWith("\n") ? text : `${text}\n`);
}

function cancelEnd(sessionID: string): void {
  const timer = shared.endTimers.get(sessionID);
  if (timer) {
    clearTimeout(timer);
    shared.endTimers.delete(sessionID);
  }
}

function scheduleEndCore(sessionID: string, delay = 1000): void {
  cancelEnd(sessionID);
  const timer = setTimeout(() => {
    shared.endTimers.delete(sessionID);
    void withLock(() => endCore(sessionID)).catch(() => {});
  }, delay);
  shared.endTimers.set(sessionID, timer);
}

async function endCore(sessionID: string): Promise<void> {
  const speech = shared.active;
  if (speech && speech.sessionID === sessionID) {
    speech.stdin?.end();
  }
}

function outboundFor(sessionID: string): {
  streamID: string;
  seq: number;
} {
  let out = shared.outbound.get(sessionID);
  if (!out) {
    out = {
      streamID: `${sessionID}:${Date.now()}:${Math.random()
        .toString(36)
        .slice(2)}`,
      seq: 0,
    };
    shared.outbound.set(sessionID, out);
  }
  return out;
}

async function sendChunk(
  sessionID: string,
  text: string,
  done = false,
): Promise<void> {
  const out = outboundFor(sessionID);
  out.seq += 1;
  await callPrimary("chunk", {
    sessionID,
    streamID: out.streamID,
    seq: out.seq,
    text,
    done,
    origin: SELF_NAME,
  });
  if (done) shared.outbound.delete(sessionID);
}

async function writeRoute(sessionID: string, text: string, remote = false): Promise<void> {
  if (!text || shared.dictationActive) return;
  shared.streamed.add(sessionID);
  if (IS_PRIMARY) return writeCore(sessionID, text, remote);
  return sendChunk(sessionID, text);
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
    if (shared.canceled.has(sessionID)) return;
    if (text) await writeRoute(sessionID, text).catch(() => {});
  });
}

async function flushSession(sessionID: string): Promise<void> {
  await withLock(async () => {
    const ids = shared.messages.get(sessionID);
    if (!ids) return;
    if (shared.canceled.has(sessionID)) {
      for (const messageID of ids) {
        shared.streams.delete(messageID);
        shared.owners.delete(messageID);
      }
      return;
    }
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
  if (shared.dictationActive) return;
  const cleaned = cleanForSpeech(text);
  if (!cleaned) return;

  // One-shot speech (the /talk command and the fallback path) has no streaming
  // gate of its own, so it must not start when the desktop is on another app.
  if (!isTerminalWindow(activeWindow(getRuntimeDir()))) return;

  await withLock(async () => {
    const now = Date.now();
    if (cleaned === shared.lastSpoken.text && now - shared.lastSpoken.at < 1500)
      return;
    shared.lastSpoken.text = cleaned;
    shared.lastSpoken.at = now;

    const speech = await openCore("one-shot", true);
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
          streamID: { type: "string" },
          seq: { type: "integer" },
          text: { type: "string" },
          done: { type: "boolean" },
          origin: { type: "string" },
        },
        required: ["sessionID", "streamID", "seq", "text"],
        additionalProperties: false,
      },
      output: EmptyOutput,
    },
    stop: {
      input: {
        type: "object",
        properties: { sessionID: { type: "string" } },
        additionalProperties: false,
      },
      output: EmptyOutput,
    },
  },
  events: {},
});

function callPrimaryOnce(method: string, input: unknown): Promise<void> {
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
        "-o",
        "ServerAliveInterval=15",
        "-o",
        "ControlMaster=auto",
        "-o",
        "ControlPath=/tmp/piper-tts-%C",
        "-o",
        "ControlPersist=60",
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
        reject(new Error(`ssh ${SSH_TARGET} exited ${code}: ${stderr.trim()}`));
    });
  });
}

async function callPrimary(method: string, input: unknown): Promise<void> {
  try {
    return await callPrimaryOnce(method, input);
  } catch (error) {
    // A lost chunk would be a silent gap; retry once on the idempotent path.
    if (method !== "chunk") throw error;
    await callPrimaryOnce(method, input);
  }
}

async function requestSpeak(text: string): Promise<void> {
  if (IS_PRIMARY) return speakText(text);
  await withLock(() => callPrimary("speak", { text }));
}

async function streamSpeech(sessionID: string, text: string): Promise<void> {
  if (!text) return;
  await withLock(() => writeRoute(sessionID, text));
}

async function finishSpeech(sessionID: string): Promise<void> {
  await withLock(async () => {
    if (IS_PRIMARY) return scheduleEndCore(sessionID);
    if (!shared.outbound.has(sessionID)) return;
    return sendChunk(sessionID, "", true);
  });
}

async function requestStop(sessionID?: string): Promise<void> {
  if (sessionID) {
    shared.canceled.add(sessionID);
    shared.deferred.delete(sessionID);
    // End this outbound stream; the next turn starts a fresh one with seq 1.
    shared.outbound.delete(sessionID);
  }
  await withLock(async () => {
    if (IS_PRIMARY) {
      return sessionID ? cancelCore(sessionID) : stopCore();
    }
    return callPrimary("stop", sessionID ? { sessionID } : {});
  });
}

function getRuntimeDir(): string {
  return (
    process.env.XDG_RUNTIME_DIR || `/run/user/${process.getuid?.() ?? 1000}`
  );
}

type ActiveWindow = {
  address?: string;
  class?: string;
  tags?: string[];
  pid?: number;
};

function activeWindow(runtimeDir: string): ActiveWindow | null {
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

    return JSON.parse(raw) as ActiveWindow;
  } catch {
    return null;
  }
}

function isTerminalWindow(win: ActiveWindow | null): boolean {
  return (
    !!win &&
    (win.class === "Alacritty" ||
      (Array.isArray(win.tags) &&
        win.tags.some(
          (t) => typeof t === "string" && t.startsWith("terminal"),
        )))
  );
}

// ============================================================================
// Identity: where this plugin lives on the desktop
//
// The plugin cannot see the terminal that hosts it, but it can compute a static
// home once: the tmux pane it was launched in, or the process tree it belongs
// to. Every focus check then compares that home against what is focused now, so
// nothing has to be captured when a prompt is sent.
// ============================================================================
function readProc(path: string): string {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return "";
  }
}

function parentOf(pid: number): number {
  const raw = readProc(`/proc/${pid}/stat`);
  const i = raw.lastIndexOf(")");
  if (i < 0) return 0;
  return Number(raw.slice(i + 2).split(" ")[1]) || 0;
}

function childPids(pid: number): number[] {
  const raw = readProc(`/proc/${pid}/task/${pid}/children`).trim();
  return raw ? raw.split(/\s+/).map(Number).filter((n) => n > 0) : [];
}

/** This process and every ancestor, nearest first. */
function ancestorsOf(pid: number): number[] {
  const out: number[] = [];
  const seen = new Set<number>();
  let cur = pid;
  while (cur > 1 && !seen.has(cur)) {
    seen.add(cur);
    out.push(cur);
    cur = parentOf(cur);
  }
  return out;
}

function descendantsOf(pid: number, maxDepth = 5): number[] {
  const out: number[] = [];
  let frontier = [pid];
  for (let depth = 0; depth < maxDepth && frontier.length; depth += 1) {
    const next: number[] = [];
    for (const parent of frontier) {
      for (const child of childPids(parent)) {
        if (out.includes(child)) continue;
        out.push(child);
        next.push(child);
      }
    }
    frontier = next;
  }
  return out;
}

const SELF_TREE = ancestorsOf(process.pid);
const SELF_ANCESTORS = new Set(SELF_TREE);

/** tmux socket path out of "$TMUX" ("/tmp/tmux-1000/default,7559,0"). */
function tmuxSocketPath(): string {
  const raw = process.env.TMUX ?? "";
  const last = raw.lastIndexOf(",");
  if (last < 0) return raw;
  const prev = raw.lastIndexOf(",", last - 1);
  return prev > 0 ? raw.slice(0, prev) : raw;
}

const TMUX_SOCKET = tmuxSocketPath();

/**
 * The pane this plugin was started in. Fixed for the process lifetime, which is
 * what makes the gate stateless: no prompt-time anchor is needed.
 */
/** tmux env without the variables that override target resolution. */
function tmuxEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.TMUX;
  delete env.TMUX_PANE;
  return env;
}

const HOME_PANE = (() => {
  const pane = (process.env.TMUX_PANE ?? "").trim();
  if (!pane || !TMUX_SOCKET) return "";
  try {
    const raw = execFileSync(
      "tmux",
      ["-S", TMUX_SOCKET, "display-message", "-p", "-t", pane, "#{pane_id}"],
      { encoding: "utf8", timeout: 500, env: tmuxEnv() },
    ).trim();
    return raw || "";
  } catch {
    return "";
  }
})();

/** True when some ancestor of this process owns a pty (a terminal hosts us). */
const HOSTED_BY_TERMINAL = SELF_TREE.some((pid) => {
  try {
    return readlinkSync(`/proc/${pid}/fd/0`).startsWith("/dev/pts/");
  } catch {
    return false;
  }
});

function tmuxClients(): { pid: number; tty: string; session: string }[] {
  try {
    return execFileSync(
      "tmux",
      [
        "-S",
        TMUX_SOCKET,
        "list-clients",
        "-F",
        "#{client_pid}<<>>#{client_tty}<<>>#{client_session}",
      ],
      { encoding: "utf8", timeout: 500, env: tmuxEnv() },
    )
      .split("\n")
      .filter((line) => line.trim())
      .map((line) => {
        const [pid, tty, session] = line.trim().split("<<>>");
        return { pid: Number(pid), tty, session };
      })
      .filter((client) => client.pid > 0 && !!client.tty && !!client.session);
  } catch {
    return [];
  }
}

/** The pane a window is currently displaying, or null if it shows no client. */
function focusedPane(win: ActiveWindow): string | null {
  if (!TMUX_SOCKET || !win.pid) return null;
  const tree = new Set([win.pid, ...descendantsOf(win.pid)]);
  const client = tmuxClients().find((c) => tree.has(c.pid));
  if (!client) return null;
  try {
    // Target the session, not the client: TMUX_PANE in the environment would
    // otherwise override the client and answer with the wrong pane.
    return (
      execFileSync(
        "tmux",
        [
          "-S",
          TMUX_SOCKET,
          "display-message",
          "-p",
          "-t",
          client.session,
          "#{pane_id}",
        ],
        { encoding: "utf8", timeout: 500, env: tmuxEnv() },
      ).trim() || null
    );
  } catch {
    return null;
  }
}

function findNvimSockets(runtimeDir: string): string[] {
  const found: string[] = [];
  for (const dir of [runtimeDir, `${runtimeDir}/nvim`]) {
    try {
      for (const file of readdirSync(dir)) {
        if (file.startsWith("nvim.")) found.push(`${dir}/${file}`);
      }
    } catch {}
  }
  return found;
}

/**
 * The terminal_job_pid of the buffer Neovim is showing right now, or 0 when it
 * is not on a terminal buffer. This has to be read at prompt time: one server
 * can serve several TUIs, so the server's own process tree does not say which
 * buffer the user is looking at.
 */
function getActiveNvimTermPid(runtimeDir: string): number {
  const sockets = process.env.NVIM
    ? [process.env.NVIM]
    : findNvimSockets(runtimeDir);
  for (const socket of sockets) {
    try {
      const raw = execFileSync(
        "nvim",
        [
          "--server",
          socket,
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

/** Is the terminal hosting this plugin the one on screen right now? */
function homeVisible(runtimeDir: string): boolean {
  const win = activeWindow(runtimeDir);
  if (!isTerminalWindow(win)) return false;

  if (HOME_PANE) {
    // Under tmux: the focused window must show our pane. Covers switching tmux
    // windows or sessions inside the same terminal window.
    if (focusedPane(win as ActiveWindow) !== HOME_PANE) return false;
  } else if (!HOSTED_BY_TERMINAL) {
    // Detached server: no terminal to compare against, so only require that
    // some terminal is focused (the old, looser rule).
    return true;
  } else if (win?.pid && !SELF_ANCESTORS.has(win.pid)) {
    // No tmux: the focused window must be the one whose process tree we are in.
    return false;
  }

  return true;
}

function isDictationState(state: unknown): boolean {
  return state === "recording" || state === "streaming" || state === "transcribing";
}

function readVoxtypeState(): string {
  try {
    return (
      readFileSync(`${getRuntimeDir()}/voxtype/state`, "utf8").trim() || "idle"
    );
  } catch {
    // The daemon removes its runtime directory on restart; missing state means
    // idle, not "keep the last state".
    return "stopped";
  }
}

/**
 * Watch Voxtype's state file directly instead of relying on a single
 * `voxtype status --follow` child. That child sets an inotify watch on the
 * runtime directory and goes permanently blind when systemd removes and
 * recreates it on `voxtype.service` restart (RuntimeDirectory=voxtype).
 * Polling the tiny state file survives restarts, reloads and a missing daemon.
 */
function ensureDictationWatch(): void {
  if (shared.dictationTimer) return;

  let last = "";

  const check = () => {
    const state = readVoxtypeState();
    if (state === last) return;

    const active = isDictationState(state);
    const wasActive = isDictationState(last);
    last = state;
    shared.dictationActive = active;

    if (active && !wasActive) {
      void stopForDictation();
    }
  };

  // Seed without firing a stop for a session that was already recording before
  // this plugin instance started.
  last = readVoxtypeState();
  shared.dictationActive = isDictationState(last);
  shared.dictationTimer = setInterval(check, 200);
}

async function stopForDictation(): Promise<void> {
  // Dictation starts: halt the rest of every streamed reply, not just the
  // audio that happens to be playing right now.
  const sessions = new Set(shared.streamed);
  if (shared.active) sessions.add(shared.active.sessionID);
  for (const sessionID of sessions) {
    await requestStop(sessionID).catch(() => {});
  }
  // Also recover a detached pipe left in plugin storage by a previous process.
  await withLock(() => stopCore()).catch(() => {});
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
      if (!IS_PRIMARY) return true;
      if (!homeVisible(runtimeDir)) { return false; }

      // The pane check sees the terminal; only the bound nvim buffer tells us
      // whether the tab that hosted the prompt is still the one on screen.
      const boundJob = sessionToTermPid.get(sessionID);
      if (!boundJob) { return true; }
      const now = getActiveNvimTermPid(runtimeDir);
      return now === boundJob;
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
        const data = input as {
          sessionID?: unknown;
          streamID?: unknown;
          seq?: unknown;
          text?: unknown;
          done?: unknown;
          origin?: unknown;
        };
        if (
          typeof data?.sessionID !== "string" ||
          typeof data.streamID !== "string" ||
          typeof data.seq !== "number"
        )
          return {};

        const sessionID = data.sessionID;
        const streamID = data.streamID;
        const seq = data.seq;
        const text = typeof data.text === "string" ? data.text : "";
        const done = data.done === true;
        const origin = typeof data.origin === "string" ? data.origin : "";

        await withLock(async () => {
          const isNewStream = !shared.inbound.has(streamID);
          const state = shared.inbound.get(streamID) ?? { lastSeq: -1 };
          if (seq <= state.lastSeq) return; // duplicate or replayed

          // A new stream means a new turn; clear a cancellation from the last one.
          if (isNewStream) shared.canceled.delete(sessionID);

          state.lastSeq = seq;
          shared.inbound.set(streamID, state);
          if (shared.inbound.size > 64) {
            const oldest = shared.inbound.keys().next().value;
            if (oldest !== undefined && oldest !== streamID)
              shared.inbound.delete(oldest);
          }

          if (shared.canceled.has(sessionID)) {
            if (done) shared.inbound.delete(streamID);
            return;
          }

          // A remote caller cannot see the primary's screen, so the focus gate
          // has to run here. Check at the first chunk so a turn that starts
          // while another window is focused plays nothing; the focus watchdog
          // keeps checking while audio plays so switching away mid-reply also
          // stops it. Streams without an origin (older callers) are treated as
          // remote.
          if (isNewStream && IS_PRIMARY && origin !== PRIMARY) {
            if (!isTerminalWindow(activeWindow(getRuntimeDir()))) {
              shared.canceled.add(sessionID);
              if (done) shared.inbound.delete(streamID);
              return;
            }
          }

          if (text) await writeRoute(sessionID, text, origin !== PRIMARY);
          if (done) {
            shared.inbound.delete(streamID);
            scheduleEndCore(sessionID);
          }
        });
        return {};
      },
      stop: async (input) => {
        const sessionID = (input as { sessionID?: unknown } | undefined)
          ?.sessionID;
        await requestStop(typeof sessionID === "string" ? sessionID : undefined);
        return {};
      },
    });

    const ac = new AbortController();
    // Neovim buffer that hosted each session's prompt; one server can serve
    // several TUIs, so this has to be captured rather than derived.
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
          await requestStop(input.sessionID);
        },
      });
    });

    void (async () => {
      try {
        for await (const event of context.event.subscribe({
          signal: ac.signal,
        })) {
          if (event.type === "session.execution.started") {
            const sessionID = event.data.sessionID;
            shared.sessions.set(sessionID, INSTANCE);
            shared.canceled.delete(sessionID);
            shared.streamed.delete(sessionID);
            shared.outbound.delete(sessionID);
            const job = getActiveNvimTermPid(getRuntimeDir());
            if (job > 0) sessionToTermPid.set(sessionID, job);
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
            shared.canceled.delete(sessionID);
            shared.sessions.delete(sessionID);
            cleanupMessages(sessionID);
            sessionToTermPid.delete(sessionID);
            continue;
          }

          if (event.type === "session.execution.succeeded") {
            const sessionID = event.data.sessionID;
            if (!ownsSession(sessionID)) continue;
            // Several plugin instances receive the same event; act once.
            if (!claimEvent(event.id)) continue;

            // Flush any tail that did not end on a sentence boundary.
            await flushSession(sessionID).catch(() => {});
            const wasCanceled = shared.canceled.has(sessionID);
            const wasStreaming = shared.streamed.has(sessionID);
            shared.streamed.delete(sessionID);
            shared.canceled.delete(sessionID);
            shared.sessions.delete(sessionID);
            cleanupMessages(sessionID);
            sessionToTermPid.delete(sessionID);

            if (wasStreaming) {
              await finishSpeech(sessionID).catch(() => {});
            }
            if (wasCanceled || wasStreaming) continue;

            // Fallback for turns with no streamed text.
            if (!eligible(sessionID)) continue;

            const text = await getLastText(context, sessionID);
            if (text) await requestSpeak(text).catch(() => {});
            continue;
          }

          if (event.type === "session.revert.staged") {
            const sessionID = event.data.sessionID;
            await requestStop(sessionID).catch(() => {});
            // Undo should silence whatever is being read, including a one-shot
            // reply whose playback is not tagged with the session ID.
            await withLock(() => stopCore()).catch(() => {});
          }
        }
      } catch {}
    })();

    ensureDictationWatch();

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
