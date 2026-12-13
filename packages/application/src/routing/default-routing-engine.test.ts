import { GatewayError, NoAvailableProviderError } from "@llm-gateway/domain";
import type {
  CanonicalRequest,
  CanonicalResponse,
  CanonicalStreamEvent,
  CircuitBreaker,
  CircuitBreakerCheckResult,
  HealthTracker,
  ProviderPort,
  ProviderRegistry,
  RetryPolicy,
  RoutingPolicy,
  RoutingStrategy,
} from "@llm-gateway/domain";
import { DefaultRoutingEngine } from "./default-routing-engine.js";
import { HealthAwareRoutingStrategy } from "./health-aware-routing-strategy.js";
import { ManualRoutingStrategy } from "./manual-routing-strategy.js";
import { PassthroughProviderScorer } from "./passthrough-provider-scorer.js";

const request: CanonicalRequest = { model: "m", messages: [{ role: "user", content: "hi" }] };

const failoverPolicy: RoutingPolicy = {
  type: "health_aware",
  candidates: [
    { providerId: "groq", modelId: "groq-model" },
    { providerId: "gemini", modelId: "gemini-model" },
  ],
};

function upstreamFailure(): GatewayError {
  return new GatewayError("PROVIDER_UNAVAILABLE", "upstream down", 503, true);
}

function response(model: string): CanonicalResponse {
  return {
    id: "r1",
    model,
    message: { role: "assistant", content: "ok" },
    usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
    finishReason: "stop",
  };
}

// Fake provider: fails (after an optional delay) or succeeds; counts calls.
function fakeProvider(providerId: string, behavior: { fail: boolean; delayMs?: number }): ProviderPort & { calls: number } {
  const provider = {
    providerId,
    calls: 0,
    async complete(req: CanonicalRequest): Promise<CanonicalResponse> {
      provider.calls++;
      if (behavior.delayMs) await new Promise((resolve) => setTimeout(resolve, behavior.delayMs));
      if (behavior.fail) throw upstreamFailure();
      return response(req.model);
    },
    async *stream(req: CanonicalRequest): AsyncIterable<CanonicalStreamEvent> {
      provider.calls++;
      if (behavior.fail) throw upstreamFailure();
      yield { type: "start", id: "s1", model: req.model };
      yield { type: "done", finishReason: "stop", usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 } };
    },
    translateError: () => upstreamFailure(),
  };
  return provider;
}

// In-memory breaker: opens a provider after `threshold` consecutive failures.
class FakeCircuitBreaker implements CircuitBreaker {
  readonly failures = new Map<string, number>();
  constructor(private readonly threshold: number) {}
  async checkAndReserve(providerId: string): Promise<CircuitBreakerCheckResult> {
    const open = (this.failures.get(providerId) ?? 0) >= this.threshold;
    return { allowed: !open, state: open ? "open" : "closed" };
  }
  async recordSuccess(providerId: string): Promise<void> {
    this.failures.set(providerId, 0);
  }
  async recordFailure(providerId: string): Promise<void> {
    this.failures.set(providerId, (this.failures.get(providerId) ?? 0) + 1);
  }
}

const noopHealthTracker: HealthTracker = {
  recordSuccess: async () => undefined,
  recordFailure: async () => undefined,
  getScore: async () => 1,
};
const noRetry: RetryPolicy = { execute: (operation) => operation() };

function buildEngine(providers: ProviderPort[], breaker: CircuitBreaker): DefaultRoutingEngine {
  const byId = new Map(providers.map((p) => [p.providerId, p]));
  const registry: ProviderRegistry = {
    resolve: (id) => byId.get(id)!,
    listEnabled: () => providers,
    isEnabled: (id) => byId.has(id),
  };
  const strategies = new Map<string, RoutingStrategy>([
    ["manual", new ManualRoutingStrategy()],
    ["health_aware", new HealthAwareRoutingStrategy()],
  ]);
  return new DefaultRoutingEngine(strategies, new PassthroughProviderScorer(), registry, breaker, noopHealthTracker, noRetry, {
    dispatch: () => undefined,
  });
}

describe("DefaultRoutingEngine failover", () => {
  it("fails over to the next candidate and reports which provider served the request", async () => {
    const groq = fakeProvider("groq", { fail: true });
    const gemini = fakeProvider("gemini", { fail: false });
    const breaker = new FakeCircuitBreaker(5);

    const result = await buildEngine([groq, gemini], breaker).route(request, failoverPolicy);

    expect(result.providerId).toBe("gemini");
    expect(result.model).toBe("gemini-model");
    expect(groq.calls).toBe(1);
    expect(breaker.failures.get("groq")).toBe(1);
  });

  it("skips a provider whose circuit is open without calling it", async () => {
    const groq = fakeProvider("groq", { fail: true });
    const gemini = fakeProvider("gemini", { fail: false });
    const breaker = new FakeCircuitBreaker(1);
    breaker.failures.set("groq", 1);

    const result = await buildEngine([groq, gemini], breaker).route(request, failoverPolicy);

    expect(result.providerId).toBe("gemini");
    expect(groq.calls).toBe(0);
  });

  it("fails over a stream before the first event and stamps the serving provider on start", async () => {
    const groq = fakeProvider("groq", { fail: true });
    const gemini = fakeProvider("gemini", { fail: false });

    const events: CanonicalStreamEvent[] = [];
    for await (const event of buildEngine([groq, gemini], new FakeCircuitBreaker(5)).routeStream(request, failoverPolicy)) {
      events.push(event);
    }

    expect(events[0]).toMatchObject({ type: "start", providerId: "gemini" });
  });

  it("fast-fails once the breaker opens instead of waiting on a slow failing upstream", async () => {
    const slowFailing = fakeProvider("groq", { fail: true, delayMs: 600 });
    const engine = buildEngine([slowFailing], new FakeCircuitBreaker(1));
    const policy: RoutingPolicy = { type: "manual", providerId: "groq" };

    const upstreamStart = Date.now();
    await expect(engine.route(request, policy)).rejects.toBeInstanceOf(NoAvailableProviderError);
    const upstreamMs = Date.now() - upstreamStart;

    const fastStart = Date.now();
    await expect(engine.route(request, policy)).rejects.toMatchObject({
      causes: [expect.objectContaining({ code: "PROVIDER_CIRCUIT_OPEN" })],
    });
    const fastMs = Date.now() - fastStart;

    expect(upstreamMs).toBeGreaterThanOrEqual(590);
    expect(fastMs).toBeLessThan(50);
    expect(slowFailing.calls).toBe(1);
  });
});
