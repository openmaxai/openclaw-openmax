#!/usr/bin/env node
import assert from "node:assert/strict";
import { readFileSync, statSync } from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { ownerId, ownerReply, strangerId } from "../fixtures/owner-loopback.mjs";
import { hostReady, ready, reloadComplete, resolveHost, withGateway } from "./openclaw-host-fixture.mjs";

const checkout = fileURLToPath(new URL("../../", import.meta.url));
const legacyVersion = "2026.3.7";

function usage() {
  console.log("Usage: node test/helpers/verify-owner-host.mjs <legacy-host-package> <current-host-package> <v1.2.1-checkout>");
  console.log("Run npm ci in the head and baseline checkouts first. Supply the actual openclaw npm package directories.");
  console.log("Use a Node version supported by both hosts, such as Node 24.16+ with OpenClaw 2026.12.24.");
  console.log("The script runs the real gateways on loopback with local CWS and model fixtures.");
}

function assertOwnerBeforeConnect({ events, owner }, connection = 1) {
  const opened = events.find((event) => event.type === "ws-open" && event.count === connection);
  assert.ok(opened, `Fixture connection ${connection} did not open`);
  // The WS server reads the persisted config at the instant it accepts the
  // upgrade. This cannot pass because of a write observed after the upgrade.
  assert.equal(opened.owner, ownerId, "CWS accepted a socket before OpenClaw persisted the server Owner");
  assert.equal(owner(), ownerId);
}

function modelReplies(fixture) {
  return fixture.replies.filter((reply) => reply.text === ownerReply);
}

async function expectOneReply(context) {
  await context.until(() => modelReplies(context.fixture).length > 0, "one model reply");
  await delay(800, undefined, { signal: context.signal });
  assert.equal(modelReplies(context.fixture).length, 1);
  assert.equal(context.fixture.modelCalls(), 1);
}

async function firstMessage(context, { baseline = false, afterReload = false } = {}) {
  const { configFile, events, fixture, owner, start, until, version } = context;
  fixture.delayModel(1200);
  start();
  let countAtSend = 1;
  let inboxSync;
  if (afterReload) {
    let reloadIndex;
    await until(() => {
      let readyCount = 0;
      reloadIndex = events.findIndex((event) =>
        (event.type === "reload" && reloadComplete.test(event.line)) ||
        (event.type === "host-ready" && ++readyCount === 2));
      return reloadIndex >= 0;
    }, "legacy host reload completion");
    await until(() => {
      const after = events.slice(reloadIndex + 1);
      const socketIndex = after.findLastIndex((event) => event.type === "ws-open");
      if (socketIndex < 0) return false;
      countAtSend = after[socketIndex].count;
      inboxSync = after.slice(socketIndex + 1).find((event) => event.type === "sync");
      return Boolean(inboxSync);
    }, "socket and inbox sync after legacy reload");
    assertOwnerBeforeConnect(context, countAtSend);
  } else {
    await ready(context);
    inboxSync = events.find((event) => event.type === "sync");
  }
  const firstSocket = events.find((event) => event.type === "ws-open");
  const initialMtime = statSync(configFile, { bigint: true }).mtimeNs;
  assert.equal(fixture.connections.length, countAtSend, "DM was not sent in the intended reload window");
  if (!afterReload && version === legacyVersion) {
    assert.ok(!context.logs.some((line) => reloadComplete.test(line)), "Reload completed before the DM was sent");
  }
  assert.equal(inboxSync.inboxSize, 0);
  fixture.dm(ownerId, "first owner DM");

  if (baseline) {
    // A failed process or a missing fixture response is not a valid negative
    // control. Require the old bridge to connect, then write Owner in response
    // to the DM and trigger the host's configuration reloader.
    await until(() => owner() === ownerId, "legacy first-DM Owner bind");
    await until(() => events.some((event) => event.type === "reload"), "reload caused by the first DM");
    assert.equal(firstSocket.owner, undefined, "1.2.1 unexpectedly persisted Owner before connecting");
    assert.notEqual(statSync(configFile, { bigint: true }).mtimeNs, initialMtime);
    return;
  }

  assertOwnerBeforeConnect(context);
  await expectOneReply(context);
  assert.equal(statSync(configFile, { bigint: true }).mtimeNs, initialMtime, "processing the first DM wrote config");
  if (version !== legacyVersion) {
    assert.equal(fixture.connections.length, 1);
    assert.ok(!events.some((event) => event.type === "reload" && !/evaluating reload/.test(event.line)), "Owner write reloaded the current host");
  } else if (!afterReload) {
    await ready(context, 2);
    await until(() => context.logs.some((line) => reloadComplete.test(line)) ||
      events.filter((event) => event.type === "host-ready").length >= 2, "legacy host reload completion");
    await delay(800, undefined, { signal: context.signal });
    assert.equal(modelReplies(fixture).length, 1);
    assert.equal(fixture.modelCalls(), 1);
  }
}

async function warmedToken(context) {
  const { events, fixture, start, stop, edit } = context;
  start();
  await ready(context);
  assert.equal(events.filter((event) => event.type === "exchange").length, 1);
  await stop();
  await edit((account) => { delete account.owner; });
  start();
  await ready(context, 2);
  assertOwnerBeforeConnect(context, 2);
  const secondSocket = events.findIndex((event) => event.type === "ws-open" && event.count === 2);
  assert.equal(events.slice(0, secondSocket).filter((event) => event.type === "exchange").length, 2,
    "startup with a cached token and no agentId did not re-exchange");
  assert.equal(events.slice(0, secondSocket).filter((event) => event.type === "owner-write").length, 2);
  assert.ok(fixture.connections.length >= 2);
}

async function lookupRecovery(context) {
  const { events, fixture, logs, start, until, owner } = context;
  fixture.failSelfReads(2);
  start();
  await until(() => logs.some((line) => /owner-sync failed:.*fixture member lookup unavailable.*retrying in 2000ms/.test(line)),
    "second lookup failure and doubled retry delay");
  assert.equal(fixture.connections.length, 0);
  assert.ok(logs.some((line) => /owner-sync failed:.*fixture member lookup unavailable.*retrying in 1000ms/.test(line)));
  await ready(context);
  assertOwnerBeforeConnect(context);
  await until(() => fixture.connections.at(-1)?.readyState === 1, "live socket after recovery");
  const dm = fixture.dm(strangerId, "stranger must not become Owner");
  await until(() => fixture.replies.some((reply) => reply.parentId === dm), "stranger refusal reply");
  assert.equal(fixture.modelCalls(), 0);
  assert.equal(owner(), ownerId);
  assert.equal(events.filter((event) => event.type === "self-read" && event.failed).length, 2);
}

async function noServerOwner(context) {
  const { events, fixture, start, owner, until, version } = context;
  start();
  await ready(context);
  assert.ok(events.some((event) => event.type === "self-read" && !event.failed));
  assert.equal(owner(), undefined);
  fixture.dm(ownerId, "first DM binds Owner");
  await until(() => owner() === ownerId, "first-DM Owner binding");
  if (version !== legacyVersion) await expectOneReply(context);
}

async function localOwnerFallback(context) {
  const { events, fixture, logs, start, owner } = context;
  fixture.failSelfReads(1);
  start();
  await ready(context);
  assert.ok(logs.some((line) => /owner-sync failed:.*fixture member lookup unavailable.*keeping local owner/.test(line)));
  assert.equal(events.find((event) => event.type === "ws-open").owner, strangerId);
  assert.equal(owner(), strangerId);
  assert.ok(!events.some((event) => event.type === "owner-persisted"));
}

async function cancelStartup(context) {
  const { events, fixture, logs, start, edit, until } = context;
  fixture.failSelfReads(100);
  start();
  await until(() => logs.some((line) => /owner-sync failed:.*retrying in 4000ms/.test(line)), "third retry backoff");
  assert.equal(fixture.connections.length, 0);
  const before = logs.length;
  await edit((account) => { account.enabled = false; });
  await until(() => logs.slice(before).some((line) => reloadComplete.test(line) || hostReady.test(line)),
    "reload that disables the account");
  const readsAtAbort = events.filter((event) => event.type === "self-read").length;
  fixture.failSelfReads(0);
  await delay(4200, undefined, { signal: context.signal });
  assert.equal(events.filter((event) => event.type === "self-read").length, readsAtAbort);
  assert.equal(fixture.connections.length, 0);
}

async function main(args) {
  if (args[0] === "--help") return usage();
  if (args.length !== 3) {
    usage();
    process.exitCode = 2;
    return;
  }
  const legacy = resolveHost(args[0]);
  const current = resolveHost(args[1]);
  const baseline = path.resolve(args[2]);
  assert.equal(legacy.version, legacyVersion);
  assert.notEqual(current.version, legacyVersion, "Supply a distinct current OpenClaw package");
  assert.equal(JSON.parse(readFileSync(path.join(baseline, "package.json"), "utf8")).version, "1.2.1");
  const results = [];
  for (const host of [legacy, current]) {
    const cases = [
      [baseline, "1.2.1 negative control", { configuredId: true }, (ctx) => firstMessage(ctx, { baseline: true })],
      [checkout, "cold start without agentId and first Owner DM", {}, firstMessage],
      [checkout, "valid cached token and no agentId", { localOwner: ownerId }, warmedToken],
      [checkout, "Owner lookup fails twice, then recovers", { configuredId: true }, lookupRecovery],
      [checkout, "no server Owner allows first-DM bind", { configuredId: true, serverOwner: "" }, noServerOwner],
      [checkout, "failed lookup retains configured local Owner", { localOwner: strangerId }, localOwnerFallback],
      [checkout, "host disables account during startup retry", { configuredId: true }, cancelStartup],
    ];
    if (host.version === legacyVersion) {
      cases.push([checkout, "first Owner DM after legacy reload", {}, (ctx) => firstMessage(ctx, { afterReload: true })]);
    }
    for (const test of cases) {
      try {
        await withGateway(host, ...test);
        results.push(true);
      } catch (err) {
        if (process.exitCode === 130) throw err;
        console.error(err);
        results.push(false);
      }
    }
  }
  const passed = results.filter(Boolean).length;
  console.log(`${passed}/${results.length} host scenarios passed`);
  if (passed !== results.length) process.exitCode = 1;
}

await main(process.argv.slice(2));
