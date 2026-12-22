# Step 2 — Composition

Retains parent-child source claims independently of declared slots and accepted slot restrictions.

## What it does

1. Retains the complete supplied source file set for deterministic evidence collection.
2. Collects declared-slot, structural, manifest and documentation claims with their supplied source references.
3. Collects compiler-resolved source call-site observations, rejections and caller coverage independently of edges.
4. Deduplicates identical complete claims, keeps different targets and provenance, and records whether each target matches an existing slot. It never ranks labels, creates slots or removes declared restrictions.
5. Adds the children of structural claims that match an existing slot to that slot's `allowedComponents` (`promote-structural-claims.ts`). Manifest, documentation and caller claims stay advisory.

Composition never invokes an AI agent, builds an agent prompt, or reads or writes composition-agent cache entries.

## Input

`ComposeComponentsRequest`

| Field                                 | Type                                      | Notes                                 |
|---------------------------------------|-------------------------------------------|---------------------------------------|
| `components`                          | `RawComponentDefinition[]`                | From Step 1                           |
| `allFiles`                            | `Array<{ path, content }>`                | Full project file set                 |
| `onProgress` / `onWarning`            | callbacks                                 | Phase strings and human-readable text |

Legacy `agent`, `forceAgent` and `promptOverride` inputs remain accepted as deprecated, ignored options; none can enable agent execution.

## Output

`ComposeComponentsResponse` includes `components`, `warnings`, `sourceComposition`, `sourceCallSiteEvidence`, `sourceCallSiteRejections` and optional `sourceCallSiteCoverage`. Returned components preserve supplied slots and `slots[].allowedComponents`, widened only by matched structural claims; `sourceComposition` holds advisory claims and target alternatives.

## Source call-site observations

`collectSourceCallSiteEvidence(files, components)` projects the compiler reference index that extraction records in `componentFacts` (React components today). Supplied bytes must match indexed source hashes; components without an index keep unknown caller coverage, so Svelte, Vue and other template callers are reported as unknown rather than absent. References inside nested functions and callbacks stay visible and are labeled `lexical-reference`; they do not prove execution or constrain a slot allowlist. The module's standalone collector is a diagnostic utility and is not used by the pipeline.

`resolveMapping` keeps copies of source observations and rejections, plus caller coverage, separately from deterministic edges. Observations never create slot restrictions. The extraction/session orchestrator returns them. The captured source stores none of the rejections or caller coverage: they live only in `component_signals`, indexed by component id. A rejected call points at the stored reference it rejects. Unknown caller coverage points at the component's stored reference index, or has no pointer when the component has none. Composition conflicts point at their captured body. Each pointer is a record id.

## Cache

None. Composition is deterministic and has no agent cache.

## External calls

None. Neither the endpoint nor the extraction/session orchestrator starts an agent subprocess.

## DSI contribution

Preserves source relationships for downstream review, while declared slot restrictions from extraction govern generation. Target alternatives surface as warnings through `onWarning`; every competing claim stays in `sourceComposition`, with no winner or loser. The extraction session returns the warnings as `compositionWarnings`; the TUI does not currently record them in analytics.
