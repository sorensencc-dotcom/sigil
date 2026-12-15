import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  Bucket,
  classifyPrompt,
  createDefaultRouteConfig,
  LOCKED_MODEL_IDS,
  AutoRouter,
} from './model-router.mjs';
import { evaluateModelEndpointPolicy } from './model-policy-gate.mjs';

const DEEPSEEK_V41_FLASH = 'deepseek-v4.1-flash-1214';

function evalConfig() {
  return createDefaultRouteConfig({
    default_model: DEEPSEEK_V41_FLASH,
    per_request_budget_usd: 0.08,
    dispatch_matrix: {
      [Bucket.HIGH_VOLUME_SUMMARIZATION]: [DEEPSEEK_V41_FLASH, LOCKED_MODEL_IDS.FLASH],
      [Bucket.STRUCTURED_LOGIC]: [DEEPSEEK_V41_FLASH, LOCKED_MODEL_IDS.SOL],
      [Bucket.DEEP_REASONING]: [LOCKED_MODEL_IDS.OPUS, LOCKED_MODEL_IDS.SOL],
    },
    provider_costs: {
      // $0.15/M input, $0.60/M output
      [DEEPSEEK_V41_FLASH]: { input: 0.00015, output: 0.0006 },
      [LOCKED_MODEL_IDS.FLASH]: { input: 0.0001, output: 0.0004 },
      [LOCKED_MODEL_IDS.SOL]: { input: 0.003, output: 0.012 },
      // $15/M input, $75/M output (or $20/M+ class)
      [LOCKED_MODEL_IDS.OPUS]: { input: 0.015, output: 0.075 },
    },
  });
}

test('DeepSeek-V4.1-Flash-1214 routes boilerplate, diff review, and tool-call classification at >90% cost reduction vs Opus', async () => {
  const cfg = evalConfig();
  const tasks = [
    { name: 'boilerplate_generation', prompt: 'Generate routine boilerplate drafts for a Node HTTP handler' },
    { name: 'diff_review', prompt: 'Summarize diff review comments across pending pull request logs' },
    { name: 'tool_call_classification', prompt: 'Classify tool-call arguments into tabular schema logic columns' },
  ];

  let deepseekCost = 0;
  let opusBaselineCost = 0;

  for (const task of tasks) {
    const bucket = classifyPrompt(task.prompt);
    assert.ok(
      bucket === Bucket.HIGH_VOLUME_SUMMARIZATION || bucket === Bucket.STRUCTURED_LOGIC,
      `expected routine/structured bucket for ${task.name}, got ${bucket}`
    );

    const router = new AutoRouter(cfg, async (modelId) => ({
      text: JSON.stringify({ task: task.name, model: modelId, ok: true }),
      usage: { prompt_tokens: 1000, completion_tokens: 1000 },
    }));
    const result = await router.routeAndExecute({
      model: 'auto',
      messages: [{ role: 'user', content: task.prompt }],
    });

    assert.equal(result.meta.model_used, DEEPSEEK_V41_FLASH);
    deepseekCost += result.meta.estimated_cost_usd;
    opusBaselineCost += (1000 / 1000) * 0.015 + (1000 / 1000) * 0.075;
  }

  const savingsRatio = (opusBaselineCost - deepseekCost) / opusBaselineCost;
  assert.ok(savingsRatio > 0.9, `expected >90% savings vs Opus, got ${(savingsRatio * 100).toFixed(2)}%`);
});

test('TRACE Act KYC & supply-chain gate separates self-hosted vs external DeepSeek API endpoints', () => {
  const unverifiedApi = evaluateModelEndpointPolicy(DEEPSEEK_V41_FLASH, {
    endpointType: 'external-api',
    endpointUrl: 'https://api.deepseek.com/v1/chat/completions',
    kycVerified: false,
    dataResidencyApproved: false,
  });
  assert.equal(unverifiedApi.allowed, false);
  assert.equal(unverifiedApi.reason, 'TRACE_ACT_KYC_OR_RESIDENCY_REQUIRED');

  const verifiedApi = evaluateModelEndpointPolicy(DEEPSEEK_V41_FLASH, {
    endpointType: 'external-api',
    endpointUrl: 'https://api.deepseek.com/v1/chat/completions',
    kycVerified: true,
    dataResidencyApproved: true,
  });
  assert.equal(verifiedApi.allowed, true);
  assert.equal(verifiedApi.reason, 'TRACE_ACT_API_VERIFIED');

  const unisolatedSelfHosted = evaluateModelEndpointPolicy(DEEPSEEK_V41_FLASH, {
    endpointType: 'self-hosted',
    supplyChainAttested: true,
    egressBlocked: false,
  });
  assert.equal(unisolatedSelfHosted.allowed, false);
  assert.equal(unisolatedSelfHosted.reason, 'SELF_HOSTED_EGRESS_ISOLATION_REQUIRED');

  const attestedSelfHosted = evaluateModelEndpointPolicy(DEEPSEEK_V41_FLASH, {
    endpointType: 'self-hosted',
    supplyChainAttested: true,
    egressBlocked: true,
  });
  assert.equal(attestedSelfHosted.allowed, true);
  assert.equal(attestedSelfHosted.reason, 'SELF_HOSTED_ATTESTED');
});
