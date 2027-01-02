import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate, setTimeout as delay } from "node:timers/promises";
import { test, type TestContext } from "node:test";
import type { AccessLike } from "../helpers.ts";

interface Scenario {
  steps: string[];
  cached?: boolean;
  owner?: string;
  failures?: number;
  waitForMember?: Promise<void>;
  waitForTicket?: Promise<void>;
  missingMemberId?: boolean;
  emptyPolicy?: boolean;
  policy?: { dm_policy: string; group_scope: string; group_allowlist: string[]; groups: unknown[]; updated_at: number };
  reports?: unknown[];
  policyRead?: () => Promise<void>;
  usePolicyFetch?: boolean;
  legacyWrites?: Array<{ owner?: { memberId?: string }; access?: AccessLike }>;
  initialAccess?: AccessLike;
  configEvent?: (event: string, data?: unknown) => Promise<void>;
  invalidMember?: boolean;
  waitForStart?: Promise<void>;
  bindOwner?: (memberId: string, name: string) => void;
  liveOwner?: () => string | undefined;
}

let scenario: Scenario;
const sdk = {
  AsService: class {},
  CommService: class {},
  CwsAgentBridge: class {
    options: any;
    constructor(options: any) { this.options = options; }
    async start() {
      scenario.steps.push("start");
      const org = this.options.orgConfigs[0];
      scenario.configEvent = (event, data = {}) => this.options.callbacks.onConfigEvent(org, { event, data });
      scenario.bindOwner = (memberId, name) => this.options.callbacks.onOwnerBind(org.org_id, memberId, name);
      scenario.liveOwner = () => org.owner.member_id;
      await scenario.waitForStart;
      void this.options.tokenManager.getWsTicket(org.org_id).then(
        () => scenario.steps.push(`connect:${org.owner.member_id ?? ""}`),
        () => {},
      );
    }
    async stop() { scenario.steps.push("stop"); }
  },
  CwsHttpClient: class {
    options: { fetch?: typeof fetch };
    constructor(options: { fetch?: typeof fetch }) { this.options = options; }
    apiPath(path: string) { return path; }
    async getForOrg(orgId: string, path: string) {
      assert.equal(orgId, "org");
      if (path.endsWith("/policy")) {
        await scenario.policyRead?.();
        if (scenario.usePolicyFetch) return (await this.options.fetch!("http://127.0.0.1" + path)).json();
        if (scenario.emptyPolicy) return {};
        return scenario.policy ?? { dm_policy: "owner", updated_at: 1 };
      }
      scenario.steps.push(`read:${path}`);
      if (path !== "/members/self") return { display_name: "Owner" };
      await scenario.waitForMember;
      if (scenario.failures) {
        scenario.failures--;
        throw new Error("member unavailable");
      }
      if (scenario.invalidMember) return null;
      return { display_name: "Agent", owner_member_id: scenario.owner };
    }
    async putForOrg(orgId: string, path: string, payload: Omit<NonNullable<Scenario["policy"]>, "updated_at">) {
      assert.equal(orgId, "org");
      assert.equal(path, "/agents/self/reported-policy");
      scenario.reports?.push(structuredClone(payload));
      if (scenario.reports) scenario.steps.push("report");
      if (scenario.policy) scenario.policy = { ...payload, updated_at: scenario.policy.updated_at + 1 };
    }
  },
  TokenManager: class {
    options: any;
    constructor(options: any) { this.options = options; }
    async getAccessToken(orgId: string) {
      assert.equal(orgId, "org");
      scenario.steps.push("token");
      if (!scenario.cached) await this.exchange(orgId);
    }
    async exchange(orgId: string) {
      scenario.steps.push("exchange");
      if (!scenario.missingMemberId) this.options.onMemberId(orgId, "self");
    }
    async getWsTicket() { await scenario.waitForTicket; }
  },
  createMentionRegistry() { return {}; },
  parseEndpoint() {},
  splitMessage() {},
};

// Exercise the registered gateway handler without starting an OpenClaw host
// or making network requests. The Runner harness covers the actual SDK/host.
const mockExportKey = Symbol.for("openmax-owner-startup-test");
Object.assign(globalThis, { [mockExportKey]: sdk });
const hook = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "openclaw/plugin-sdk/core") {
      return { url: "data:text/javascript,export const emptyPluginConfigSchema = () => ({})", shortCircuit: true };
    }
    if (specifier === "@openmaxai/openmax-agent-sdk") {
      const source = Object.keys(sdk).map((name) =>
        `export const ${name} = globalThis[Symbol.for("openmax-owner-startup-test")].${name};`,
      ).join("\n");
      return { url: `data:text/javascript,${encodeURIComponent(source)}`, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
});
const { default: plugin } = await import("../index.ts");
hook.deregister();

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

function begin(t: TestContext, options: Omit<Scenario, "steps">, localOwner?: string, controller = new AbortController()) {
  scenario = { steps: [], ...options };
  const steps = scenario.steps;
  const dir = mkdtempSync(join(tmpdir(), "openmax-owner-startup-"));
  let gateway: any;
  const cfg = {
    channels: {
      openmax: {
        coreUrl: "http://127.0.0.1",
        wsUrl: "ws://127.0.0.1",
        orgId: "org",
        agentToken: "test-placeholder",
        ...(localOwner ? { owner: { memberId: localOwner } } : {}),
        ...(options.initialAccess ? { access: options.initialAccess } : {}),
      },
    },
  };
  plugin.register({
    runtime: {
      state: { resolveStateDir: () => dir },
      config: options.legacyWrites ? {
        loadConfig: () => cfg,
        async writeConfigFile(draft: typeof cfg) {
          options.legacyWrites?.push(draft.channels.openmax);
        },
      } : {
        async mutateConfigFile({ afterWrite, mutate }: any) {
          const draft = structuredClone(cfg);
          mutate(draft);
          const openmax = draft.channels.openmax;
          if (openmax.owner?.memberId) steps.push(`write:${openmax.owner.memberId}:${afterWrite.mode}`);
          if ("access" in openmax) steps.push(`write-access:${afterWrite.mode}`);
        },
      },
    },
    registerChannel({ plugin: channel }: any) { gateway = channel.gateway; },
    logger: { info() {} },
  } as any);
  const done = gateway.startAccount({
    cfg,
    abortSignal: controller.signal,
    log: { warn: (message: string) => steps.push(message) },
  });
  t.after(async () => {
    controller.abort();
    const cleanup = new AbortController();
    try {
      await Promise.race([done, delay(500, undefined, { signal: cleanup.signal })]);
    } finally {
      cleanup.abort();
      rmSync(dir, { force: true, recursive: true });
    }
  });
  return { controller, done, steps, cfg, gateway };
}

for (const cached of [false, true]) {
  test(`reads and persists Owner before connecting without agentId (cached token: ${cached})`, async (t) => {
    const { steps } = begin(t, { cached, owner: "server-owner" });
    await setImmediate();
    assert.deepEqual(steps, [
      "token", "exchange", "read:/members/self", "read:/members/server-owner",
      "write:server-owner:none", "start", "connect:server-owner",
    ]);
  });
}

test("failed reads wait with increasing delays before connecting with the server Owner", async (t) => {
  const { steps } = begin(t, { cached: true, owner: "server-owner", failures: 2 });
  await setImmediate();
  assert.match(steps.at(-1)!, /member unavailable.*1000ms/);
  assert.ok(!steps.includes("start"));
  await delay(1_020);
  assert.match(steps.at(-1)!, /member unavailable.*2000ms/);
  assert.ok(!steps.includes("start"));
  await delay(2_020);
  assert.deepEqual(steps.slice(-3), ["write:server-owner:none", "start", "connect:server-owner"]);
});

test("failed read retains an existing local Owner and connects", async (t) => {
  const { steps } = begin(t, { failures: 1 }, "local-owner");
  await setImmediate();
  assert.match(steps.at(-3)!, /member unavailable.*keeping local owner/);
  assert.deepEqual(steps.slice(-2), ["start", "connect:local-owner"]);
  assert.ok(!steps.some((step) => step.startsWith("write:")));
});

test("successful read with no Owner connects without persisting a binding", async (t) => {
  const { steps } = begin(t, {});
  await setImmediate();
  assert.deepEqual(steps, ["token", "exchange", "read:/members/self", "start", "connect:"]);
});

test("does not rewrite the same Owner", async (t) => {
  const { steps } = begin(t, { owner: "same-owner" }, "same-owner");
  await setImmediate();
  assert.deepEqual(steps, ["token", "exchange", "read:/members/self", "start", "connect:same-owner"]);
});

test("missing member ID is a read failure that prevents connection", async (t) => {
  const { steps } = begin(t, { cached: true, missingMemberId: true });
  await setImmediate();
  assert.match(steps.at(-1)!, /self member_id unavailable.*1000ms/);
  assert.ok(!steps.includes("start"));
});

test("abort during retry clears the delay and exits without connecting", async (t) => {
  const { controller, done, steps } = begin(t, { failures: 1 });
  await setImmediate();
  assert.match(steps.at(-1)!, /retrying in 1000ms/);
  controller.abort();
  await done;
  await setImmediate();
  assert.equal(steps.filter((step) => step === "read:/members/self").length, 1);
  assert.ok(!steps.includes("start"));
});

test("abort exits while the member request is pending and discards its result", { timeout: 1_000 }, async (t) => {
  const member = deferred();
  t.signal.addEventListener("abort", member.resolve, { once: true });
  const { controller, done, steps } = begin(t, { waitForMember: member.promise, owner: "server-owner" });
  await setImmediate();
  assert.equal(steps.at(-1), "read:/members/self");
  try {
    controller.abort();
    await done;
  } finally {
    member.resolve();
  }
  await setImmediate();
  assert.ok(!steps.some((step) => step === "start" || step.startsWith("write:")));
});

test("abort during ticket minting prevents a late connection", async (t) => {
  const ticket = deferred();
  const { controller, done, steps } = begin(t, { waitForTicket: ticket.promise });
  await setImmediate();
  assert.equal(steps.at(-1), "start");
  controller.abort();
  await done;
  ticket.resolve();
  await setImmediate();
  assert.equal(steps.at(-1), "stop");
  assert.ok(!steps.includes("connect:"));
});

test("the registered gateway reports and persists a batched web edit against the server baseline", async (t) => {
  const original = {
    dm_policy: "owner", group_scope: "allowlist", group_allowlist: ["group"],
    dm_allowlist: [], groups: [{ conversation_id: "group", mode: "smart", allow_from: ["*"] }], updated_at: 1,
  };
  const reports: unknown[] = [];
  const { steps } = begin(t, { policy: original, reports });
  await setImmediate();
  assert.ok(scenario.configEvent, "registered bridge did not start");
  const writes = steps.filter((step) => step.startsWith("write-access:")).length;
  await scenario.configEvent("agent.config.dm_policy_changed", { policy: "open" });
  await scenario.configEvent("agent.config.group_scope_changed", { scope: "open" });
  assert.equal(scenario.policy?.dm_policy, "owner");
  assert.equal(steps.filter((step) => step.startsWith("write-access:")).length, writes);
  const updated = { ...original, dm_policy: "open", group_scope: "open" };
  const { updated_at: _, ...expectedReport } = updated;
  const deadline = Date.now() + 2_500;
  while (reports.length === 0 && Date.now() < deadline) await delay(10);
  assert.deepEqual(reports, [expectedReport]);
  assert.deepEqual(scenario.policy, { ...updated, updated_at: 2 });
  assert.equal(steps.at(-1), "write-access:none");
});

test("persists the server policy before starting the bridge", async (t) => {
  const policy = {
    dm_policy: "open", group_scope: "allowlist", group_allowlist: [], groups: [], updated_at: 1,
  };
  const { steps } = begin(t, { policy });
  await setImmediate();
  assert.ok(steps.includes("start"), "bridge started");
  assert.deepEqual(steps.filter((step) => step === "write-access:none" || step === "start"),
    ["write-access:none", "start"]);
});

test("reports a pending web edit before stopping the bridge", async (t) => {
  const policy = {
    dm_policy: "owner", group_scope: "allowlist", group_allowlist: [], groups: [], updated_at: 1,
  };
  const reports: unknown[] = [];
  const { controller, done, steps } = begin(t, { policy, reports });
  await setImmediate();
  assert.ok(scenario.configEvent, "registered bridge started");
  await scenario.configEvent("agent.config.dm_policy_changed", { policy: "open" });
  assert.equal(reports.length, 0);
  controller.abort();
  await done;
  assert.deepEqual(reports, [{
    dm_policy: "open", dm_allowlist: [], group_scope: "allowlist", group_allowlist: [], groups: [],
  }]);
  assert.equal(scenario.policy?.dm_policy, "open");
  assert.deepEqual(steps.filter((step) => step === "report" || step === "stop"), ["report", "stop"]);
});

test("an invalid member response retries without connecting", async (t) => {
  const { steps } = begin(t, { invalidMember: true });
  await setImmediate();
  assert.match(steps.at(-1)!, /invalid self member response.*retrying/);
  assert.ok(!steps.includes("start"));
});

test("an Owner change event updates live and saved Owner", async (t) => {
  const { steps } = begin(t, { owner: "old-owner" }, "old-owner");
  await setImmediate();
  assert.ok(scenario.configEvent);
  scenario.owner = "new-owner";
  await scenario.configEvent("agent.config.owner_changed");
  assert.equal(scenario.liveOwner?.(), "new-owner");
  assert.ok(steps.includes("write:new-owner:none"));
});

test("an aborted account stops a bridge whose start finishes late", { timeout: 1_000 }, async (t) => {
  const starting = deferred();
  const { controller, done, steps } = begin(t, { waitForStart: starting.promise });
  try {
    await setImmediate();
    assert.ok(steps.includes("start"));
    controller.abort();
    await done;
  } finally {
    starting.resolve();
  }
  await setImmediate();
  assert.ok(steps.includes("stop"));
});

test("the periodic Owner sync reads and saves an Owner change", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const { steps } = begin(t, { owner: "old-owner" }, "old-owner");
  await setImmediate();
  scenario.owner = "new-owner";
  t.mock.timers.tick(5 * 60 * 1000);
  await setImmediate();
  assert.equal(scenario.liveOwner?.(), "new-owner");
  assert.ok(steps.includes("write:new-owner:none"));
});

test("an account with an already aborted signal exits without starting", { timeout: 1_000 }, async (t) => {
  const controller = new AbortController();
  controller.abort();
  const { done, steps } = begin(t, {}, undefined, controller);
  await done;
  assert.deepEqual(steps, []);
});

test("legacy Owner saves keep the previous policy until the web edit is reported", { timeout: 2_000 }, async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const writes: NonNullable<Scenario["legacyWrites"]> = [];
  const reports: unknown[] = [];
  const initialAccess: AccessLike = { dmPolicy: "owner", groupPolicy: "allowlist", dmAllowFrom: [], groups: {} };
  begin(t, {
    owner: "old-owner",
    initialAccess,
    legacyWrites: writes,
    reports,
    policy: { dm_policy: "owner", group_scope: "allowlist", group_allowlist: [], groups: [], updated_at: 1 },
  }, "old-owner");
  await setImmediate();
  assert.ok(scenario.configEvent);
  await scenario.configEvent("agent.config.dm_policy_changed", { policy: "open" });
  scenario.owner = "new-owner";
  await scenario.configEvent("agent.config.owner_changed");

  assert.equal(writes.length, 1);
  assert.equal(writes[0].owner?.memberId, "new-owner");
  assert.deepEqual(writes[0].access, initialAccess);
  assert.equal(reports.length, 0);

  t.mock.timers.tick(1_000);
  await setImmediate();
  assert.equal(reports.length, 1);
  assert.equal(scenario.policy?.dm_policy, "open");
  assert.equal(writes.length, 2);
  assert.equal(writes[1].owner?.memberId, "new-owner");
  assert.deepEqual(writes[1].access, { ...initialAccess, dmPolicy: "open" });

  scenario.owner = "latest-owner";
  await scenario.configEvent("agent.config.owner_changed");
  assert.equal(writes.length, 3);
  assert.equal(writes[2].owner?.memberId, "latest-owner");
  assert.deepEqual(writes[2].access, { ...initialAccess, dmPolicy: "open" });
});

for (const reuseConfig of [true, false]) {
  test(`first-DM Owner binding follows config identity on account restart (reuse: ${reuseConfig})`, { timeout: 1_000 }, async (t) => {
    const { controller, done, steps, cfg, gateway } = begin(t, {});
    await setImmediate();
    assert.ok(scenario.bindOwner);
    scenario.bindOwner("alice", "Alice");
    await setImmediate();
    assert.ok(steps.includes("write:alice:none"));
    controller.abort();
    await done;

    const next = new AbortController();
    const restarted = gateway.startAccount({ cfg: reuseConfig ? cfg : structuredClone(cfg), abortSignal: next.signal });
    try {
      await setImmediate();
      assert.equal(steps.at(-1), reuseConfig ? "connect:alice" : "connect:");
    } finally {
      next.abort();
      await restarted;
    }
  });
}

test("a cancelled startup does not persist a late policy response", { timeout: 1_000 }, async (t) => {
  const pending = deferred();
  const reads = deferred();
  const { controller, done, steps } = begin(t, {
    policyRead: () => {
      reads.resolve();
      return pending.promise;
    },
    policy: { dm_policy: "open", group_scope: "allowlist", group_allowlist: [], groups: [], updated_at: 1 },
  });
  t.after(pending.resolve);
  await reads.promise;
  controller.abort();
  await done;
  pending.resolve();
  await setImmediate();
  assert.ok(!steps.includes("write-access:none"));
  assert.ok(!steps.includes("start"));
});

test("a cancelled startup does not report local policy after a late empty response", { timeout: 1_000 }, async (t) => {
  const pending = deferred();
  const reads = deferred();
  const reports: unknown[] = [];
  const { controller, done, steps } = begin(t, {
    policyRead: () => {
      reads.resolve();
      return pending.promise;
    },
    emptyPolicy: true,
    initialAccess: { dmPolicy: "open", groupPolicy: "allowlist" },
    reports,
  });
  t.after(pending.resolve);
  await reads.promise;
  controller.abort();
  await done;
  pending.resolve();
  await setImmediate();
  assert.deepEqual(reports, [], "cancelled startup issued a policy PUT");
  assert.ok(!steps.includes("write-access:none"));
  assert.ok(!steps.includes("start"));
});

test("a stuck startup policy request is aborted and the account connects", { timeout: 1_000 }, async (t) => {
  const timeout = new AbortController();
  const requested = deferred();
  const timeoutCall = t.mock.method(AbortSignal, "timeout", () => timeout.signal);
  const fetchCall = t.mock.method(globalThis, "fetch", (_url, init?: RequestInit) => {
    const signal = init?.signal;
    assert.ok(signal);
    requested.resolve();
    return new Promise<Response>((_resolve, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    });
  });
  const { steps } = begin(t, { usePolicyFetch: true });
  await requested.promise;
  assert.deepEqual(timeoutCall.mock.calls.map(({ arguments: args }) => args), [[4_000]]);
  assert.equal(fetchCall.mock.callCount(), 1);
  assert.ok(!steps.includes("start"));
  timeout.abort();
  await setImmediate();
  assert.ok(steps.includes("connect:"));
  assert.ok(!steps.includes("write-access:none"));
});
