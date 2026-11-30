import type { UsageFeatureEvent, UsageFeatureEventName, UsageFeatureResult, UsageRoute } from "../shared/usage-events";

export interface UsageEventTarget {
  trackUsageEvent(event: UsageFeatureEvent): Promise<boolean> | boolean;
}

export interface UsageTracker {
  track(name: UsageFeatureEventName, result?: UsageFeatureResult): void;
  pageView(route: UsageRoute): void;
}

function getDefaultUsageTarget(): UsageEventTarget | undefined {
  try {
    return typeof window === "undefined" ? undefined : window.forwarder;
  } catch {
    return undefined;
  }
}

function sendEvent(target: UsageEventTarget | undefined, event: UsageFeatureEvent): void {
  try {
    if (target === undefined || typeof target.trackUsageEvent !== "function") return;
    void Promise.resolve(target.trackUsageEvent(event)).catch(() => undefined);
  } catch {
    // Usage tracking must never affect the feature that triggered it.
  }
}

export function createUsageTracker(getTarget: () => UsageEventTarget | undefined = getDefaultUsageTarget): UsageTracker {
  let lastPageView: UsageRoute | undefined;

  return {
    track(name, result) {
      sendEvent(getTarget(), { name, ...(result === undefined ? {} : { result }) });
    },
    pageView(route) {
      if (route === lastPageView) return;
      lastPageView = route;
      sendEvent(getTarget(), { name: "page_view", route });
    },
  };
}

const defaultTracker = createUsageTracker();

export function trackUsage(name: UsageFeatureEventName, result?: UsageFeatureResult): void {
  defaultTracker.track(name, result);
}
