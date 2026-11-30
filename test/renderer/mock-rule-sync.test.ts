import assert from "node:assert/strict";
import test from "node:test";
import type { MockRule } from "../../src/shared/contracts";
import { mergePersistedMockRules } from "../../src/renderer/mock-rule-sync";

function rule(id: string, body = "{}"): MockRule {
  return {
    id,
    name: id,
    enabled: true,
    method: "POST",
    match: "/reqxml",
    matchType: "exact",
    status: 200,
    delayMs: 0,
    headers: { "content-type": "application/json; charset=utf-8" },
    body,
  };
}

test("external mock additions are merged even when the mock page has unsaved edits", () => {
  const local = [{ ...rule("existing", "local-edit"), name: "本地未保存名称" }];
  const persisted = [rule("from-activity"), rule("existing", "persisted")];

  const result = mergePersistedMockRules(local, persisted, "existing", true);

  assert.deepEqual(result.rules.map((entry) => entry.id), ["from-activity", "existing"]);
  assert.equal(result.rules[1]?.body, "local-edit");
  assert.equal(result.rules[1]?.name, "本地未保存名称");
  assert.equal(result.selectedId, "existing");
});

test("external changes replace local state when there are no unsaved edits", () => {
  const result = mergePersistedMockRules([rule("existing")], [rule("new-first"), rule("existing", "server")], "existing", false);

  assert.deepEqual(result.rules.map((entry) => entry.id), ["new-first", "existing"]);
  assert.equal(result.rules[1]?.body, "server");
  assert.equal(result.selectedId, "existing");
});

test("unsaved edits stay untouched when external persistence has no new additions", () => {
  const local = [rule("existing", "local-edit")];
  const result = mergePersistedMockRules(local, [], "existing", true);

  assert.deepEqual(result.rules, local);
  assert.equal(result.selectedId, "existing");
});
