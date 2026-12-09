// No import: Opelvable from this install's config dir. Written against the raw
// context, with a small shell helper over Bun.spawn in place of V1's `$`.

const OMARCHY_USER = "sagi";
const OMARCHY_PORT = "22";
const OMARCHY_HOST = "omarchy";

const SOUNDS = {
  permission: `${process.env.HOME ?? "/home/sagi"}/.config/opencode/sounds/ding.oga`,
  done: "/usr/share/sounds/freedesktop/stereo/bell.oga",
} as const;

const REMOTE_SOUNDS = {
  permission: "$HOME/.config/opencode/sounds/ding.oga",
  done: "/usr/share/sounds/freedesktop/stereo/bell.oga",
} as const;

type SoundKind = keyof typeof SOUNDS;

type Peer = { ip: string | null; online: boolean };

const decoder = new TextDecoder();

// Every plugin instance (one per project location) receives every event, so
// coordination lives on globalThis: the first instance to see an event id
// handles it, the rest drop it. Without this, one turn notifies once per
// loaded project.
type Shared = { events: Map<string, number> };
const shared: Shared = ((globalThis as any)[Symbol.for("bell.shared")] ??= {
  events: new Map<string, number>(),
});

function claimEvent(id: string | undefined): boolean {
  if (!id) {
    return true;
  }
  if (shared.events.has(id)) {
    return false;
  }
  const now = Date.now();
  shared.events.set(id, now);
  if (shared.events.size > 512) {
    for (const [key, seen] of shared.events) {
      if (now - seen > 60_000) {
        shared.events.delete(key);
      }
    }
  }
  return true;
}

// The host that actually has the desktop. A server on any other machine has
// notify-send installed but no display, so it has to forward over SSH.
let selfHost: string | null = null;
async function isOmarchy(): Promise<boolean> {
  if (selfHost === null) {
    selfHost = (await run(["hostname"])).trim();
  }
  return selfHost === OMARCHY_HOST;
}

// V1 injected a Bun shell (`$`); V2 does not, so run the few commands we need
// directly and never let a failure throw into the event loop.
async function run(command: string[]): Promise<string> {
  try {
    const proc = Bun.spawn(command, { stdout: "pipe", stderr: "pipe" });
    const out = await new Response(proc.stdout).text();
    await proc.exited;
    return out;
  } catch {
    return "";
  }
}

// An orch project keeps its base branch name in the committed
// .orchestration/config.json, and only the base worktree has that branch
// checked out. That is exactly the "primary branch" gate: task worktrees are
// on task branches and stay quiet.
async function onPrimaryBranch(dir: string): Promise<boolean | null> {
  try {
    const top = (await run(["git", "-C", dir, "rev-parse", "--show-toplevel"])).trim();
    if (!top) {
      return null;
    }
    const file = Bun.file(`${top}/.orchestration/config.json`);
    if (!(await file.exists())) {
      return null;
    }
    const config = await file.json().catch(() => ({}));
    const base = typeof config?.baseBranch === "string" && config.baseBranch
      ? config.baseBranch
      : "main";
    const head = (await run([
      "git", "-C", top, "rev-parse", "--abbrev-ref", "HEAD",
    ])).trim();
    return head === base;
  } catch {
    return null;
  }
}

async function resolvePeers(): Promise<Map<string, Peer>> {
  const out = new Map<string, Peer>();
  const text = await run(["tailscale", "status", "--json"]);
  if (!text) {
    return out;
  }
  try {
    const parsed = JSON.parse(text);
    for (const peer of Object.values(parsed.Peer ?? {})) {
      const p = peer as {
        DNSName: string;
        TailscaleIPs?: string[];
        Online?: boolean;
      };
      const name = (p.DNSName || "").split(".")[0];
      if (!name) {
        continue;
      }
      out.set(name, {
        ip: Array.isArray(p.TailscaleIPs) && p.TailscaleIPs.length
          ? p.TailscaleIPs[0]
          : null,
        online: !!p.Online,
      });
    }
  } catch {
    // tailscale unavailable: no targets to notify
  }
  return out;
}

export default {
  id: "bell",
  async setup(ctx: {
    location: { directory: string };
    session: { get: (input: { sessionID: string }) => Promise<any> };
    event: { subscribe: (opts?: { signal?: AbortSignal }) => AsyncIterable<any> };
  }) {
    const directory = ctx.location.directory;
    const esc = (s: string) => s.replace(/["\\]/g, "\\$&");

    const notify = async (label: string, message: string, kind: SoundKind) => {
      const text = `${label}: ${message}`;
      const sound = SOUNDS[kind];

      // This install lives on omarchy, so the notification is local. A server
      // on another host forwards it here over SSH (notify-send exists there
      // but has no display).
      if (await isOmarchy() && Bun.which("notify-send")) {
        void run(["notify-send", "OpenCode", text]);
        if (Bun.which("paplay")) {
          const dnd = (await run([
            "sh", "-c",
            "OMARCHY_PATH=/usr/share/omarchy omarchy-shell notifications isDnd",
          ])).trim();
          if (dnd !== "on") {
            void run(["paplay", sound]);
          }
        }
        return;
      }

      const peers = await resolvePeers();
      const omarchy = peers.get(OMARCHY_HOST);
      if (omarchy?.online && omarchy.ip) {
        const remote =
          `export XDG_RUNTIME_DIR=/run/user/$(id -u); ` +
          `if command -v notify-send >/dev/null 2>&1; then ` +
          `notify-send "OpenCode" "${esc(text)}"; ` +
          `else echo "${esc(text)}" >> ~/.orch-notifications.log; fi; ` +
          `if [ "$(OMARCHY_PATH=/usr/share/omarchy omarchy-shell notifications isDnd 2>/dev/null)" != "on" ] && ` +
          `command -v paplay >/dev/null 2>&1; then paplay "${REMOTE_SOUNDS[kind]}"; fi`;
        void run([
          "ssh", "-p", OMARCHY_PORT, "-o", "BatchMode=yes",
          "-o", "StrictHostKeyChecking=accept-new",
          "-o", "ConnectTimeout=3", `${OMARCHY_USER}@${omarchy.ip}`, remote,
        ]);
      }
    };

    const controller = new AbortController();
    const doneAt = new Map<string, number>();
    // Some servers emit both execution.succeeded and session.idle for one turn.
    const claimDone = (sessionId: string): boolean => {
      const now = Date.now();
      if (now - (doneAt.get(sessionId) ?? 0) < 3_000) {
        return false;
      }
      doneAt.set(sessionId, now);
      if (doneAt.size > 512) {
        const oldest = doneAt.keys().next().value;
        if (oldest !== undefined && oldest !== sessionId) {
          doneAt.delete(oldest);
        }
      }
      return true;
    };

    const handle = async (event: {
      id?: string;
      type?: string;
      data?: { sessionID?: string };
    }) => {
      if (
        event.type !== "permission.asked" &&
        event.type !== "session.execution.succeeded" &&
        event.type !== "session.idle"
      ) {
        return;
      }
      if (!claimEvent(event.id)) {
        return;
      }
      // V2 puts the event payload on `data`; V1 used `properties`.
      const sessionId = event.data?.sessionID;
      if (!sessionId) {
        return;
      }

      let isSubagent = false;
      let sessionDirectory = directory;
      try {
        const session = await ctx.session.get({ sessionID: sessionId });
        const info = session?.data ?? session;
        isSubagent = !!info?.parentID;
        const infoDirectory = info?.location?.directory ?? info?.directory;
        if (typeof infoDirectory === "string" && infoDirectory) {
          sessionDirectory = infoDirectory;
        }
      } catch {
        // Fail gracefully if the session data can't be fetched
        return;
      }

      // In an orch project only the base worktree (the primary branch) is the
      // human's; task worktrees belong to the orchestrator. Non-orch projects
      // keep the previous notify-on-every-completed-turn behaviour.
      const primary = await onPrimaryBranch(sessionDirectory);
      if (primary === false) {
        return;
      }

      const folder = sessionDirectory.split("/").at(-1)!;
      const label = folder && folder !== "." ? folder : "opencode";

      if (event.type === "permission.asked") {
        await notify(label, "Permission Required", "permission");
        return;
      }
      if (!isSubagent && claimDone(sessionId)) {
        await notify(label, "task done!", "done");
      }
    };

    void (async () => {
      for await (const event of ctx.event.subscribe({ signal: controller.signal })) {
        void handle(event).catch((e) => {
          console.error(decoder.decode(new TextEncoder().encode(`bell: ${e}`)));
        });
      }
    })();

    return () => controller.abort();
  },
};
