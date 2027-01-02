#!/usr/bin/env node
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { agentId, orgId, ownerId, ownerReply, strangerId } from "../fixtures/owner-loopback.mjs";
import { ready, resolveHost, withGateway } from "./openclaw-host-fixture.mjs";

const checkout = fileURLToPath(new URL("../../", import.meta.url));
const policyPath = `/agents/${agentId}/policy`;
const reportPath = `/agents/${agentId}/reported-policy`;
const initial = {
  dm_policy: "open", dm_allowlist: [], group_scope: "open",
  group_allowlist: [], groups: [], updated_at: 1,
};

function policyFixture() {
  let policy = structuredClone(initial);
  let releaseReport;
  let blockedReport;
  const reports = [];
  const attempts = [];
  return {
    reports, attempts,
    read: () => structuredClone(policy),
    holdFirstReport() {
      blockedReport = new Promise((resolve) => { releaseReport = resolve; });
    },
    release() { releaseReport?.(); },
    async route({ path, method, body, reply }) {
      if (path === policyPath && method === "GET") {
        reply(policy);
        return true;
      }
      if (path === reportPath && method === "PUT") {
        attempts.push(body);
        if (attempts.length === 1) await blockedReport;
        reports.push(body);
        policy = {
          ...body,
          groups: body.group_scope === "disabled" ? [] : body.groups,
          updated_at: policy.updated_at + 1,
        };
        reply({});
        return true;
      }
      return false;
    },
  };
}

function edit(context, event, data) {
  context.fixture.frame({
    type: "system",
    payload: {
      event: `agent.config.${event}`,
      data: { ...data, org_id: orgId, agent_member_id: agentId },
    },
  });
}

async function expectPersisted(context, server, expectedCount, expectedDm) {
  await context.until(() => server.reports.length >= expectedCount, "successful policy report");
  assert.equal(server.read().dm_policy, expectedDm);
  await context.until(() => context.account().access?.dmPolicy === expectedDm, "persisted policy");
  assert.equal(server.reports.length, expectedCount);
}

async function sameProcess(host) {
  const server = policyFixture();
  await withGateway(host, checkout, "current host policy save and same-process restart",
    { localOwner: ownerId, route: server.route }, async (context) => {
      context.start();
      await ready(context);
      const pid = context.pid();
      const acceptedWrites = () => context.logs.filter((line) =>
        /config source revision \d+ accepted \(write\)/.test(line)).length;
      await context.until(() => acceptedWrites() > 0, "host acceptance of startup policy write");

      const startupWrites = acceptedWrites();
      edit(context, "dm_policy_changed", { policy: "owner" });
      await expectPersisted(context, server, 1, "owner");
      await context.until(() => acceptedWrites() > startupWrites, "host acceptance of policy edit write");
      assert.equal(context.fixture.connections.length, 1, "plugin-generated access write reloaded account");

      // The host still sees the config snapshot from before the plugin's none write.
      // Force its real channel reload with a user edit carrying that stale value.
      await context.edit((account) => {
        account.contextMessages = 2;
        account.access.dmPolicy = "open";
      });
      await ready(context, 2);
      assert.equal(context.pid(), pid, "expected a restart within one host process");
      assert.equal(server.read().dm_policy, "owner");
      assert.equal(server.reports.length, 1);
      context.fixture.dm(strangerId, "must be denied after restart");
      await context.until(() => context.fixture.replies.some((r) => r.text !== ownerReply), "stranger denial");
      assert.equal(context.fixture.modelCalls(), 0);
      assert.equal(context.owner(), ownerId);
      context.fixture.dm(ownerId, "must be allowed after restart");
      await context.until(() => context.fixture.replies.some((r) => r.text === ownerReply), "owner reply");
      assert.equal(context.fixture.modelCalls(), 1);
    });
}

async function legacyReload(host, source, baseline = false) {
  const server = policyFixture();
  if (!baseline) server.holdFirstReport();
  try {
    await withGateway(host, source, baseline ? "verify policy regression on v1.2.1" : "legacy host drains edits on reload",
      { localOwner: ownerId, route: server.route }, async (context) => {
        await context.edit((account) => {
          account.access = { dmPolicy: "open", dmAllowFrom: [], groupPolicy: "open", groups: {} };
        });
        context.start();
        await ready(context);
        const editTime = performance.now();
        edit(context, "dm_policy_changed", { policy: "owner" });
        if (baseline) {
          await context.until(() => context.account().access?.dmPolicy === "owner", "baseline applied event locally");
          await ready(context, 2);
          await delay(Math.max(0, 4_000 - (performance.now() - editTime)), undefined, { signal: context.signal });
          assert.equal(server.read().dm_policy, "open", "v1.2.1 unexpectedly fixed reporting");
          assert.equal(server.reports.length, 0);
          return;
        }

        await context.until(() => server.attempts.length === 1, "first policy report in flight");
        assert.equal(server.read().dm_policy, "open");
        server.release();
        await expectPersisted(context, server, 1, "owner");
        // The legacy writer has started a real config reload. Send a new edit
        // in that window, before the first account is disconnected.
        assert.equal(context.fixture.connections.length, 1);
        edit(context, "group_scope_changed", { scope: "disabled" });
        await context.until(() => server.reports.length === 2, "second policy report during reload");
        await ready(context, 2);
        assert.equal(server.read().group_scope, "disabled");
        assert.equal(server.read().dm_policy, "owner");
        await context.until(() => context.account().access?.groupPolicy === "disabled", "both edits persisted");
      });
  } finally {
    server.release();
  }
}

if (process.argv.includes("--help") || process.argv.length !== 5) {
  console.log("Usage: node test/helpers/verify-policy-host.mjs <2026.3.7-host-package> <current-host-package> <v1.2.1-checkout>");
  if (!process.argv.includes("--help")) process.exitCode = 2;
} else {
  const [legacy, current, baseline] = process.argv.slice(2);
  const oldHost = resolveHost(legacy);
  const currentHost = resolveHost(current);
  assert.equal(oldHost.version, "2026.3.7");
  assert.notEqual(currentHost.version, oldHost.version);
  await legacyReload(oldHost, baseline, true);
  await legacyReload(oldHost, checkout);
  await sameProcess(currentHost);
}
