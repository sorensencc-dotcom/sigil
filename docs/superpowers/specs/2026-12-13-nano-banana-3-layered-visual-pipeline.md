# Nano Banana 3 layered visual pipeline evaluation

## Decision

Adopt a provider-neutral adapter boundary for a future Nano Banana 3 integration, but do not ship a provider call from rooms-web. This is an evaluated-offline result: network access is forbidden, so provider endpoint, model identifier, layered response, and SVG mode are not claimed as available. A live provider check is a release gate.

## Adapter contract

Contract: `sigil.rooms.visual-pipeline.v1`.

The adapter accepts `prompt`, optional `reference_images`, and `requested_formats` containing `png` and/or `svg`. It returns a normalized package with `schema_version`, `asset_id`, positive integer canvas `width` and `height`, optional SVG `view_box`, `layers`, and `provenance`.

Each layer has a unique `layer_id`, integer `z_index`, boolean `visible`, exact `mime_type` of `image/png` or `image/svg+xml`, and opaque `content`. A response fails closed unless required fields exist and layers is non-empty. Provider SVG is rendered as inert image content and is never injected into the DOM.

## Schema parity

| Provider concern | Normalized field | Rule |
| --- | --- | --- |
| identity | `asset_id` | stable within a package |
| dimensions | `canvas.width`, `canvas.height` | positive integers; retain SVG view_box |
| parts | `layers[]` | each part represented once |
| order | `layers[].z_index` | renderer sorts numerically |
| format | `layers[].mime_type` | exact MIME, not extension |
| visibility | `layers[].visible` | explicit boolean |
| provenance | `provenance` | retained as non-executable metadata |

No provider field is silently presented as a rooms-web field; unsupported fields stay adapter-local and missing required fields fail closed. The following are not verified without provider documentation or a live request: exact model name, endpoint, authentication, native layered output, native SVG output, dimensions, quotas, retention, and safety behavior.

## Verification evidence

Verified locally by contract inspection: versioned provider-neutral schema, distinct PNG/SVG MIME values, explicit layer identity/order/visibility, canvas dimensions, provenance, and matching registry/receipt references. Provider request, browser rendering, package tests, and `npm run audit:jcs` were not run because network is forbidden and this dispatcher worktree has no Node runtime. The scoped test is retained for the dispatcher to run with Node 22+.

## Rollout and exit criteria

Keep the adapter behind a feature flag until a live fixture proves two independent layers, PNG decoding, inert SVG rendering, and rejection of malformed or script-bearing SVG. Record provider documentation revision and fixture digest in a follow-up receipt before enabling rooms-web users.
