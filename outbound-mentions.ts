import { createMentionRegistry } from "@openmaxai/openmax-agent-sdk";

const LOOKUP_TIMEOUT_MS = 3_000;
const RETRY_DELAY_MS = 5_000;
const ROSTER_TTL_MS = 60_000;

export type Mention = { type: string; member_id: string };
export type ResolvedMentions = { text: string; mentions: Mention[] };
export type MentionResolution = ResolvedMentions & {
  resolveChunk?: (text: string) => Promise<ResolvedMentions>;
};
type Registry = {
  recordMembers(id: string, members: { displayName: string; memberId: string }[]): Promise<void>;
  resolveOutbound(text: string, id: string): Promise<ResolvedMentions>;
};
type Roster = {
  registry: Registry;
  loadedAt: number;
  requestId: number;
};
type Lookup = { done: Promise<void>; retryAt: number };

export function createOutboundMentions(
  get: (path: string, orgId?: string) => Promise<unknown>,
) {
  // A conversation's parent is immutable. Null means a DM.
  const parents = new Map<string, string | null>();
  const rosters = new Map<string, Roster>();
  const lookups = new Map<string, Lookup>();
  let nextRequestId = 0;

  async function refresh(conversationId: string, orgId?: string) {
    const requestId = ++nextRequestId;
    let parent = parents.get(conversationId);
    if (parent === undefined) {
      const detail = await get(`/conversations/${encodeURIComponent(conversationId)}`, orgId) as {
        type?: string;
        parent_conversation_id?: string;
      };
      const isDm = detail.type?.toLowerCase() === "dm";
      parent = isDm ? null : detail.parent_conversation_id || conversationId;
      parents.set(conversationId, parent);
    }
    if (parent === null) return;
    const previous = rosters.get(parent);
    if (previous && Date.now() - previous.loadedAt < ROSTER_TTL_MS) return;
    const response = await get(`/conversations/${encodeURIComponent(parent)}/members`, orgId);
    const envelope = response as { data?: unknown; members?: unknown } | null;
    const rows = Array.isArray(response) ? response : envelope?.data ?? envelope?.members;
    if (!Array.isArray(rows)) throw new Error("Invalid conversation roster");
    // Build a snapshot so a successful refresh also removes departed members.
    const registry: Registry = createMentionRegistry();
    await registry.recordMembers(parent, rows.map((row) => ({
      displayName: row?.display_name,
      memberId: row?.member_id,
    })));
    if ((rosters.get(parent)?.requestId ?? 0) < requestId) {
      rosters.set(parent, { registry, loadedAt: Date.now(), requestId });
    }
  }

  return async (text: string, conversationId: string, orgId?: string): Promise<MentionResolution> => {
    const unchanged = { text, mentions: [] };
    if (!text.includes("@")) return unchanged;
    const key = parents.get(conversationId) ?? conversationId;
    const cached = rosters.get(key);
    if (parents.get(conversationId) !== null &&
        (!cached || Date.now() - cached.loadedAt >= ROSTER_TTL_MS)) {
      let lookup = lookups.get(key) ?? lookups.get(conversationId);
      if (!lookup || Date.now() >= lookup.retryAt) {
        let timeout: ReturnType<typeof setTimeout>;
        const deadline = new Promise<void>((resolve) => {
          timeout = setTimeout(resolve, LOOKUP_TIMEOUT_MS);
        });
        const attempt: Lookup = { done: Promise.resolve(), retryAt: Infinity };
        attempt.done = Promise.race([refresh(conversationId, orgId), deadline])
          .catch(() => {})
          .finally(() => {
            clearTimeout(timeout);
            attempt.retryAt = Date.now() + RETRY_DELAY_MS;
          });
        lookups.set(key, attempt);
        lookup = attempt;
      }
      await lookup.done;
    }

    const parent = parents.get(conversationId);
    const registry = parent ? rosters.get(parent)?.registry : undefined;
    if (!registry || !parent) return unchanged;
    try {
      const result = await registry.resolveOutbound(text, parent);
      return {
        ...result,
        // Use the same roster snapshot for the full text and all of its chunks.
        resolveChunk: (chunk: string) => registry.resolveOutbound(chunk, parent),
      };
    } catch {
      return unchanged;
    }
  };
}
