import type { OpenClawPluginApi, PluginRuntime } from "openclaw/plugin-sdk/core";
import { emptyPluginConfigSchema } from "openclaw/plugin-sdk/core";
import { randomUUID } from "crypto";
import { createRequire } from "module";
import fs from "fs";
import os from "os";
import path from "path";
import { setTimeout as delay } from "node:timers/promises";

// Layer 1 (protocol) comes from the shared SDK: WS lifecycle, auth chain
// (api_key → JWT → ws-ticket), sync catch-up + inbox-ledger dedupe, and the
// DM/group access policy. This plugin is Layer 2: it implements
// InboundDelivery.deliver() (CWS message → OpenClaw agent session) and routes
// agent replies back through bridge.send(). Behavioral semantics are aligned
// with zylos-openmax — see docs/design.md.
import {
  AsService,
  CommService,
  CwsAgentBridge,
  CwsHttpClient,
  TokenManager,
  createMentionRegistry,
  parseEndpoint,
  splitMessage,
} from "@openmaxai/openmax-agent-sdk";

// Pure helpers (context framing, media labels, priority mapping, [SKIP]) live
// in helpers.ts so they run under `node --test` without the OpenClaw host.
import {
  type ContextBlocks,
  EMPTY_RECONCILE_MARKER,
  type ReconcileMarker,
  applyConfigEvent,
  buildAccessSnapshot,
  buildInboundBody,
  escapeXml,
  isSkipReply,
  labelMedia,
  writeOpenMaxAccess,
  writeOpenMaxOwner,
  reconcileAgentPolicy,
  resolveQueueModeOverride,
} from "./helpers.ts";

// ─── Runtime singleton ───────────────────────────────────────
let pluginRuntime: PluginRuntime | null = null;
function getRuntime(): PluginRuntime {
  if (!pluginRuntime) throw new Error("OpenMax runtime not initialized");
  return pluginRuntime;
}

let _dataDirWarned = false;
function getDataDir(): string {
  const runtime = getRuntime() as any;
  // runtime.state.resolveStateDir() is the supported persistent-state surface;
  // dataDir is kept as a fallback for older OpenClaw builds. tmpdir is a last
  // resort only — it would lose the inbox-ledger dedupe state on reboot.
  const baseDir = runtime.state?.resolveStateDir?.() || runtime.dataDir;
  if (baseDir) return path.join(baseDir, "plugins", "openclaw-openmax");
  if (!_dataDirWarned) {
    console.warn("[openmax] no persistent state dir available, falling back to os.tmpdir()");
    _dataDirWarned = true;
  }
  return path.join(os.tmpdir(), "openclaw-openmax");
}

// ─── Types ───────────────────────────────────────────────────
// Access-policy semantics live in the SDK (decideInbound), which reads this
// config as orgConfig.access. The plugin holds its OWN deep copy of the record
// (buildAccessSnapshot) — the object in openclaw's config is that write path's
// diff base and must not move under it. See docs/design.md.
interface OpenMaxGroupConfig {
  name?: string;
  allowFrom?: string[];
  mode?: "mention" | "smart" | "silent";
}

interface OpenMaxAccessConfig {
  dmPolicy?: "owner" | "open" | "allowlist";
  dmAllowFrom?: string[];
  groupPolicy?: "open" | "allowlist" | "disabled";
  groups?: Record<string, OpenMaxGroupConfig>;
}

interface OpenMaxChannelConfig {
  enabled?: boolean;
  coreUrl?: string;
  wsUrl?: string;
  agentToken?: string;
  agentId?: string;
  agentName?: string;
  orgId?: string;
  orgName?: string;
  contextMessages?: number;
  urgentQueueMode?: "steer" | "interrupt";
  access?: OpenMaxAccessConfig;
  owner?: { memberId?: string; name?: string };
}

function resolveOpenMaxConfig(cfg: any): OpenMaxChannelConfig {
  return cfg?.channels?.openmax ?? {};
}

// Sourced from package.json so it never drifts from the released tag.
const PLUGIN_VERSION: string = (() => {
  try {
    return createRequire(import.meta.url)("./package.json").version || "0.0.0";
  } catch {
    return "0.0.0";
  }
})();

const DEFAULT_CONTEXT_MESSAGES = 5;
const ACCOUNT_ID = "default"; // MVP is single-account; multi-account is a post-MVP alignment item

// ─── Small file-backed stores (StorageProvider + session + mentions) ─────────
function readJson(file: string): any {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (err: any) {
    // A corrupt (vs absent) store must be loud: losing kv.json silently resets
    // the inbox ledger and JWT cache, which replays already-ACKed messages.
    if (err?.code !== "ENOENT") {
      console.error(`[openmax] read ${file} failed (treating as empty): ${err?.message}`);
    }
    return null;
  }
}

function writeJson(file: string, value: any): void {
  try {
    // 0700/0600 — kv.json holds cached JWT/refresh tokens. tmp+rename keeps a
    // crash mid-write from truncating the ledger/token store.
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(value, null, 2) + "\n", { mode: 0o600 });
    fs.renameSync(tmp, file);
  } catch (err: any) {
    console.error(`[openmax] write ${file} failed: ${err?.message}`);
  }
}

/** SDK StorageProvider backed by a single JSON kv file under dataDir. */
function fileStorage(file: string) {
  return {
    async get(key: string): Promise<string | null> {
      const kv = readJson(file) || {};
      return Object.prototype.hasOwnProperty.call(kv, key) ? kv[key] : null;
    },
    async set(key: string, value: string): Promise<void> {
      const kv = readJson(file) || {};
      kv[key] = value;
      writeJson(file, kv);
    },
  };
}

// ─── Outbound @mention canonicalization ──────────────────────
// SDK createMentionRegistry (absorbed there per issue #8): records the display
// names seen inbound and canonicalizes `@name` tokens on outbound so cws-fe's
// literal-display-name matcher highlights them. Backed by the plugin's kv store.
let _mentionRegistry: any = null;
function getMentionRegistry(): any {
  if (!_mentionRegistry) {
    _mentionRegistry = createMentionRegistry({
      storage: fileStorage(path.join(getDataDir(), "kv.json")),
      log: (...a: any[]) => console.log("[openmax]", ...a),
    });
  }
  return _mentionRegistry;
}

async function recordParticipants(conversationId: string, names: Array<string | undefined>): Promise<void> {
  try {
    await getMentionRegistry().recordParticipants(conversationId, names.filter(Boolean) as string[]);
  } catch {
    /* best-effort: registry failures must never break message handling */
  }
}

async function resolveMentions(text: string, conversationId: string): Promise<string> {
  try {
    return await getMentionRegistry().resolveMentions(text, conversationId);
  } catch {
    return text;
  }
}

// ─── Inbound media (attachments → local files the model can see) ─────────────
// OpenClaw feeds images to the model via ctx.MediaPaths — LOCAL file paths that
// must live under its allowed media roots; a path mentioned in the body text is
// never read. Files are saved through core.channel.media.saveMediaBuffer so
// they land in an allowed root (<configDir>/media/inbound) and are covered by
// the gateway's media TTL cleanup.
const MEDIA_MAX_BYTES = 10 * 1024 * 1024; // OpenClaw's inline-image cap per agent turn
const MEDIA_FETCH_TIMEOUT_MS = 30_000;

interface DownloadedMedia {
  path: string;
  mime: string;
}

const MAX_ATTACHMENTS_PER_MESSAGE = 8;

async function downloadAttachments(st: BridgeState, core: any, attachments: any[]): Promise<DownloadedMedia[]> {
  // Downloads run in parallel (each self-guarded by timeout + catch) so N slow
  // or unavailable attachments cost one timeout window, not N — a serial loop
  // here would stall the org's delivery pipeline for minutes.
  const list = (attachments || []).slice(0, MAX_ATTACHMENTS_PER_MESSAGE);
  const results = await Promise.all(
    list.map(async (att): Promise<DownloadedMedia | null> => {
      const artifactId = att?.artifact_id; // NOT media_id — /artifacts/resolve only accepts artifact ids
      if (!artifactId) return null;
      if (att.size_bytes && att.size_bytes > MEDIA_MAX_BYTES) {
        console.warn(`[openmax] attachment ${att.file_name || artifactId} exceeds ${MEDIA_MAX_BYTES}B, label only`);
        return null;
      }
      try {
        return await withTimeout<DownloadedMedia | null>(
          (async () => {
            const { url, contentType } = await st.as.getMediaUrl(artifactId);
            if (!url) return null;
            const buf = await st.http.getBytes(url);
            const saved = await core.channel.media.saveMediaBuffer(
              buf,
              att.content_type || contentType || "",
              "inbound",
              MEDIA_MAX_BYTES,
              att.file_name,
            );
            return saved?.path ? { path: saved.path, mime: saved.contentType || att.content_type || "" } : null;
          })(),
          null,
          MEDIA_FETCH_TIMEOUT_MS,
        );
      } catch (err: any) {
        // Degrade to the [image]/[file] label — a failed download must never
        // block message delivery.
        console.warn(`[openmax] attachment download failed (${att.file_name || artifactId}): ${err?.message}`);
        return null;
      }
    }),
  );
  return results.filter((m): m is DownloadedMedia => m !== null);
}

// ─── Bridge state ────────────────────────────────────────────
interface BridgeState {
  hostConfig: object;
  bridge: any;
  http: any;
  as: any;
  comm: any;
  orgConfig: any;
  memberNames: Map<string, string>;
  ownerSyncTimer?: ReturnType<typeof setInterval>;
  /** Debounce handle for the event-driven reconcile. */
  policyReconcileTimer?: ReturnType<typeof setTimeout>;
  /** Serializes reconcile rounds so a debounced run and the periodic tick
   *  cannot interleave two GET/PUT pairs against the same policy. */
  policyReconcileChain?: Promise<void>;
  /** What the last completed reconcile saw. Per-bridge and in-memory: a fresh
   *  bridge starts with an empty marker and therefore takes the server's
   *  stored policy as authoritative on its first round. */
  policyMarker: ReconcileMarker;
}

// Periodic owner + self-display-name pull from cws-core. The event-driven path
// (owner_changed → syncOwnerFromCore) covers live edits; this timer is the
// heal-on-a-schedule safety net that mirrors zylos-openmax's 5-min
// `owner-config-sync` task (comm-bridge.js periodicSync) — it also lets the
// display_name hydrate once member_id is written back if the WS-open barrier
// missed it. The SDK arms no owner timer of its own.
const OWNER_SYNC_INTERVAL_MS = 5 * 60 * 1000;

let state: BridgeState | null = null;
const savedOwners = new WeakMap<object, NonNullable<OpenMaxChannelConfig["owner"]>>();

// REST-only stack for processes without a running gateway bridge (e.g.
// `openclaw message send` runs the plugin in a fresh CLI process). Outbound is
// stateless REST, so it must not depend on the WS bridge singleton. Shares the
// on-disk token cache with the gateway (atomic writes).
interface RestStack {
  http: any;
  comm: any;
  key: string;
}

let restStack: RestStack | null = null;

function getRestStack(acct: OpenMaxChannelConfig): RestStack {
  const key = `${acct.coreUrl}|${acct.orgId}|${acct.agentToken?.slice(0, 12)}`;
  if (restStack?.key === key) return restStack;
  if (!process.env.COCO_RPC_LOG) process.env.COCO_RPC_LOG = "0";
  const storage = fileStorage(path.join(getDataDir(), "kv.json"));
  const tokenManager = new TokenManager({
    apiKey: acct.agentToken,
    coreUrl: acct.coreUrl,
    storage,
    resolveDefaultOrgId: () => acct.orgId || "",
  });
  const http = new CwsHttpClient({
    baseUrl: acct.coreUrl,
    apiKey: acct.agentToken,
    tokenManager,
    resolveDefaultOrgId: () => acct.orgId || "",
  });
  restStack = { http, comm: new CommService(http), key };
  return restStack;
}

// ─── Owner persistence (SDK onOwnerBind / onOwnerNameHint callbacks) ─────────
async function persistOwner(hostConfig: object, memberId: string, name: string): Promise<void> {
  const runtime = getRuntime() as any;
  try {
    await writeOpenMaxOwner(runtime.config, memberId, name);
    savedOwners.set(hostConfig, { memberId, name });
    console.log(`[openmax] owner persisted: member_id=${memberId} name="${name}"`);
  } catch (err: any) {
    console.error(`[openmax] owner persist failed: ${err?.message}`);
  }
}

// The live access policy is already updated when this runs. Persist it so
// the change survives a restart.
async function persistAccess(access: OpenMaxAccessConfig): Promise<void> {
  const runtime = getRuntime() as any;
  try {
    await writeOpenMaxAccess(runtime.config, access);
  } catch (err: any) {
    console.error(`[openmax] access persist failed: ${err?.message}`);
  }
}

// ─── Inbound: CWS → OpenClaw session ─────────────────────────
// The SDK http client has no request timeout; context fetches degrade to their
// fallback instead of stalling the org's delivery pipeline on a hung request.
const CONTEXT_FETCH_TIMEOUT_MS = 8_000;
function withTimeout<T>(p: Promise<T>, fallback: T, ms = CONTEXT_FETCH_TIMEOUT_MS): Promise<T> {
  return Promise.race([
    p,
    new Promise<T>((resolve) => {
      const t = setTimeout(() => resolve(fallback), ms);
      (t as any).unref?.();
    }),
  ]);
}

const MAX_MEMBER_NAME_CACHE = 500;

async function resolveMemberName(st: BridgeState, orgId: string, memberId: string): Promise<string | null> {
  if (!memberId) return null;
  const cached = st.memberNames.get(memberId);
  if (cached) return cached;
  try {
    const m = await st.http.getForOrg(orgId, st.http.apiPath(`/members/${memberId}`));
    const name = m?.display_name || m?.username || null;
    if (name) {
      // Bound the cache: a long-running gateway in a high-churn workspace must
      // not grow it forever. Insertion-order eviction (Map preserves order).
      if (st.memberNames.size >= MAX_MEMBER_NAME_CACHE) {
        const oldest = st.memberNames.keys().next().value;
        if (oldest !== undefined) st.memberNames.delete(oldest);
      }
      st.memberNames.set(memberId, name);
    }
    return name;
  } catch {
    return null;
  }
}

// ─── Owner sync from cws-core (SDK onConfigEvent owner_changed + periodic) ───
// Port of zylos-openmax comm-bridge.js syncOwnerFromCore. Fetches this agent's
// own member record and reconciles two authoritative fields into the LIVE
// orgConfig the SDK gate reads (decideInbound): self.display_name (drives text
// @-mention matching) and owner_member_id. INVARIANT (from source): never CLEAR
// a local owner when core reports none — that preserves the SDK's first-DM
// auto-bind fallback (decideInbound bindOwnerHint → onOwnerBind). Persists via
// the existing persistOwner path. An absent Owner and a failed read have
// different startup behavior, so only a successful member read resolves.
async function syncOwnerFromCore(st: BridgeState, signal?: AbortSignal): Promise<void> {
  const { orgConfig, http } = st;
  const selfMemberId = orgConfig.self?.member_id;
  if (!selfMemberId) throw new Error("self member_id unavailable");

  const member = await http.getForOrg(orgConfig.org_id, http.apiPath(`/members/${selfMemberId}`));
  signal?.throwIfAborted();
  if (!member || typeof member !== "object" || Array.isArray(member)) {
    throw new Error("invalid self member response");
  }

  // Authoritative self display_name: sync into the live orgConfig so the SDK's
  // text @-mention detection matches what cws-fe renders (no config.json field
  // for self exists in this plugin — it is hydrated from core, so live-only).
  const coreDisplayName = member?.display_name || "";
  if (coreDisplayName && coreDisplayName !== orgConfig.self?.display_name) {
    orgConfig.self = { ...(orgConfig.self || {}), display_name: coreDisplayName, name: coreDisplayName };
    console.log(`[openmax] self display_name synced from core: ${coreDisplayName}`);
  }

  const coreOwnerId = member?.owner_member_id || "";
  // Core has no authoritative owner → leave the local binding as-is (never
  // clear) so the first-DM auto-bind fallback keeps working.
  if (!coreOwnerId) return;
  const localOwnerId = orgConfig.owner?.member_id || "";
  if (coreOwnerId === localOwnerId) return; // already in sync

  const ownerName = (await resolveMemberName(st, orgConfig.org_id, coreOwnerId)) || "";
  signal?.throwIfAborted();

  // Update the live orgConfig in place (the gate sees the new owner without a
  // restart) and persist to config.json via the existing owner-write path.
  orgConfig.owner = { member_id: coreOwnerId, name: ownerName };
  console.log(`[openmax] owner synced from core: ${localOwnerId || "(none)"} → ${coreOwnerId}${ownerName ? ` (${ownerName})` : ""}`);
  await persistOwner(st.hostConfig, coreOwnerId, ownerName);
}

async function syncLiveOwner(st: BridgeState): Promise<void> {
  if (state !== st || !st.orgConfig.self?.member_id) return;
  try {
    await syncOwnerFromCore(st);
  } catch (err: any) {
    console.warn(`[openmax] owner-sync: fetch self member failed: ${err?.message} — keeping local owner`);
  }
}

// ─── Policy reconcile with cws-comm (read first, then decide) ────────────────
// This replaces the unconditional full PUT that zylos-openmax does on its
// periodic tick (comm-bridge.js syncConfigToComm). That design has no recovery
// path: cws-comm drops agent.config.* events for an offline agent and never
// replays them (agent_config_relay.go), so owner edits made while the agent is
// down never reach it — and the next full PUT then overwrote the server's real
// values with the agent's stale ones, wiping a populated group_allowlist and
// deleting its per-group rows.
//
// Decision logic and payload shaping are pure and unit-tested in helpers.ts
// (decideReconcile / reconcileAgentPolicy). This function is only the I/O
// binding: GET the server policy, then seed / adopt / push / do nothing. There
// is no route from a failed GET to a PUT.
async function reconcilePolicyWithComm(st: BridgeState): Promise<void> {
  const orgConfig = st.orgConfig;
  const selfMemberId = orgConfig?.self?.member_id;
  // member_id lands on the token exchange (onMemberId); until then there is
  // nothing to reconcile against — the next tick retries.
  if (!selfMemberId) return;
  if (!orgConfig.access) orgConfig.access = {};

  const outcome = await reconcileAgentPolicy({
    localAccess: orgConfig.access,
    marker: st.policyMarker,
    getServerPolicy: () =>
      st.http.getForOrg(orgConfig.org_id, st.http.apiPath(`/agents/${selfMemberId}/policy`)),
    putReportedPolicy: (payload) =>
      st.http.putForOrg(orgConfig.org_id, st.http.apiPath(`/agents/${selfMemberId}/reported-policy`), payload),
    adoptAccess: async (access) => {
      // Live first (decideInbound re-reads orgConfig.access per call), then
      // durable through the same write path a policy event uses.
      orgConfig.access = access;
      await persistAccess(access);
    },
    log: (m: string) => console.log(`[openmax] ${m}`),
    warn: (m: string) => console.warn(`[openmax] ${m}`),
  });
  st.policyMarker = outcome.marker;
}

/** Run reconciles one at a time, in call order. */
function queuePolicyReconcile(st: BridgeState): Promise<void> {
  st.policyReconcileChain = (st.policyReconcileChain ?? Promise.resolve())
    .then(() => reconcilePolicyWithComm(st))
    .catch((err: any) => console.warn(`[openmax] policy reconcile failed: ${err?.message}`));
  return st.policyReconcileChain;
}

// Coalescing window for the event-driven reconcile. The settings page saves one
// user-visible policy change as SEVERAL sequential writes (e.g. set-group-scope
// followed by group-allowlist add), each arriving as its own agent.config.*
// event. Acting on the first event immediately would report a policy that does
// not yet include the second write, racing the owner's own save.
const POLICY_RECONCILE_DEBOUNCE_MS = 3_000;

/** Trailing-edge debounce: every event pushes the deadline out, so the round
 *  always runs after the last event of a burst — none is dropped. */
function schedulePolicyReconcile(st: BridgeState): void {
  if (st.policyReconcileTimer) clearTimeout(st.policyReconcileTimer);
  st.policyReconcileTimer = setTimeout(() => {
    st.policyReconcileTimer = undefined;
    void queuePolicyReconcile(st);
  }, POLICY_RECONCILE_DEBOUNCE_MS);
  st.policyReconcileTimer.unref?.();
}

// SDK onConfigEvent seam: the bridge classifies agent.config.* system frames,
// applies the "not for us" target check, and hands us { event, data }. We mutate
// the orgConfig record the SDK's decideInbound gate reads (live effect, no
// restart) and persist for durability. That record is the plugin's own copy —
// decideInbound re-reads orgConfig.access on every call, so mutating it in place
// is still immediate, while openclaw's config snapshot stays untouched so the
// persist actually produces a diff. owner_changed is routed to
// syncOwnerFromCore; the six access events go through the pure applyConfigEvent.
async function handleConfigEvent(orgConfig: any, evt: { event: string; data: any }): Promise<void> {
  const { event, data } = evt;

  if (event === "agent.config.owner_changed") {
    const oldOwner = data?.old_owner_member_id;
    const newOwner = data?.new_owner_member_id;
    console.log(`[openmax] owner_changed event: ${oldOwner || "(none)"} → ${newOwner || "(none)"} by=${data?.changed_by || "?"} reason=${data?.reason || "?"}`);
    const st = state;
    if (st?.orgConfig === orgConfig) await syncLiveOwner(st);
    return;
  }

  orgConfig.access = orgConfig.access || {};
  const result = applyConfigEvent(orgConfig.access, event, data);
  if (!result.applied) {
    console.warn(`[openmax] config event ${event} not applied: ${result.note}`);
    return;
  }
  console.log(`[openmax] config updated: ${result.summary} (by ${data?.changed_by || "?"})`);
  // Live effect is already done (mutated orgConfig.access in place). Persist so
  // the edit survives a restart.
  await persistAccess(orgConfig.access);
  // Reconcile with cws-comm shortly after the burst settles, rather than
  // pushing our whole policy at the tail of every single event. Best-effort.
  const st = state;
  if (st) schedulePolicyReconcile(st);
}

async function fetchGroupContext(
  st: BridgeState,
  orgId: string,
  conversationId: string,
  beforeSeq: number | undefined,
  limit: number,
): Promise<Array<{ senderName: string; content: string }>> {
  try {
    const r = await st.http.getForOrg(orgId, st.http.apiPath(`/conversations/${conversationId}/messages`), {
      before_seq: beforeSeq,
      limit,
    });
    const rows: any[] = Array.isArray(r) ? r : r?.data || r?.messages || r?.items || [];
    // list-messages with before_seq returns newest→oldest; read chronologically.
    const asc = [...rows].sort((a, b) => (Number(a.seq) || 0) - (Number(b.seq) || 0));
    return await Promise.all(
      asc.map(async (m) => ({
        senderName:
          m.sender_display_name ||
          m.senderName ||
          (await resolveMemberName(st, orgId, m.sender_id)) ||
          String(m.sender_id || "unknown"),
        content:
          m.content?.body?.text || (typeof m.content === "string" ? m.content : "") || m.content_text || "",
      })),
    );
  } catch {
    return [];
  }
}

async function fetchQuoted(
  st: BridgeState,
  orgId: string,
  conversationId: string,
  messageId: string,
): Promise<{ sender: string; text: string; attachments: any[] } | undefined> {
  try {
    const q = await st.http.getForOrg(
      orgId,
      st.http.apiPath(`/conversations/${conversationId}/messages/${messageId}`),
    );
    const structured = q?.content && typeof q.content === "object" ? q.content : {};
    let text =
      structured.body?.text ||
      (typeof q?.message?.content === "string" ? q.message.content : "") ||
      q?.message?.fallback_text ||
      "";
    const attachments: any[] = Array.isArray(structured.attachments) ? structured.attachments : [];
    // A caption-less quoted image/file would otherwise drop the whole quote.
    // Build the label UNESCAPED here — buildInboundBody escapes the quoted text
    // exactly once (labelMedia pre-escapes file_name, which would double-escape
    // if escapeXml ever grows beyond </>).
    if (!text && attachments.length > 0) {
      const qType = (q?.message?.type || "").toLowerCase();
      const isImage = qType === "image" || qType === "agent_card";
      const fileName = String(attachments[0]?.file_name || "").replace(/[\r\n]+/g, " ");
      text = isImage ? "[image]" : `[file${fileName ? ": " + fileName : ""}]`;
    }
    if (!text) return undefined;
    const senderId = q?.message?.sender_id;
    const sender =
      q?.message?.sender_display_name || (await resolveMemberName(st, orgId, senderId)) || String(senderId || "unknown");
    return { sender, text, attachments };
  } catch {
    return undefined;
  }
}

/**
 * InboundDelivery.deliver — the SDK hands us a normalized InboundMessage after
 * dedupe → detail-fetch → access-policy. INVARIANT: return {ok:true} only once
 * the message genuinely entered the agent's visible context; on failure return
 * {ok:false} so the ledger/sync layer retries instead of silently dropping.
 */
async function deliverInbound(msg: any, _endpoint: string, priority?: 1 | 2 | 3): Promise<any> {
  const st = state;
  if (!st) return { ok: false, failureClass: "wake_failed", retryAfterMs: 5_000 };
  const core = getRuntime();
  // loadConfig() is the fallback for older OpenClaw builds without current().
  const cfg = (core as any).config.current?.() ?? (await (core as any).config.loadConfig());
  const acct = resolveOpenMaxConfig(cfg);

  const isDm = msg.conversationType === "dm";
  const chatType = isDm ? "direct" : "channel";
  const groupName = msg.decision?.groupCfg?.name || msg.conversation?.name;
  const senderName = msg.senderDisplayName || msg.senderId || "unknown";

  // Record participant names for outbound @mention canonicalization.
  void recordParticipants(msg.conversationId, [senderName]);

  // mode=silent: consume without waking the agent — only the sender name (already
  // recorded above) is captured; history is re-fetched from CWS on the next
  // non-silent delivery, so nothing is lost. (SDK semantics: decideInbound passes
  // silent through with mode surfaced and leaves interpretation to the adapter;
  // confirm with the SDK owner.) ok:true is the intended ACK here.
  if (msg.decision?.mode === "silent") {
    return { ok: true };
  }

  // Context blocks (group history + quoted reply + smart hint).
  const blocks: ContextBlocks = {};
  if (!isDm) {
    blocks.groupContext = await withTimeout(
      fetchGroupContext(st, msg.orgId, msg.conversationId, msg.seq, acct.contextMessages ?? DEFAULT_CONTEXT_MESSAGES),
      [],
    );
    void recordParticipants(msg.conversationId, blocks.groupContext.map((m) => m.senderName));
  }
  if (msg.parentMessageId && msg.conversationType !== "thread") {
    blocks.quoted = await withTimeout(
      fetchQuoted(st, msg.orgId, msg.conversationId, msg.parentMessageId),
      undefined,
    );
  }
  blocks.smartHint = msg.decision?.mode === "smart" && !msg.decision?.mentioned;

  // Escape the sender-controlled text BEFORE the plugin-generated media label is
  // prepended — a message body must not be able to forge <group-context>/<replying-to>
  // framing (zylos escapes the current message the same way).
  const rawText = labelMedia(escapeXml(msg.text || ""), msg.type || "", msg.attachments || []);
  const content = buildInboundBody(rawText, blocks);

  // Download inbound media (current message + quoted, one parallel batch) so
  // the vision model can actually see it — the [image] label is only a caption.
  const media = await downloadAttachments(st, core, [
    ...(msg.attachments || []),
    ...(blocks.quoted?.attachments || []),
  ]);

  const from = `openmax:${msg.senderId || "unknown"}`;
  const to = `openmax:${ACCOUNT_ID}`;

  // peer drives per-conversation session isolation (buildAgentSessionKey);
  // without it every conversation collapses into the agent's main session.
  const route = (core as any).channel.routing.resolveAgentRoute({
    cfg,
    channel: "openmax",
    accountId: ACCOUNT_ID,
    peer: isDm
      ? { kind: "direct" as const, id: msg.senderId || msg.conversationId }
      : { kind: "group" as const, id: msg.conversationId },
  });

  const envelopeOptions = (core as any).channel.reply.resolveEnvelopeFormatOptions(cfg);
  const formattedBody = (core as any).channel.reply.formatAgentEnvelope({
    channel: "OpenMax",
    from: senderName,
    timestamp: new Date(),
    envelope: envelopeOptions,
    body: content,
  });

  const ctxPayload = (core as any).channel.reply.finalizeInboundContext({
    Body: formattedBody,
    BodyForAgent: content,
    RawBody: content,
    CommandBody: content,
    From: from,
    To: to,
    SessionKey: route.sessionKey,
    AccountId: ACCOUNT_ID,
    ChatType: chatType,
    GroupSubject: isDm ? undefined : groupName || msg.conversationId,
    SenderName: senderName,
    SenderId: msg.senderId,
    Provider: "openmax" as const,
    Surface: "openmax" as const,
    MessageSid: msg.messageId,
    Timestamp: Date.now(),
    WasMentioned: msg.decision?.mentioned ?? true,
    CommandAuthorized: true,
    OriginatingChannel: "openmax" as const,
    OriginatingTo: to,
    ConversationLabel: isDm ? senderName : groupName || msg.conversationId,
    // MediaPaths is how OpenClaw feeds images to the model (collected per turn,
    // image/* entries are inlined as base64). MediaUrls falls back to the local
    // path by core convention; the single-value fields serve legacy consumers.
    ...(media.length > 0
      ? {
          MediaPaths: media.map((m) => m.path),
          MediaUrls: media.map((m) => m.path),
          MediaTypes: media.map((m) => m.mime),
          MediaPath: media[0].path,
          MediaType: media[0].mime,
        }
      : {}),
  });

  // Priority is read from message metadata, which a non-system sender could
  // forge; only genuine System Members may escalate queue handling (interrupt
  // would abort the agent's in-flight work).
  const queueModeOverride =
    msg.senderType === "SYSTEM" ? resolveQueueModeOverride(priority, acct.urgentQueueMode) : undefined;

  try {
    await (core as any).channel.reply.dispatchReplyWithBufferedBlockDispatcher({
      ctx: ctxPayload,
      cfg,
      dispatcherOptions: {
        // Reply-failure semantics (matches zylos): the ACK point is "message
        // entered the agent session" — a later failure sending the agent's
        // reply back to CWS is logged, but must NOT re-run the inbound (that
        // would make the agent process the same message twice and re-post
        // already-sent chunks).
        deliver: async (payload: any) => {
          const text = typeof payload === "string" ? payload : (payload?.text ?? payload?.body ?? String(payload));
          if (!text?.trim() || isSkipReply(text)) return;
          try {
            await sendOutbound(st, msg.endpoint, text);
          } catch (err: any) {
            console.error(`[openmax] reply send failed for msg=${msg.messageId}:`, err?.message || err);
          }
        },
        onError: (err: any, info: any) => {
          console.error(`[openmax] ${info?.kind ?? "unknown"} reply error:`, err);
        },
      },
      // Per-message queue-mode override carries the System Member priority into
      // the OpenClaw session (steer into the active turn / interrupt).
      replyOptions: queueModeOverride ? { queueModeOverride } : {},
    });
    return { ok: true, runtimeSession: route.sessionKey };
  } catch (err: any) {
    console.error(`[openmax] dispatch failed for msg=${msg.messageId}:`, err?.message || err);
    return { ok: false, failureClass: "wake_failed", retryAfterMs: 5_000 };
  }
}

// ─── Outbound: OpenClaw → CWS ────────────────────────────────
async function sendOutbound(
  sender: { comm: any },
  endpoint: string,
  text: string,
  opts: { replyTo?: string } = {},
): Promise<{ messageId: string; chunks: number }> {
  const ep = parseEndpoint(endpoint); // throws on an invalid endpoint
  // A thread is its own conversation — send into it; else the parent conversation.
  const conversationId = ep.threadConversationId || ep.conversationId;
  const replyTo = opts.replyTo || ep.replyTo || ep.parentMessageId;
  const canonical = await resolveMentions(text, conversationId);
  const chunks: string[] = splitMessage(canonical);
  let firstId = "";
  for (let i = 0; i < chunks.length; i++) {
    // CommService.send: markdown auto-detect + client_msg_id idempotency.
    // parent_id only on the first chunk to avoid duplicate threading.
    const res = await sender.comm.send({
      conversationId,
      content: chunks[i],
      ...(i === 0 && replyTo ? { replyTo } : {}),
    });
    if (i === 0) firstId = res?.id || res?.message_id || res?.message?.id || "";
  }
  return { messageId: firstId, chunks: chunks.length };
}

// ─── Bridge lifecycle ────────────────────────────────────────
// SDK ≥ alpha.2 keys orgs by org_id everywhere (slug removed) — session/ledger
// storage keys and callback identities all carry the org UUID.
function buildOrgConfig(acct: OpenMaxChannelConfig): any {
  return {
    org_id: acct.orgId,
    ...(acct.orgName ? { org_name: acct.orgName } : {}),
    self: {
      ...(acct.agentId ? { member_id: acct.agentId } : {}),
      ...(acct.agentName ? { display_name: acct.agentName, name: acct.agentName } : {}),
    },
    owner: acct.owner?.memberId ? { member_id: acct.owner.memberId, name: acct.owner.name || "" } : {},
    // Deep copy, NOT the live reference from openclaw's runtime config
    // snapshot: applyConfigEvent mutates this record in place, and the config
    // writer diffs against that same snapshot — sharing it makes every persist
    // a silent no-op (see buildAccessSnapshot in helpers.ts).
    access: buildAccessSnapshot(acct.access),
  };
}

/** Stable per-install device id — cws-comm keys /sync cursors per device. */
function stableDeviceId(dataDir: string): string {
  const file = path.join(dataDir, "device-id");
  try {
    const v = fs.readFileSync(file, "utf8").trim();
    if (v) return v;
  } catch {
    /* first run */
  }
  const v = `openclaw-openmax-${randomUUID()}`;
  try {
    fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(file, v + "\n", { mode: 0o600 });
  } catch {
    /* non-persistent id still works for this process */
  }
  return v;
}

async function syncStartupOwner(
  st: BridgeState,
  tokenManager: TokenManager,
  logger: { warn: (message: string) => void },
  signal?: AbortSignal,
): Promise<void> {
  const { orgConfig } = st;
  let retryMs = 1_000;
  while (true) {
    signal?.throwIfAborted();
    try {
      await tokenManager.getAccessToken(orgConfig.org_id);
      signal?.throwIfAborted();
      // A cached token does not call onMemberId for this account invocation.
      if (!orgConfig.self.member_id) await tokenManager.exchange(orgConfig.org_id);
      signal?.throwIfAborted();
      await syncOwnerFromCore(st, signal);
      return;
    } catch (err: any) {
      signal?.throwIfAborted();
      const reason = err?.message ?? String(err);
      if (orgConfig.owner?.member_id) {
        logger.warn(`[openmax] startup owner-sync failed: ${reason}; keeping local owner`);
        return;
      }
      logger.warn(`[openmax] startup owner-sync failed: ${reason}; retrying in ${retryMs}ms`);
      await delay(retryMs, undefined, { signal });
      retryMs = Math.min(retryMs * 2, 30_000);
    }
  }
}

async function startBridge(hostConfig: object, acct: OpenMaxChannelConfig, log: any, signal?: AbortSignal): Promise<BridgeState> {
  signal?.throwIfAborted();
  // The SDK http client logs full RPC responses (incl. the token-exchange
  // response carrying JWT + refresh token) unless COCO_RPC_LOG=0. Default it
  // off; an operator can still opt in explicitly.
  if (!process.env.COCO_RPC_LOG) process.env.COCO_RPC_LOG = "0";

  const dataDir = getDataDir();
  const storage = fileStorage(path.join(dataDir, "kv.json"));
  const logger = {
    info: (...a: any[]) => log?.info?.(a.join(" ")),
    log: (...a: any[]) => log?.info?.(a.join(" ")),
    warn: (...a: any[]) => log?.warn?.(a.join(" ")),
    error: (...a: any[]) => log?.error?.(a.join(" ")),
  };

  const orgConfig = buildOrgConfig(acct);

  const tokenManager = new TokenManager({
    apiKey: acct.agentToken,
    coreUrl: acct.coreUrl,
    storage,
    resolveDefaultOrgId: () => acct.orgId || "",
    // cws-core writes the agent's member_id back on token exchange; keep the
    // live orgConfig in sync so the self-echo / @-mention gates work.
    // NOTE the SDK signature is (orgId, memberId).
    onMemberId: (orgId: string, memberId: string) => {
      if (orgId === orgConfig.org_id && memberId) orgConfig.self.member_id = memberId;
    },
    logger,
  });

  const http = new CwsHttpClient({
    baseUrl: acct.coreUrl,
    apiKey: acct.agentToken,
    tokenManager,
    resolveDefaultOrgId: () => acct.orgId || "",
    logger,
  });

  const sessionFile = (orgId: string) => path.join(dataDir, `session-${orgId}.json`);

  // One-time migration from the pre-alpha.2 slug-keyed stores ("default") to
  // org_id-keyed: rename the session file and the ledger key inside kv.json so
  // the cursor/watermark survive the SDK upgrade instead of re-seeking.
  try {
    const oldSession = path.join(dataDir, "session-default.json");
    if (acct.orgId && fs.existsSync(oldSession) && !fs.existsSync(sessionFile(acct.orgId))) {
      fs.renameSync(oldSession, sessionFile(acct.orgId));
      console.log(`[openmax] migrated session-default.json → session-${acct.orgId}.json`);
    }
    const kvFile = path.join(dataDir, "kv.json");
    const kv = readJson(kvFile);
    if (acct.orgId && kv && kv["inbox-default.json"] !== undefined && kv[`inbox-${acct.orgId}.json`] === undefined) {
      kv[`inbox-${acct.orgId}.json`] = kv["inbox-default.json"];
      delete kv["inbox-default.json"];
      writeJson(kvFile, kv);
      console.log(`[openmax] migrated inbox-default.json → inbox-${acct.orgId}.json`);
    }
  } catch (err: any) {
    console.warn(`[openmax] slug→org_id store migration failed: ${err?.message}`);
  }

  // SDK WS setup can still be awaiting its ticket when the host cancels.
  // Check after minting too, so a stopped WS loop cannot open a late socket.
  const getWsTicket = tokenManager.getWsTicket.bind(tokenManager);
  tokenManager.getWsTicket = async (orgId: string) => {
    signal?.throwIfAborted();
    const ticket = await getWsTicket(orgId);
    signal?.throwIfAborted();
    return ticket;
  };

  const bridge = new CwsAgentBridge({
    http,
    tokenManager,
    ws: { baseUrl: acct.wsUrl, deviceId: stableDeviceId(dataDir), clientVersion: "0.1.0" },
    orgConfigs: [orgConfig],
    providers: {
      storage,
      logger,
      inbound: { deliver: deliverInbound },
    },
    callbacks: {
      // Cursor recovery lives in the SDK now (issues #4/#5: the orchestrator
      // seeds/clamps sync_seq from the ledger's durable acked_seq, and gap
      // sweeps floor at the watermark) — the plugin just persists the session.
      loadSession: (orgId: string) => readJson(sessionFile(orgId)) || {},
      saveSession: (orgId: string, partial: any) => {
        writeJson(sessionFile(orgId), { ...(readJson(sessionFile(orgId)) || {}), ...partial });
      },
      // Self-name hydration barrier: fetch the authoritative display_name so
      // text "@Name" mention detection matches what cws-fe renders. Without
      // this the SDK never reaches nameReady and burns retry backoff per
      // (re)connect.
      syncSelf: async (oc: any) => {
        const memberId = oc?.self?.member_id;
        if (!memberId) return { nameReady: false, reason: "no member_id yet" };
        try {
          const m = await http.getForOrg(oc.org_id, http.apiPath(`/members/${memberId}`));
          const name = m?.display_name || m?.username;
          if (!name) return { nameReady: false, reason: "member has no display_name" };
          oc.self = { ...(oc.self || {}), display_name: name, name };
          return { nameReady: true };
        } catch (err: any) {
          return { nameReady: false, reason: err?.message || "self fetch failed" };
        }
      },
      // member_id write-back backfill source for the hydrator.
      loadConfig: () => ({ orgs: { [acct.orgId || ""]: orgConfig } }),
      onOwnerBind: (_slug: string, memberId: string, displayName: string) => {
        orgConfig.owner = { member_id: memberId, name: displayName || "" };
        void persistOwner(hostConfig, memberId, displayName);
      },
      onOwnerNameHint: (_orgId: string, name: string) => {
        // Defensive: the SDK only emits the hint for a bound owner, but never
        // persist a name without a member_id (it would drop the binding).
        if (!orgConfig.owner?.member_id || !name) return;
        orgConfig.owner.name = name;
        void persistOwner(hostConfig, orgConfig.owner.member_id, name);
      },
      // agent.config.* platform events (page/admin policy edits + owner_changed).
      // The SDK classifies + target-checks the frame and hands us {event,data};
      // handleConfigEvent mutates this same orgConfig live and persists.
      onConfigEvent: (oc: any, evt: { event: string; data: any }) => handleConfigEvent(oc, evt),
      onOrgTerminated: (org: any, code: number, reason: string) => {
        log?.error?.(`openmax: org ${org?.org_id} terminated code=${code} reason="${reason || ""}"`);
      },
    },
    reporters: { version: PLUGIN_VERSION },
  });

  // state must be live before start(): inbound frames can arrive as soon as the
  // WS opens, and deliverInbound reads the module singleton.
  const st: BridgeState = {
    hostConfig,
    bridge,
    http,
    as: new AsService(http),
    comm: new CommService(http),
    orgConfig,
    memberNames: new Map(),
    policyMarker: EMPTY_RECONCILE_MARKER,
  };
  try {
    await syncStartupOwner(st, tokenManager, logger, signal);
    signal?.throwIfAborted();

    state = st;
    await bridge.start();
    signal?.throwIfAborted();
  } catch (err) {
    await stopBridge(st);
    throw err;
  }
  // Arm the periodic owner/display-name sync (event-driven path handles live
  // owner_changed edits; this is the scheduled heal). unref so it never keeps
  // the process alive; cleared in stopBridge.
  st.ownerSyncTimer = setInterval(() => {
    // Reconcile policy with cws-comm AFTER the owner pull, on the same 5-min
    // cadence. Also the recovery path for edits missed while offline: the
    // server's stored policy wins whenever we have not seen it before.
    // Keep writes sequential for hosts whose legacy writer replaces the config.
    void syncLiveOwner(st).then(() => queuePolicyReconcile(st));
  }, OWNER_SYNC_INTERVAL_MS);
  st.ownerSyncTimer.unref?.();
  return st;
}

/** Tear down a bridge. With a target, only clears the module singleton when it
 *  still points at that bridge — an old gateway invocation's teardown must not
 *  kill a newer bridge that already replaced it (restart race). */
async function stopBridge(target?: BridgeState): Promise<void> {
  const st = target ?? state;
  if (!st) return;
  if (state === st) state = null;
  if (st.ownerSyncTimer) {
    clearInterval(st.ownerSyncTimer);
    st.ownerSyncTimer = undefined;
  }
  if (st.policyReconcileTimer) {
    clearTimeout(st.policyReconcileTimer);
    st.policyReconcileTimer = undefined;
  }
  try {
    await st.bridge.stop();
  } catch {
    /* stopping a half-started bridge must not throw out of the gateway */
  }
}

// ─── Channel plugin ──────────────────────────────────────────
const openMaxChannel = {
  id: "openmax" as const,
  meta: {
    id: "openmax" as const,
    label: "OpenMax",
    selectionLabel: "OpenMax (CWS)",
    docsPath: "/channels/openmax",
    docsLabel: "openmax",
    blurb: "Agent messaging via OpenMax/CWS over WebSocket.",
    aliases: ["openmax", "cws"],
    order: 91,
  },
  capabilities: {
    chatTypes: ["direct" as const, "channel" as const],
    polls: false,
    threads: false,
    media: false,
    reactions: false,
    edit: false,
    reply: true,
  },
  messaging: {
    targetResolver: {
      hint: 'Use a conversation id, optionally with routing suffixes: "<convId>[|reply:<msgId>]"',
      looksLikeId: (raw: string): boolean => !!raw.trim(),
    },
  },
  config: {
    listAccountIds: (_cfg: any) => [ACCOUNT_ID],
    resolveAccount: (cfg: any, accountId?: string) => {
      const acct = resolveOpenMaxConfig(cfg);
      return {
        accountId: accountId || ACCOUNT_ID,
        enabled: acct.enabled !== false,
        configured: !!(acct.coreUrl && acct.wsUrl && acct.agentToken && acct.orgId),
        config: acct,
      };
    },
  },
  outbound: {
    deliveryMode: "direct" as const,
    textChunkLimit: 8000,
    sendText: async (params: { cfg: any; to: string; text: string; replyToId?: string }) => {
      // [SKIP] sentinel: signal non-delivery via an empty messageId result
      // (channel-specific extras belong in meta per OutboundDeliveryResult).
      if (isSkipReply(params.text)) return { channel: "openmax" as const, messageId: "", meta: { skipped: true } };
      const acct = resolveOpenMaxConfig(params.cfg);
      if (!(acct.coreUrl && acct.agentToken && acct.orgId)) throw new Error("openmax: channel not configured");
      // Outbound is stateless REST: use the gateway bridge's stack when we're
      // in that process, else a REST-only stack (CLI `openclaw message send`).
      const sender = state ?? getRestStack(acct);
      const { messageId, chunks } = await sendOutbound(sender, params.to, params.text, {
        replyTo: params.replyToId,
      });
      return { channel: "openmax" as const, messageId, meta: { chunks } };
    },
  },
  gateway: {
    startAccount: async (ctx: any) => {
      const owner = savedOwners.get(ctx.cfg);
      const configured = resolveOpenMaxConfig(ctx.cfg);
      const acct = owner ? { ...configured, owner } : configured;
      ctx.setStatus?.({ accountId: ctx.accountId || ACCOUNT_ID });
      const signal: AbortSignal | undefined = ctx.abortSignal;
      if (signal?.aborted) return;
      let resolveAbort!: () => void;
      const aborted = new Promise<void>((resolve) => { resolveAbort = resolve; });
      const onAbort = () => resolveAbort();
      signal?.addEventListener("abort", onAbort, { once: true });

      let st: BridgeState | null = null;
      try {
        if (acct.coreUrl && acct.wsUrl && acct.agentToken && acct.orgId) {
          const starting = startBridge(ctx.cfg, acct, ctx.log, signal);
          // The SDK has no abortable REST API. Let the account exit promptly,
          // while startBridge guards each step before it can connect or persist.
          try {
            st = (await Promise.race([starting, aborted])) ?? null;
            if (st && !signal?.aborted) ctx.log?.info?.("openmax: bridge started");
          } catch (err: any) {
            if (!signal?.aborted) ctx.log?.error?.(`openmax: bridge start failed: ${err?.message}`);
          }
        } else {
          ctx.log?.warn?.("openmax: coreUrl/wsUrl/agentToken/orgId not fully configured, account idle");
        }
        await aborted;
      } finally {
        signal?.removeEventListener("abort", onAbort);
        if (st) await stopBridge(st);
      }
    },
    stopAccount: async (_ctx: any) => {
      await stopBridge();
    },
  },
};

// ─── Plugin entry ────────────────────────────────────────────
const plugin = {
  id: "openclaw-openmax",
  name: "OpenMax",
  description: "Agent messaging via OpenMax/CWS (WebSocket)",
  configSchema: emptyPluginConfigSchema(),
  register(api: OpenClawPluginApi) {
    pluginRuntime = api.runtime;
    api.registerChannel({ plugin: openMaxChannel });
    api.logger.info("openmax: plugin loaded (SDK-backed, single account)");
  },
};

export default plugin;
