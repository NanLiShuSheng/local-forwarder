import type { ServerResponse } from "node:http";
import type { MockRule } from "../../shared/contracts";
import { getMockRuleHeaders, getMockRuleResponseBody, mockRuleMatches } from "../../shared/mock-rules";

export function matchMockRule(rules: readonly MockRule[], method: string, pathname: string, params?: Record<string, string>): MockRule | undefined {
  return rules.find((rule) => mockRuleMatches(rule, method, pathname, params));
}

export function createMockResponseHead(rule: Pick<MockRule, "body" | "headers"> & Partial<Pick<MockRule, "responseAlternatives" | "activeResponseAlternativeId">>): { headers: Record<string, string>; body: Buffer } {
  const body = Buffer.from(getMockRuleResponseBody(rule), "utf8");
  return {
    headers: {
      ...getMockRuleHeaders(rule),
      "content-length": String(body.length),
      "cache-control": "no-store",
      "x-local-forwarder-mock": "1",
    },
    body,
  };
}

export async function writeMockResponse(response: ServerResponse, method: string, rule: MockRule): Promise<void> {
  if (rule.delayMs > 0) await new Promise<void>((resolve) => {
    const done = () => {
      clearTimeout(timer);
      response.off("close", done);
      resolve();
    };
    const timer = setTimeout(done, rule.delayMs);
    response.once("close", done);
  });
  if (response.destroyed) return;
  const { headers, body } = createMockResponseHead(rule);
  response.writeHead(rule.status, headers);
  if (method.toUpperCase() === "HEAD") response.end();
  else response.end(body);
}
