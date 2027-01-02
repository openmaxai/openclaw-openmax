import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const sdkRequire = createRequire(require.resolve("@openmaxai/openmax-agent-sdk"));
const { WebSocketServer } = sdkRequire("ws");

export const ownerReply = "fixture owner reply";
export const agentId = "10000000-0000-4000-8000-000000000001";
export const ownerId = "10000000-0000-4000-8000-000000000002";
export const strangerId = "10000000-0000-4000-8000-000000000003";
export const orgId = "10000000-0000-4000-8000-000000000004";

const names = {
  [agentId]: "Fixture Agent",
  [ownerId]: "Fixture Owner",
  [strangerId]: "Fixture Stranger",
};
const conversations = new Map([
  [ownerId, "10000000-0000-4000-8000-000000000005"],
  [strangerId, "10000000-0000-4000-8000-000000000006"],
]);

async function readBody(request) {
  let raw = "";
  for await (const chunk of request) raw += chunk;
  return raw ? JSON.parse(raw) : {};
}

function replyJson(response, value, status = 200) {
  response.writeHead(status, { "content-type": "application/json" });
  response.end(JSON.stringify({ data: value, request_id: "fixture" }));
}

function replyModel(response, body) {
  const common = {
    id: "chatcmpl-fixture",
    created: 1,
    model: body.model,
    object: "chat.completion.chunk",
  };
  response.writeHead(200, { "content-type": "text/event-stream" });
  for (const choice of [
    { delta: { role: "assistant", content: ownerReply }, finish_reason: null },
    { delta: {}, finish_reason: "stop" },
  ]) {
    response.write(`data: ${JSON.stringify({
      ...common,
      choices: [{ index: 0, ...choice }],
    })}\n\n`);
  }
  response.end("data: [DONE]\n\n");
}

export async function startOwnerFixture(record, readOwner, { serverOwner = ownerId, route } = {}) {
  const messages = [];
  const replies = [];
  const connections = [];
  const sockets = new WebSocketServer({ noServer: true });
  const tickets = new Set();
  let policy = { updated_at: 0 };
  let memberReadFailures = 0;
  let modelDelayMs = 0;
  let modelRequests = 0;
  let fatal;
  const server = createServer(async (request, response) => {
    try {
      const path = new URL(request.url, "http://127.0.0.1").pathname.replace(/^\/api\/v1/, "");
      const method = request.method;
      const body = await readBody(request);

      if (path === "/auth/agent/token" && method === "POST") {
        record("exchange");
        // The real SDK decodes member_id from the payload. This unsigned stub
        // is accepted only by this fixture, which performs no authentication.
        const claims = Buffer.from(JSON.stringify({ member_id: agentId })).toString("base64url");
        const expiry = Date.now() + 3_600_000;
        return replyJson(response, {
          access_token: `fixture.${claims}.fixture`,
          access_token_expires_at: expiry,
          refresh_token: randomUUID(),
          refresh_token_expires_at: expiry,
        });
      }
      if (path === "/auth/ws-ticket" && method === "POST") {
        const ticket = randomUUID();
        tickets.add(ticket);
        return replyJson(response, { ticket });
      }
      if (path === "/sync" && method === "POST") {
        record("sync", { since: body.since_seq, inboxSize: messages.length });
        const events = messages
          .filter((message) => message.inbox_seq > body.since_seq)
          .map((message) => ({
            message_id: message.id,
            conversation_id: message.conversation_id,
            seq: message.inbox_seq,
          }));
        return replyJson(response, {
          events,
          has_more: false,
          next_cursor: events.at(-1)?.seq ?? body.since_seq,
        });
      }
      if (path === "/sync/ack" && method === "POST") return replyJson(response, {});
      if (path === "/v1/chat/completions" && method === "POST") {
        modelRequests++;
        record("model", { count: modelRequests });
        if (modelDelayMs) await new Promise((resolve) => setTimeout(resolve, modelDelayMs));
        if (!response.destroyed) replyModel(response, body);
        return;
      }
      const member = path.match(/^\/members\/([^/]+)$/)?.[1];
      if (member && method === "GET" && names[member]) {
        if (member === agentId) {
          const failed = memberReadFailures > 0;
          record("self-read", { failed });
          if (failed) {
            memberReadFailures--;
            return replyJson(response, { message: "fixture member lookup unavailable" }, 503);
          }
        }
        return replyJson(response, {
          id: member,
          display_name: names[member],
          ...(member === agentId ? { owner_member_id: serverOwner } : {}),
        });
      }
      const dm = path.match(/^\/conversations\/([^/]+)(?:\/(messages|read)(?:\/([^/]+))?)?$/);
      if (dm && [...conversations.values()].includes(dm[1])) {
        const [, conversationId, action, messageId] = dm;
        if (!action && method === "GET") {
          return replyJson(response, { id: conversationId, type: "DM" });
        }
        if (action === "read" && method === "POST") return replyJson(response, {});
        if (action === "messages" && method === "GET") {
          return replyJson(response, messageId
            ? messages.find((message) => message.id === messageId)
            : messages.filter((message) => message.conversation_id === conversationId));
        }
        if (action === "messages" && method === "POST") {
          replies.push({ conversationId, text: body.content?.body?.text, parentId: body.parent_id });
          record("reply", replies.at(-1));
          return replyJson(response, { id: randomUUID() });
        }
      }
      if (await route?.({ path, method, body, reply: (payload, status) => replyJson(response, payload, status) })) return;
      if (path === `/agents/${agentId}/policy` && method === "GET") return replyJson(response, policy);
      if (path === `/agents/${agentId}/reported-policy` && method === "PUT") {
        policy = {
          ...body,
          groups: body.group_scope === "disabled" ? [] : body.groups,
          updated_at: policy.updated_at + 1,
        };
        return replyJson(response, {});
      }
      // Optional SDK online/metric reporting may differ across locked SDKs.
      if (/^\/agents\//.test(path)) return replyJson(response, {});
      fatal ??= new Error(`Unexpected loopback request ${method} ${path}`);
      replyJson(response, { message: fatal.message }, 404);
    } catch (error) {
      fatal ??= error;
      if (!response.headersSent) response.writeHead(500);
      response.end();
    }
  });

  server.on("upgrade", (request, socket, head) => {
    const url = new URL(request.url, "http://127.0.0.1");
    if (url.pathname !== "/ws" || !tickets.delete(url.searchParams.get("ticket"))) {
      socket.destroy();
      return;
    }
    sockets.handleUpgrade(request, socket, head, (ws) => {
      connections.push(ws);
      record("ws-open", { owner: readOwner(), count: connections.length });
      ws.on("close", () => record("ws-close", { number: connections.indexOf(ws) + 1 }));
      ws.on("error", () => {});
    });
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });

  return {
    port: server.address().port,
    replies,
    connections,
    failSelfReads(count) { memberReadFailures = count; },
    delayModel(ms) { modelDelayMs = ms; },
    modelCalls() { return modelRequests; },
    check() { if (fatal) throw fatal; },
    async close() {
      for (const socket of sockets.clients) socket.terminate();
      sockets.close();
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    },
    frame(frame) {
      const ws = connections.at(-1);
      if (ws?.readyState !== 1) throw new Error("No open fixture WS for frame delivery");
      ws.send(JSON.stringify(frame));
    },
    dm(sender, text) {
      const message = {
        id: String(10001 + messages.length),
        conversation_id: conversations.get(sender),
        sender_id: sender,
        sender_type: "HUMAN",
        sender_display_name: names[sender],
        type: "TEXT",
        content: { content_type: "text", body: { text } },
        seq: messages.length + 1,
        inbox_seq: messages.length + 1,
      };
      messages.push(message);
      record("dm", { sender, id: message.id, text });
      this.frame({ type: "message", payload: message });
      return message.id;
    },
  };
}
