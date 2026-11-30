import type { MockRule } from "../shared/contracts";
import { hydrateMockRuleReqxmlInputs } from "../shared/mock-rules";

function cloneRule(rule: MockRule): MockRule {
  const hydrated = hydrateMockRuleReqxmlInputs(rule);
  return { ...hydrated, headers: { ...hydrated.headers } };
}

export interface MergedMockRules {
  rules: MockRule[];
  selectedId: string | undefined;
}

export function mergePersistedMockRules(
  currentRules: readonly MockRule[],
  persistedRules: readonly MockRule[],
  selectedId: string | undefined,
  hasUnsavedEdits: boolean,
): MergedMockRules {
  if (!hasUnsavedEdits) {
    const rules = persistedRules.map(cloneRule);
    return {
      rules,
      selectedId: selectedId !== undefined && rules.some((rule) => rule.id === selectedId) ? selectedId : rules[0]?.id,
    };
  }

  const localIds = new Set(currentRules.map((rule) => rule.id));
  const additions = persistedRules.filter((rule) => !localIds.has(rule.id)).map(cloneRule);
  const rules = [...additions, ...currentRules.map(cloneRule)];
  return {
    rules,
    selectedId: selectedId ?? additions[0]?.id ?? rules[0]?.id,
  };
}
