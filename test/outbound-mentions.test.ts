import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

const hook = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "openclaw/plugin-sdk/core") {
      return { url: "data:text/javascript,export const emptyPluginConfigSchema = () => ({})", shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
});
const { default: plugin } = await import("../index.ts");
hook.deregister();

const detail = "/api/v1/conversations/topic";
const members = "/api/v1/conversations/group/members";
const mention = (member_id: string) => ({ type: "member", member_id });
let sequence = 0;

function setup(t: TestContext, conversation: { type: string; parent_conversation_id?: string } = {
  type: "GROUP", parent_conversation_id: "group",
}, conversationId = "topic") {
  const conversationPath = `/api/v1/conversations/${conversationId}`;
  const messages = `${conversationPath}/messages`;
  const dir = mkdtempSync(join(tmpdir(), "openmax-outbound-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const orgId = `org-${++sequence}`;
  const coreUrl = "https://fake.invalid";
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    assert.equal(new URL(url).origin, coreUrl);
    const path = new URL(url).pathname;
    let data: unknown;
    if (path.endsWith("/auth/agent/token")) {
      data = { access_token: "test-token", access_token_expires_at: Date.now() + 600_000 };
    } else {
      assert.equal(new Headers(init.headers).get("authorization"), "Bearer test-token");
      if (path === messages) {
        sends.push(JSON.parse(String(init.body)));
        data = { id: `out-${sends.length}` };
      } else {
        reads.push(path);
        await behavior?.(path);
        if (path === conversationPath) data = conversation;
        else if (path === members) {
          data = [
            { display_name: "张三", member_id: "zhang" }, { display_name: "李四", member_id: "li" },
            { display_name: "Ann", member_id: "ann" }, { display_name: "Alice", member_id: "alice" },
            { display_name: "Alice Wong", member_id: "wong" },
          ];
        } else assert.fail(`Unexpected request ${path}`);
      }
    }
    return Response.json({ data, request_id: "test" });
  });
  const reads: string[] = [];
  const sends: any[] = [];
  let behavior: ((path: string) => Promise<void>) | undefined;
  let channel: any;
  plugin.register({
    runtime: { state: { resolveStateDir: () => dir } },
    registerChannel: ({ plugin }: any) => { channel = plugin; },
    logger: { info() {} },
  } as Parameters<typeof plugin.register>[0]);
  const cfg = { channels: { openmax: { coreUrl, orgId, agentToken: "fake-key" } } };
  const to = conversation.parent_conversation_id
    ? `${conversation.parent_conversation_id}|thread:${conversationId}` : conversationId;
  return {
    send: (text: string) => channel.outbound.sendText({ cfg, to, text }),
    sends, reads,
    failWith: (fn?: typeof behavior) => { behavior = fn; },
  };
}

test("ordinary text keeps its original request shape and skips roster reads", async (t) => {
  const app = setup(t);
  await app.send("hello");
  assert.deepEqual(app.reads, []);
  assert.equal(app.sends.length, 1);
  const { client_msg_id, ...body } = app.sends[0];
  assert.ok(client_msg_id);
  assert.deepEqual(body, {
    type: "AGENT_TEXT", content: { content_type: "text", body: { text: "hello" }, attachments: [] },
  });
});

for (const conversationId of ["group", "topic"]) {
  test(`uses the group roster for ${conversationId} text and matches SDK name boundaries`, async (t) => {
    const app = setup(t, {
      type: "GROUP",
      ...(conversationId === "topic" ? { parent_conversation_id: "group" } : {}),
    }, conversationId);
    const cases = [
      ["@张三 看一下", "zhang"], ["@Anna"], ["@ann.chen"], ["@Ann_x"],
      ["@Ann.", "ann"], ["@Ann-", "ann"], ["@Ann，", "ann"], ["@alice wong", "wong"],
    ];
    for (const [text, member] of cases) {
      await app.send(text);
      assert.deepEqual(app.sends.at(-1).mentions, member ? [mention(member)] : undefined, text);
    }
    assert.deepEqual(app.reads, [`/api/v1/conversations/${conversationId}`, members]);
    assert.equal(app.sends.length, cases.length);
  });
}

for (const parent of [undefined, "group"]) {
  test(`skips the roster for a DM ${parent ? "topic" : "conversation"}`, async (t) => {
    const app = setup(t, { type: "DM", parent_conversation_id: parent });
    await app.send("@张三");
    assert.deepEqual(app.reads, [detail]);
    assert.equal(app.sends.length, 1);
    await app.send("@张三");
    assert.deepEqual(app.reads, [detail]);
    assert.deepEqual(app.sends.map((body) => body.content.body.text), ["@张三", "@张三"]);
    assert.ok(app.sends.every((body) => !("mentions" in body)));
  });
}

test("puts each notification on its first matching chunk and carries split names to the last chunk", async (t) => {
  const app = setup(t);
  await app.send(`@张三 ${"x".repeat(2996)}@张三 @李四`);
  assert.deepEqual(app.sends.map((body) => body.mentions), [[mention("zhang")], [mention("li")]]);
  app.sends.length = 0;
  await app.send(`${"x".repeat(2994)}@Alice Wong`);
  assert.deepEqual(app.sends.map((body) => body.mentions), [undefined, [mention("wong")]]);
});

for (const path of [detail, members]) {
  test(`sends once after a failed lookup at ${path} and retries after five seconds`, async (t) => {
    t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
    const app = setup(t);
    app.failWith(async (actual) => { if (path === actual) throw Error("unavailable"); });
    await app.send("@张三");
    assert.deepEqual(app.sends.map((body) => body.mentions), [undefined]);
    app.failWith();
    t.mock.timers.tick(4_999);
    await app.send("@张三");
    t.mock.timers.tick(1);
    await app.send("@张三");
    assert.deepEqual(app.sends.map((body) => body.mentions), [undefined, undefined, [mention("zhang")]]);
  });

  test(`bounds a slow lookup at ${path} and keeps the late roster`, async (t) => {
    t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
    const app = setup(t);
    const { promise, resolve } = Promise.withResolvers<void>();
    app.failWith(async (actual) => { if (path === actual) await promise; });
    const send = app.send("@张三");
    await new Promise(setImmediate);
    t.mock.timers.tick(2_999);
    await new Promise(setImmediate);
    assert.equal(app.sends.length, 0);
    t.mock.timers.tick(1);
    await send;
    assert.deepEqual(app.sends.map((body) => body.mentions), [undefined]);
    resolve();
    await new Promise(setImmediate);
    await app.send("@张三");
    assert.deepEqual(app.sends.map((body) => body.mentions), [undefined, [mention("zhang")]]);
  });
}

test("uses the old roster when refreshing fails, and refreshes after five seconds", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
  const app = setup(t);
  await app.send("@张三");
  t.mock.timers.tick(60_000);
  app.failWith(async () => { throw Error("unavailable"); });
  await app.send("@张三");
  app.failWith();
  t.mock.timers.tick(5_000);
  await app.send("@张三");
  assert.deepEqual(app.sends.map((body) => body.mentions), Array(3).fill([mention("zhang")]));
  assert.deepEqual(app.reads, [detail, members, members, members]);
});
