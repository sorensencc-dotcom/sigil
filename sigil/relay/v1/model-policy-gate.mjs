// TRACE Act KYC & supply-chain policy gate for model routing endpoints.
// Distinguishes self-hosted open-weight deployments from external API endpoints.

const CROSS_BORDER_API_PATTERNS = [
  /api\.deepseek\.com/i,
  /^deepseek-/i,
];

/**
 * Evaluate whether a routed model + endpoint configuration satisfies
 * TRACE Act KYC and supply-chain scrutiny requirements.
 *
 * @param {string} modelId
 * @param {{
 *   endpointType?: 'self-hosted' | 'external-api',
 *   endpointUrl?: string,
 *   kycVerified?: boolean,
 *   dataResidencyApproved?: boolean,
 *   supplyChainAttested?: boolean,
 *   egressBlocked?: boolean,
 * }} [endpointConfig]
 */
export function evaluateModelEndpointPolicy(modelId, endpointConfig = {}) {
  const endpointType = endpointConfig.endpointType || 'external-api';
  const endpointUrl = endpointConfig.endpointUrl || '';
  const requiresTraceScrutiny =
    CROSS_BORDER_API_PATTERNS.some((re) => re.test(modelId || '')) ||
    CROSS_BORDER_API_PATTERNS.some((re) => re.test(endpointUrl));

  const checks = {
    supplyChainAttested: endpointConfig.supplyChainAttested === true,
    kycVerified: endpointConfig.kycVerified === true,
    dataResidencyApproved: endpointConfig.dataResidencyApproved === true,
    egressBlocked: endpointConfig.egressBlocked === true,
  };

  if (!requiresTraceScrutiny) {
    return {
      allowed: true,
      reason: 'STANDARD_ENDPOINT',
      endpointType,
      scrutinyLevel: 'standard',
      checks,
    };
  }

  if (endpointType === 'self-hosted') {
    if (!checks.supplyChainAttested) {
      return {
        allowed: false,
        reason: 'SUPPLY_CHAIN_ATTESTATION_REQUIRED',
        endpointType,
        scrutinyLevel: 'trace-self-hosted',
        checks,
      };
    }
    if (!checks.egressBlocked) {
      return {
        allowed: false,
        reason: 'SELF_HOSTED_EGRESS_ISOLATION_REQUIRED',
        endpointType,
        scrutinyLevel: 'trace-self-hosted',
        checks,
      };
    }
    return {
      allowed: true,
      reason: 'SELF_HOSTED_ATTESTED',
      endpointType,
      scrutinyLevel: 'trace-self-hosted',
      checks,
    };
  }

  if (!checks.kycVerified || !checks.dataResidencyApproved) {
    return {
      allowed: false,
      reason: 'TRACE_ACT_KYC_OR_RESIDENCY_REQUIRED',
      endpointType,
      scrutinyLevel: 'trace-external-api',
      checks,
    };
  }

  return {
    allowed: true,
    reason: 'TRACE_ACT_API_VERIFIED',
    endpointType,
    scrutinyLevel: 'trace-external-api',
    checks,
  };
}
