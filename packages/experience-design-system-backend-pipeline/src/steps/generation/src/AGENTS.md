# Step 4 — Generation

Runs the AI agent per component to produce typed CDF entries — property types, categories, slot definitions, and descriptions.

The per-component run lives in `src/orchestrators/run-generate-components-session/`. It names each component by id, export key and file, and the agent reads its evidence through the session read command. This folder holds the pieces that run beside it:

- `controller/existing-entities/`: fetches the target space's components and tokens and summarizes them for selection and token mapping.
- `controller/map-tokens/`: maps token props to DTCG paths.
- `controller/token-defaults/`: resolves token defaults.
- `controller/export/`: writes `components.json` and `tokens.json`.
- `controller/client/`: builds the Contentful management client.

## DSI contribution

Produces the component half of the CDF document that Step 5 ships to Contentful.
