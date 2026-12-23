# Step 3 — Selection

Decides which extracted components belong in the final CDF.

## What runs where

- **The agent call** lives in the CLI step `tui/import/steps/06-extraction/selection.ts`. It lists every session component by id, export key and definition file (`loadComponentKeys`), gives the agent the session read command (`sessionReadCommand`, `sessionReadUsage`), and writes `accepted` or `rejected` to `raw_components` by component id.
- **This folder** holds the review helpers that run after generation: `loadAndValidateForReview`, `mergePreviewValidationErrorsIntoReviewSession` and `rejectComponentsByName`.

## Evidence

The prompt carries no extracted definitions. The agent reads what it needs with the read tool, and every read is logged in `agent_reads`. A reject needs read proof (see `agents/skills/selection/select-components.md`).

## DSI contribution

Narrows the component set before generation runs — expensive agent calls in Step 4 only fire for accepted components. Selection results are not recorded in analytics today: the completion event has an `accepted_component_count` field, but nothing sets it. Only the extracted component count is recorded.
