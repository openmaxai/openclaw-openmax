import assert from "node:assert/strict";
import { setImmediate, setTimeout as delay } from "node:timers/promises";
import { test, type TestContext } from "node:test";
import { PolicySync } from "../helpers.ts";
import type { AccessLike, ReportedPolicyPayload, ServerPolicySnapshot } from "../helpers.ts";

const initialPolicy = {
  dm_policy: "owner",
  dm_allowlist: [],
  group_scope: "allowlist",
  group_allowlist: ["retained-group"],
  groups: [{ conversation_id: "retained-group", mode: "smart", allow_from: ["*"] }],
};

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

function server(stored = true) {
  // Web edits only emit a frame. GET changes only after a successful report.
  let policy: ServerPolicySnapshot = stored ? { ...structuredClone(initialPolicy), updated_at: 1 } : { updated_at: 0 };
  const reports: ReportedPolicyPayload[] = [];
  const attempts: ReportedPolicyPayload[] = [];
  const calls: string[] = [];
  const fake = {
    attempts, reports, calls,
    read: async () => structuredClone(policy),
    beforeRead: async () => {},
    beforeReport: async (_payload: ReportedPolicyPayload) => {},
    async getPolicy() {
      calls.push("GET");
      await fake.beforeRead();
      return fake.read();
    },
    async report(payload: ReportedPolicyPayload) {
      calls.push("PUT");
      attempts.push(structuredClone(payload));
      await fake.beforeReport(payload);
      reports.push(structuredClone(payload));
      policy = {
        ...structuredClone({ ...payload, groups: payload.group_scope === "disabled" ? [] : payload.groups }),
        updated_at: Number(policy.updated_at) + 1,
      };
    },
  };
  return fake;
}

function plugin(t: TestContext, fake: ReturnType<typeof server>, write = async (_access: AccessLike) => {}) {
  let access: AccessLike = { dmPolicy: "owner", groupPolicy: "open" };
  const cancelled = new AbortController();
  const writes: AccessLike[] = [];
  const policy = new PolicySync({
    getAccess: () => access,
    setAccess: (current) => { access = current; },
    getServerPolicy: fake.getPolicy,
    putReportedPolicy: fake.report,
    async persistAccess(snapshot) {
      await write(snapshot);
      writes.push(snapshot);
    },
    cancelRequests: () => cancelled.abort(),
  });
  t.after(() => policy.stop());
  return {
    policy, writes, cancelled,
    live: () => access,
    dm(value: string) { policy.apply("agent.config.dm_policy_changed", { policy: value }); },
    scope(value: string) { policy.apply("agent.config.group_scope_changed", { scope: value }); },
  };
}

async function until(check: () => boolean, timeout = 4_500) {
  const end = Date.now() + timeout;
  while (!check()) {
    assert.ok(Date.now() < end, "policy operation timed out");
    await delay(10);
  }
}

test("edit within five minutes of the seed uses a direct report and survives restart", async (t) => {
  const fake = server(false);
  const account = plugin(t, fake);
  await account.policy.reconcile();
  assert.deepEqual(fake.calls, ["GET", "PUT", "GET"]);
  account.dm("open");
  await until(() => fake.reports.length === 2 && account.writes.length === 2);
  assert.deepEqual(fake.calls, ["GET", "PUT", "GET", "PUT", "GET"]);
  assert.equal((await fake.read()).dm_policy, "open");
  await account.policy.stop();

  const restarted = plugin(t, fake);
  await restarted.policy.reconcile();
  assert.equal(restarted.live().dmPolicy, "open");
  assert.equal(fake.reports.length, 2);
});

test("events from one save produce one report and one config write containing both fields", async (t) => {
  const fake = server();
  const account = plugin(t, fake);
  await account.policy.reconcile();
  account.writes.length = 0;
  account.dm("open");
  account.scope("disabled");
  assert.equal(account.live().dmPolicy, "open");
  assert.equal(account.live().groupPolicy, "disabled");
  await until(() => account.writes.length === 1);

  assert.equal(fake.reports.length, 1);
  assert.equal((await fake.read()).dm_policy, "open");
  assert.equal((await fake.read()).group_scope, "disabled");
  assert.deepEqual(await fake.read(), {
    ...initialPolicy, dm_policy: "open", group_scope: "disabled", groups: [], updated_at: 2,
  });
  assert.equal(account.writes[0].dmPolicy, "open");
  assert.equal(account.writes[0].groupPolicy, "disabled");
});

test("independent saves several seconds apart are reported in order", async (t) => {
  const fake = server();
  const account = plugin(t, fake);
  await account.policy.reconcile();
  account.dm("open");
  await delay(2_100);
  assert.equal((await fake.read()).dm_policy, "open");
  account.dm("owner");
  await until(() => fake.reports.length === 2);
  assert.deepEqual(fake.reports.map((p) => p.dm_policy), ["open", "owner"]);
  assert.equal((await fake.read()).dm_policy, "owner");
});

test("pending startup GET buffers edits and protects the server group allowlist and modes", async (t) => {
  const fake = server();
  const account = plugin(t, fake);
  const firstRead = deferred();
  fake.beforeRead = () => firstRead.promise;
  const starting = account.policy.reconcile();
  await setImmediate();
  account.dm("open");
  assert.equal(account.live().dmPolicy, "owner");
  assert.equal(fake.attempts.length, 0);
  fake.beforeRead = async () => {};
  firstRead.resolve();
  await starting;
  await until(() => fake.reports.length === 1);
  assert.deepEqual(await fake.read(), { ...initialPolicy, dm_policy: "open", updated_at: 2 });
});

test("a failing baseline read retries without reporting local defaults", async (t) => {
  const fake = server();
  const account = plugin(t, fake);
  fake.beforeRead = async () => { throw new Error("GET unavailable"); };
  await account.policy.reconcile();
  account.dm("open");
  assert.equal(fake.attempts.length, 0);
  fake.beforeRead = async () => {};
  await until(() => fake.reports.length === 1);
  assert.deepEqual(await fake.read(), { ...initialPolicy, dm_policy: "open", updated_at: 2 });
});

test("retries a failed startup read and saves the server policy without a web edit", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const fake = server();
  const account = plugin(t, fake);
  fake.beforeRead = async () => { throw new Error("GET unavailable"); };
  await account.policy.reconcile();
  assert.equal(account.writes.length, 0);
  fake.beforeRead = async () => {};
  t.mock.timers.tick(2_000);
  await setImmediate();
  assert.deepEqual(fake.calls, ["GET", "GET"]);
  assert.equal(account.live().groupPolicy, "allowlist");
  assert.equal(account.writes.length, 1);
  assert.equal(account.writes[0].groups?.["retained-group"].mode, "smart");
  assert.equal(fake.reports.length, 0);
});

test("rejects malformed startup policy responses and adopts the server policy after retry", async (t) => {
  for (const malformed of [[], "<html>gateway</html>"]) {
    await t.test(Array.isArray(malformed) ? "array response" : "HTML response", async (t) => {
      t.mock.timers.enable({ apis: ["setTimeout"] });
      const fake = server();
      const readPolicy = fake.getPolicy;
      let recovered = false;
      fake.getPolicy = async () => {
        if (recovered) return readPolicy();
        fake.calls.push("GET");
        return malformed as unknown as ServerPolicySnapshot;
      };
      const account = plugin(t, fake);

      await account.policy.reconcile();
      assert.deepEqual(fake.calls, ["GET"]);
      assert.equal(account.writes.length, 0);

      recovered = true;
      t.mock.timers.tick(2_000);
      await setImmediate();

      assert.deepEqual(fake.calls, ["GET", "GET"]);
      const expected = {
        dmPolicy: "owner",
        dmAllowFrom: [],
        groupPolicy: "allowlist",
        groups: { "retained-group": { mode: "smart", allowFrom: ["*"] } },
      };
      assert.deepEqual(account.live(), expected);
      assert.deepEqual(account.writes, [expected]);
    });
  }
});

test("keeps and reports a web edit received during a reconcile read of newer server policy", async (t) => {
  const fake = server();
  const account = plugin(t, fake);
  await account.policy.reconcile();
  await fake.report({ ...initialPolicy, dm_policy: "allowlist" });
  const blocked = deferred();
  fake.beforeRead = () => blocked.promise;
  const periodic = account.policy.reconcile();
  try {
    await setImmediate();
    assert.equal(fake.calls.at(-1), "GET");
    account.dm("open");
    blocked.resolve();
    await periodic;
    assert.equal(account.live().dmPolicy, "open");
    assert.equal(fake.reports.length, 2);
    assert.equal(fake.reports[1].dm_policy, "open");
    assert.equal((await fake.read()).dm_policy, "open");
  } finally {
    blocked.resolve();
  }
});

test("failed report does not persist or pull and retries the edit", async (t) => {
  const fake = server();
  const account = plugin(t, fake);
  await account.policy.reconcile();
  account.writes.length = 0;
  fake.beforeReport = async () => { throw new Error("PUT unavailable"); };
  account.dm("open");
  await until(() => fake.attempts.length === 1);
  assert.equal((await fake.read()).dm_policy, "owner");
  assert.deepEqual(fake.calls, ["GET", "PUT"]);
  assert.equal(account.writes.length, 0);
  fake.beforeReport = async () => {};
  await until(() => account.writes.length === 1);
  assert.equal(fake.attempts.length, 2);
  assert.equal(fake.reports.length, 1);
  assert.equal((await fake.read()).dm_policy, "open");
});

test("backs off to the reconcile interval when reads succeed but seeding keeps failing", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const fake = server(false);
  const account = plugin(t, fake);
  const attempts: number[] = [];
  fake.beforeReport = async () => {
    attempts.push(Date.now());
    throw new Error("PUT unavailable");
  };
  await account.policy.reconcile();
  assert.equal(attempts.length, 1);
  for (const gap of [2, 4, 8, 16, 32, 64, 128, 256, 300, 300]) {
    const count = attempts.length;
    t.mock.timers.tick(gap * 1_000 - 1);
    await setImmediate();
    assert.equal(attempts.length, count);
    t.mock.timers.tick(1);
    await setImmediate();
    assert.equal(attempts.length, count + 1);
    assert.equal(attempts[count] - attempts[count - 1], gap * 1_000);
  }
  assert.equal(fake.reports.length, 0);
});

for (const succeeds of [false, true]) {
  test(`reports a new edit received while the prior report is in flight (prior success: ${succeeds})`, async (t) => {
    const fake = server();
    const account = plugin(t, fake);
    await account.policy.reconcile();
    const first = deferred();
    fake.beforeReport = async () => {
      await first.promise;
      if (!succeeds) throw new Error("first PUT unavailable");
    };
    account.dm("open");
    await until(() => fake.attempts.length === 1);
    account.scope("disabled");
    fake.beforeReport = async () => {};
    first.resolve();
    await until(() => fake.attempts.length === 2 && fake.reports.length === (succeeds ? 2 : 1));
    assert.equal((await fake.read()).dm_policy, "open");
    assert.equal((await fake.read()).group_scope, "disabled");
    assert.equal(fake.calls[1], "PUT");
    assert.equal(fake.calls[succeeds ? 3 : 2], "PUT");
    if (succeeds) {
      await account.policy.reconcile();
      assert.equal(fake.attempts.length, 2, "reconcile does not resend the already reported edit");
    }
  });
}

test("an account shutdown drains a new edit that arrives while the config write is in flight", async (t) => {
  const fake = server();
  const writing = deferred();
  const account = plugin(t, fake, async (access) => {
    if (access.dmPolicy === "open" && access.groupPolicy !== "disabled") await writing.promise;
  });
  await account.policy.reconcile();
  account.dm("open");
  await until(() => fake.reports.length === 1);
  const stopping = account.policy.stop();
  account.scope("disabled");
  writing.resolve();
  await stopping;
  assert.equal(fake.reports.length, 2);
  assert.equal((await fake.read()).group_scope, "disabled");
  assert.equal(account.writes.at(-1)?.groupPolicy, "disabled");
  assert.equal(account.cancelled.signal.aborted, true);
  const restarted = plugin(t, fake);
  await restarted.policy.reconcile();
  assert.equal(restarted.live().dmPolicy, "open");
  assert.equal(restarted.live().groupPolicy, "disabled");
});

test("shutdown bounds a stuck report and discards the unconfirmed local edit on restart", async (t) => {
  const fake = server();
  const account = plugin(t, fake);
  await account.policy.reconcile();
  const blocked = deferred();
  fake.beforeReport = async () => {
    await blocked.promise;
    throw new Error("PUT cancelled");
  };
  account.cancelled.signal.addEventListener("abort", blocked.resolve, { once: true });
  account.dm("open");
  const started = performance.now();
  await account.policy.stop();
  assert.ok(performance.now() - started < 4_000, "drain exceeded its three-second budget");
  assert.equal(fake.attempts.length, 1);
  assert.equal(fake.reports.length, 0);
  assert.equal((await fake.read()).dm_policy, "owner");
  const restarted = plugin(t, fake);
  await restarted.policy.reconcile();
  assert.equal(restarted.live().dmPolicy, "owner");
});

test("a named group rejection triggers only one retry with that group removed", async (t) => {
  const fake = server();
  const account = plugin(t, fake);
  await account.policy.reconcile();
  account.policy.apply("agent.config.group_allowlist_changed", {
    action: "add", conversation_ids: ["departed-group"],
  });
  fake.beforeReport = async (payload) => {
    const group = payload.group_allowlist.includes("departed-group") ? "departed-group" : "retained-group";
    throw Object.assign(new Error(`group ${group}: not found`), { status: 404 });
  };
  await until(() => fake.attempts.length >= 2);
  assert.equal(fake.attempts.length, 2);
  assert.deepEqual(fake.attempts[1].group_allowlist, ["retained-group"]);
  assert.deepEqual(fake.attempts[1].groups.map((group) => group.conversation_id), ["retained-group"]);
  assert.equal(fake.reports.length, 0);
});

test("a 404 without a named group backs off without pruning the report", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const fake = server();
  const account = plugin(t, fake);
  await account.policy.reconcile();
  fake.beforeReport = async () => { throw Object.assign(new Error("404 page not found"), { status: 404 }); };
  account.dm("open");
  t.mock.timers.tick(1_000);
  await setImmediate();
  assert.equal(fake.attempts.length, 1);
  assert.equal(fake.reports.length, 0);
  fake.beforeReport = async () => {};
  t.mock.timers.tick(2_000);
  await setImmediate();
  assert.deepEqual(fake.reports, [{ ...initialPolicy, dm_policy: "open" }]);
});
