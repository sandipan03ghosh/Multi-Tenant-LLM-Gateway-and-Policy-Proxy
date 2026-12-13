import { ConfigurationNotFoundError, ProviderModelNotFoundError } from "@llm-gateway/domain";
import type { ConfigurationService, ProviderCandidate, RoutingPolicy, TenantContext } from "@llm-gateway/domain";
import { ROUTING_POLICY_CONFIG_KEY, toTenantScope } from "@llm-gateway/application";
import type { StaticProviderCatalog } from "@llm-gateway/application";

export type ResolvedRoutingPolicy =
  | { readonly ok: true; readonly policy: RoutingPolicy }
  | { readonly ok: false; readonly status: number; readonly body: { readonly code: string; readonly message: string } };

// Every candidate a policy could route to; a manual policy uses the request's model.
export function candidatesOf(policy: RoutingPolicy, model: string): readonly ProviderCandidate[] {
  return policy.type === "manual" ? [{ providerId: policy.providerId, modelId: model }] : policy.candidates;
}

// Explicit `provider` → manual policy; otherwise the tenant's stored policy of any type (enables failover).
export async function resolveRoutingPolicy(
  requestedProvider: string | undefined,
  model: string,
  tenant: TenantContext,
  configurationService: ConfigurationService,
  providerCatalog: StaticProviderCatalog,
): Promise<ResolvedRoutingPolicy> {
  let policy: RoutingPolicy;
  if (requestedProvider) {
    policy = { type: "manual", providerId: requestedProvider };
  } else {
    try {
      policy = await configurationService.getWithFallback<RoutingPolicy>(ROUTING_POLICY_CONFIG_KEY, toTenantScope(tenant));
    } catch (error) {
      if (error instanceof ConfigurationNotFoundError) {
        return {
          ok: false,
          status: 400,
          body: { code: "VALIDATION_FAILED", message: "No provider specified and no routing policy is configured for this tenant" },
        };
      }
      throw error;
    }
  }

  for (const candidate of candidatesOf(policy, model)) {
    try {
      providerCatalog.getModel(candidate.providerId, candidate.modelId);
    } catch (error) {
      if (error instanceof ProviderModelNotFoundError) {
        return { ok: false, status: 400, body: { code: "MODEL_NOT_FOUND", message: error.message } };
      }
      throw error;
    }
  }
  return { ok: true, policy };
}
