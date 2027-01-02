import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { writeOpenMaxAccess, writeOpenMaxOwner } from "../helpers.ts";

test("the plugin avoids the removed SDK root import", () => {
  const source = readFileSync(new URL("../index.ts", import.meta.url), "utf8");
  assert.doesNotMatch(source, /\b(?:from|import)\s*["']openclaw\/plugin-sdk["']/);
});

const existingOwner = { memberId: "old-owner", name: "Previous Owner" };
const existingAccess = { dmPolicy: "owner" };
const cases = [
  {
    field: "owner",
    mode: "none",
    write: (config: Parameters<typeof writeOpenMaxOwner>[0]) =>
      writeOpenMaxOwner(config, "new-owner", "New Owner"),
    expected: { memberId: "new-owner", name: "New Owner" },
  },
  {
    field: "access",
    mode: "none",
    write: (config: Parameters<typeof writeOpenMaxAccess>[0]) =>
      writeOpenMaxAccess(config, { dmAllowFrom: ["member"] }),
    expected: { dmAllowFrom: ["member"] },
  },
] as const;

function initialConfig() {
  return {
    channels: {
      openmax: { owner: existingOwner, access: existingAccess, orgId: "org" },
      other: { enabled: true },
    },
    agents: { defaults: { model: "test/default" } },
  };
}

for (const { field, mode, write, expected } of cases) {
  test(`saving ${field} edits the current draft with reload mode ${mode}`, async () => {
    const draft = initialConfig();
    const expectedConfig = initialConfig();
    const currentModel = "test/updated";
    draft.agents.defaults.model = currentModel;
    expectedConfig.agents.defaults.model = currentModel;
    Object.assign(expectedConfig.channels.openmax, { [field]: expected });
    let calls = 0;

    await write({
      current() { assert.fail("the transaction supplies the current draft"); },
      async writeConfigFile() { assert.fail("the transaction replaces the legacy write"); },
      async mutateConfigFile({ afterWrite, mutate }) {
        calls++;
        assert.equal(afterWrite.mode, mode);
        if (afterWrite.mode === "none") assert.ok(afterWrite.reason.trim());
        mutate(draft);
      },
    });

    assert.equal(calls, 1);
    assert.deepEqual(draft, expectedConfig);
  });

  test(`saving ${field} through the legacy writer leaves the live snapshot intact`, async () => {
    const live = initialConfig();
    const expectedConfig = initialConfig();
    Object.assign(expectedConfig.channels.openmax, { [field]: expected });
    let calls = 0;

    await write({
      loadConfig: () => live,
      async writeConfigFile(written) {
        calls++;
        assert.deepEqual(written, expectedConfig);
        assert.notEqual(written, live);
      },
    });

    assert.equal(calls, 1);
    assert.deepEqual(live, initialConfig());
  });
}

for (const ownerFirst of [true, false]) {
  test(`legacy writes keep Owner and access when saving ${ownerFirst ? "Owner first" : "access first"}`, async () => {
    const stale = initialConfig();
    const writes: ReturnType<typeof initialConfig>[] = [];
    const config = {
      loadConfig: () => stale,
      async writeConfigFile(draft: ReturnType<typeof initialConfig>) { writes.push(draft); },
    };
    const owner = { member_id: "new-owner", name: "New Owner" };
    const access = { dmPolicy: "open" as const };

    if (ownerFirst) {
      await writeOpenMaxOwner(config, owner.member_id, owner.name);
      await writeOpenMaxAccess(config, access, owner);
    } else {
      await writeOpenMaxAccess(config, access);
      await writeOpenMaxOwner(config, owner.member_id, owner.name, access);
    }

    assert.equal(writes.length, 2);
    const expected = initialConfig();
    expected.channels.openmax.owner = { memberId: owner.member_id, name: owner.name };
    expected.channels.openmax.access = access;
    assert.deepEqual(writes[1], expected);
    assert.deepEqual(stale, initialConfig());
  });
}
