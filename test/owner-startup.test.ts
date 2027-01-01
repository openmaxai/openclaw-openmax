import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate, setTimeout as delay } from "node:timers/promises";
import { test, type TestContext } from "node:test";

interface Scenario {
  steps: string[];
  cached?: boolean;
  owner?: string;
  failures?: number;
  waitForMember?: Promise<void>;
  waitForTicket?: Promise<void>;
  missingMemberId?: boolean;
  invalidMember?: boolean;
  waitForStart?: Promise<void>;
  configEvent?: (event: string) => Promise<void>;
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
      scenario.configEvent = (event) => this.options.callbacks.onConfigEvent(org, { event, data: {} });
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
    apiPath(path: string) { return path; }
    async getForOrg(orgId: string, path: string) {
      assert.equal(orgId, "org");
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
      },
    },
  };
  plugin.register({
    runtime: {
      state: { resolveStateDir: () => dir },
      config: {
        async mutateConfigFile({ afterWrite, mutate }: any) {
          const draft = structuredClone(cfg);
          mutate(draft);
          steps.push(`write:${draft.channels.openmax.owner?.memberId}:${afterWrite.mode}`);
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
