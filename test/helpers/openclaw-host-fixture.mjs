import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync, statSync, watch } from "node:fs";
import { copyFile, mkdir, mkdtemp, rename, rm, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import {
  agentId, orgId, startOwnerFixture,
} from "../fixtures/owner-loopback.mjs";

const netGuard = fileURLToPath(new URL("../fixtures/loopback-only.mjs", import.meta.url));
export const hostReady = /\[gateway\] (?:listening on|http server listening|ready\b)/i;
export const reloadComplete = /config hot reload applied|config reload complete/i;

async function freePort() {
  const server = createServer();
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}

function readJson(filename) {
  return JSON.parse(readFileSync(filename, "utf8"));
}

function launch(host, options, onLine) {
  const child = spawn(process.execPath, ["--import", netGuard, host.cli, ...options.args], {
    cwd: options.directory,
    // Start with an allowlist so no ambient provider, CWS, proxy, or gateway
    // credentials can leak into the isolated runtime.
    env: {
      PATH: process.env.PATH,
      LANG: "C.UTF-8",
      HOME: options.directory,
      OPENCLAW_HOME: options.directory,
      OPENCLAW_STATE_DIR: options.directory,
      OPENCLAW_CONFIG_PATH: options.configFile,
      OPENCLAW_NO_RESPAWN: "1",
      OPENCLAW_SKIP_MDNS: "1",
      COCO_RPC_LOG: "0",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const exited = new Promise((resolve) => {
    child.once("error", (error) => resolve({ error }));
    child.once("exit", (status, signal) => resolve({ status, signal }));
  });
  for (const stream of [child.stdout, child.stderr]) {
    stream.setEncoding("utf8");
    let partial = "";
    stream.on("data", (data) => {
      const lines = (partial + data).split("\n");
      partial = lines.pop();
      for (const line of lines) onLine(line);
    });
    stream.on("end", () => { if (partial) onLine(partial); });
  }
  return { child, exited };
}

async function stop(process) {
  if (!process || process.child.exitCode !== null || process.child.signalCode !== null) return;
  process.child.kill("SIGTERM");
  const timer = setTimeout(() => process.child.kill("SIGKILL"), 15_000);
  try {
    await process.exited;
  } finally {
    clearTimeout(timer);
  }
}

export async function withGateway(host, source, name, scenario, run) {
  const directory = await mkdtemp(path.join(tmpdir(), "openclaw-owner-host-"));
  const configFile = path.join(directory, "openclaw.json");
  const pluginDir = path.join(directory, "openclaw-openmax");
  const logs = [];
  const events = [];
  const startedAt = performance.now();
  let gateway;
  let fixture;
  let watcher;
  let localOwner;
  const interrupt = new AbortController();
  const abort = () => {
    process.exitCode = 130;
    interrupt.abort(new Error("Host check interrupted"));
    gateway?.child.kill("SIGTERM");
  };
  process.once("SIGINT", abort);
  process.once("SIGTERM", abort);
  const record = (type, details = {}) => events.push({
    ms: Math.round(performance.now() - startedAt), type, ...details,
  });

  try {
    const port = await freePort();
    fixture = await startOwnerFixture(record, () => readJson(configFile).channels.openmax.owner?.memberId, scenario);
    await mkdir(path.join(pluginDir, "node_modules"), { recursive: true });
    for (const file of ["package.json", "openclaw.plugin.json", "index.ts", "helpers.ts", ...(scenario.pluginFiles ?? [])]) {
      await copyFile(path.join(source, file), path.join(pluginDir, file));
    }
    for (const name of ["@openmaxai", "openclaw"]) {
      const target = name === "openclaw" ? host.directory : path.join(source, "node_modules", name);
      assert.ok(statSync(target).isDirectory(), `Dependency directory missing: ${target}`);
      await symlink(target, path.join(pluginDir, "node_modules", name), "dir");
    }

    const endpoint = `http://127.0.0.1:${fixture.port}`;
    const config = {
      gateway: { mode: "local", bind: "loopback", port, auth: { mode: "none" } },
      update: { checkOnStart: false },
      models: {
        mode: "replace",
        providers: {
          fixture: {
            baseUrl: endpoint + "/v1",
            api: "openai-completions",
            apiKey: randomUUID(),
            models: [{ id: "echo", name: "Fixture Echo", input: ["text"] }],
          },
        },
      },
      agents: {
        defaults: {
          model: { primary: "fixture/echo" },
          workspace: path.join(directory, "workspace"),
          skipBootstrap: true,
        },
      },
      plugins: { allow: ["openclaw-openmax"], load: { paths: [pluginDir] }, entries: {
        "openclaw-openmax": { enabled: true },
      } },
      channels: {
        openmax: {
          enabled: true,
          coreUrl: endpoint,
          wsUrl: `ws://127.0.0.1:${fixture.port}/ws`,
          agentToken: randomUUID(),
          orgId,
          agentName: "Fixture Agent",
          ...(scenario.configuredId ? { agentId } : {}),
          ...(scenario.localOwner ? { owner: { memberId: scenario.localOwner, name: "Fixture Owner" } } : {}),
          access: { dmPolicy: "owner" },
        },
      },
    };
    async function writeConfig(value) {
      await writeFile(configFile + ".next", JSON.stringify(value, null, 2) + "\n", { mode: 0o600 });
      await rename(configFile + ".next", configFile);
    }
    await writeConfig(config);
    localOwner = config.channels.openmax.owner?.memberId;
    watcher = watch(directory, (_kind, filename) => {
      if (filename !== "openclaw.json") return;
      let owner;
      try {
        owner = readJson(configFile).channels.openmax.owner?.memberId;
      } catch {
        return; // An atomic replacement may emit more than one change event.
      }
      if (owner !== localOwner) {
        record("owner-write", { owner });
        localOwner = owner;
      }
    });

    function start() {
      interrupt.signal.throwIfAborted();
      gateway = launch(host, { directory, configFile, args: ["gateway", "run"] }, (line) => {
        logs.push(line);
        if (/owner persisted:/.test(line)) record("owner-persisted");
        if (reloadComplete.test(line) || /config change detected|config change requires|gateway restarting/.test(line)) {
          record("reload", { line });
        }
        if (hostReady.test(line)) record("host-ready", { line });
      });
    }

    async function until(predicate, label, timeout = 30_000) {
      const deadline = performance.now() + timeout;
      for (;;) {
        interrupt.signal.throwIfAborted();
        fixture.check();
        if (predicate()) return;
        if (gateway && (gateway.child.exitCode !== null || gateway.child.signalCode !== null)) {
          const result = await gateway.exited;
          throw new Error(`Gateway exited while waiting for ${label}: ${JSON.stringify(result)}`);
        }
        if (performance.now() >= deadline) throw new Error(`Timed out waiting for ${label}`);
        await delay(10);
      }
    }

    await run({
      configFile, events, fixture, logs, record, start, until,
      edit: async (change) => {
        const current = readJson(configFile);
        change(current.channels.openmax);
        await writeConfig(current);
      },
      stop: () => stop(gateway),
      account: () => readJson(configFile).channels.openmax,
      pid: () => gateway?.child.pid,
      owner: () => readJson(configFile).channels.openmax.owner?.memberId,
      version: host.version,
      signal: interrupt.signal,
    });
    interrupt.signal.throwIfAborted();
    fixture.check();
    console.log(`PASS ${host.version} ${name}`);
    console.log(JSON.stringify(events));
  } catch (error) {
    console.error(`FAIL ${host.version} ${name}`);
    console.error(JSON.stringify(events));
    console.error(logs.slice(-100).join("\n"));
    throw error;
  } finally {
    watcher?.close();
    try {
      await stop(gateway);
    } finally {
      try {
        await fixture?.close();
      } finally {
        try {
          await rm(directory, { recursive: true, force: true });
        } finally {
          process.off("SIGINT", abort);
          process.off("SIGTERM", abort);
        }
      }
    }
  }
}

export async function ready(context, count = 1) {
  await context.until(
    () => context.fixture.connections.length >= count &&
      context.events.filter((event) => event.type === "sync").length >= count,
    `socket ${count} and inbox sync`,
  );
}

export function resolveHost(directory) {
  directory = path.resolve(directory);
  const manifest = readJson(path.join(directory, "package.json"));
  assert.equal(manifest.name, "openclaw");
  const entry = typeof manifest.bin === "string" ? manifest.bin : manifest.bin.openclaw;
  const cli = path.join(directory, entry);
  assert.ok(statSync(cli).isFile());
  return { version: manifest.version, cli, directory };
}
