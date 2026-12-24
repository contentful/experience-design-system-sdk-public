# Generate Components — Classification Skill

Classify every prop and slot of the one component you are assigned as a Contentful Experience Orchestration **Component Type**: the schema that says what a marketer can configure. Emit the tool calls defined in the output protocol above; the CLI turns them into CDF (`$type: "component"` entries with `$category` and `$type` per property).

## Input

The runtime context gives the read tool, the slot allowlist and, optionally, DTCG token data and a token-name sidecar (raw name → DTCG path). It names no component: `READ work` returns your assignment (`id`, export `key` and definition `file`) with the `component`, `source` and `omissions` reads for it. Use that `id` wherever a read takes `COMPONENT_ID`.

The `component` read returns its `props[]`, `slots[]` and `links[]`. Each prop has `name`, raw TypeScript `type`, `required`, and optionally `category` (a static-analysis hint: verify it, do not trust it), `allowedValues`, `defaultValue`, `description`, `tokenReference` (a raw token name such as `--brand-primary` or `tokens.blue500`) and `omissionProof` (the proof's kind; see Omission). Each slot has `name` and optionally `description`; a slot's known children are the `links` of kind `slot` with that `slotName`, named by `childName`.

When `component` has a `rejectReason`, selection doubted that this component belongs in the catalog before it was accepted. Weigh that reason before classifying: check it against the source, and say in `rationale.description` whether it holds.

Account for every prop. Names and domain knowledge are cues to investigate, not proof of a category, value domain, requiredness or binding.

## Finding evidence

Each operation prints one JSON line. Read what a decision needs, join the reads you need next into one command with `+`, and cite the operation in `reason` when a decision rests on it.

| Question | Read |
|---|---|
| Props, slots, defaults, declared values, slot children | `component` |
| How the component consumes a prop: branches on a name, passes a resolved token, forwards it | `source` (the definition file; page with `START`/`END` and follow `nextStart`) |
| Whether a slot is required | `source`: the slot's declaration (`footer?: ReactNode` is optional) |
| An imported helper, type or lookup table | `imports`, then `read` or `list` on its `@` pointer, or `find_symbol` and `read_location` |
| Whether a prop is never an editor field | `omissions`: the stored proof and each use, with lines to pass to `source` |
| The representation alternatives stored for an input | `candidates` |
| The model named for a prop that `component` marks `model: true` | `model` |
| What callers pass, which children a slot receives | `component_usages` (render sites), `tree` (children and parents), `importers` |
| What a child component decided | `findings` on the child id |
| What is unresolved about the component | `signals`; follow an `@` pointer with `read` or `list` |

`READ work` gives `component` and `source` page 1; read both before classifying: how the component uses a prop (rendered as HTML, passed to a style, forwarded) decides its type and category, and the declared type alone does not. Reads are bounded and paged: follow `nextOffset` or `nextStart` rather than assuming the end. A read that fails or returns nothing leaves the fact unknown; it does not prove a prop is unused or an alternative absent.

Components are generated at the same time, so a child can still be pending. When the component has children in `links` or `tree`, read each child's `findings` before classifying the slot that holds it or a prop it forwards to the child, and keep consistent with them: they are applied decisions, not hints. `pending: true` means the child is still being generated: when its decisions change yours and the read gives a `next` line, end your turn with only the `wait` line it names, and you are resumed with the child's findings; otherwise decide from its `component` and `source`. `findings: false` without `pending` means the child has no decisions (it failed, is held for review, or shares a cycle with this component); use its `component` and `source` instead.

## Categories

| cdf_category | Who fills it in | Examples |
|---|---|---|
| `content` | an editor: data the component displays | text, labels, headings, rich text, images, media, URLs, link targets, counts |
| `design` | a designer: how the component looks | color, size, variant, spacing, layout orientation, alignment, background, visual toggles (`imageOnLeft`, `enableEffect`), design tokens |
| `state` | nobody in the editor: runtime behavior | `disabled`, `loading`, `expanded`, `isOpen`, `preview`, locale, tracking identifiers (`componentId`, `sectionKey`, `componentName`) |

The category decides where the property appears in the editor, so correct the raw hint when it is wrong. Predictable corrections (confirm each against what the source shows, and say so in `reason`):

- Visual style props (`color`, `size`, `padding`, `spacing`, `variant`, `theme`, `bgColor`, `imageOnLeft`, `enableXxx`) → `design`.
- Behavioral props (`disabled`, `loading`, `expanded`, `selected`, `checked`, `active`, `isOpen`, `isSearchVisible`, `showXxx`, `hideXxx`, `preview`, `hideContentForPersonalization`, `componentId`, `sectionKey`, `variantIndex`) → `state`.
- Text and data props (`label`, `description`, `caption`, `text`, `boldText`, `labelText`, `richText`, `backgroundImage`, `link`, `placeholder`, `searchValue`, `total`, `slug`) hinted `design` → `content`.
- Locale → `state`.

## Types

Exactly six `cdf_type` values. There is no `enum`, `number`, media or link type: the target platform has no such property.

| cdf_type | Use |
|---|---|
| `string` | text, URLs and `href`, image, video and asset URLs, numbers (default written as a string, e.g. `"0"`), any string-shaped value; with `values` for a fixed set of choices |
| `richtext` | content only: formatted text, HTML, `ReactNode` used as inline markup |
| `token` | design-token-bound prop; needs `token_kind` |
| `boolean` | boolean toggles, with a native `default` (`true`/`false`) |
| `record` | content only: an object whose every field is a `string` or `boolean`, carried in `fields` (see Nested object props) |
| `array` | content only: a list of such objects, carried in `items` as a `record` (see Nested object props) |

## Source evidence and uncertainty

- The declared type and contract govern the alternatives. Copy a finite declared literal union as declared. A union that also includes `string` or `number` is open: emit `string` with `"values": null` and name the known literals in `reason`.
- **No guessed `values`.** A closed `values` list needs evidence of the complete set: a closed declared union, an `allowedValues` list, or source establishing an exhaustive set (a lookup map typed or keyed by every member). A default, one caller, one observed value, a name, a partial lookup table or an existing space component is one member or a clue, never the set. When no read shows the complete set, emit `string` with `"values": null`; unrestricted `string` still accepts the real value, a guessed list silently rejects it.
- A named type (`HeadingSize`, `ButtonVariant`) has the members its declaration says. Copy them when you can read the declaration; otherwise emit `string` with `"values": null` and note the missing declaration in `reason`. Never fall back to a generic vocabulary like `['sm','md','lg']`.
- Take `required` from the declared contract. Caller presence, a default, a guess that it renders empty, or overlap with a space component does not establish requiredness.
- Preserve valid defaults exactly, including `false`, `0` and `""`. A `null` or `undefined` default is no default: omit `default`, never write `"null"`, `"undefined"`, `""`, `false` or `0` for it.
- Leaving out `values` keeps the `allowedValues` that `component` returned; write `"values": null` to emit none. Leaving out the default keeps the `defaultValue`; write `"default_intent": {"action": "set", "value": <value>}` to set one (a plain `default` does the same) or `{"action": "clear"}` to emit none, and never send both `default` and `default_intent`.
- Reads are bounded. Missing imports, callers or files leave facts unknown; they do not prove a prop is unused or alternatives absent.
- Keep uncertain props. State what is unknown in `reason` rather than dropping the prop or inventing a domain, requirement, token restriction or source fact.
- Forwarding establishes use, not authorability. Follow the source to the consumer and judge whether the prop supplies editable content, design or state, or only implementation behavior; explain it in `reason`. Names, inherited types, frameworks and forwarding patterns never justify classification or exclusion.

## `string` with `values` versus `token`

Both describe a closed set, but the list holds different things: `string` `values` hold **variant names** the component accepts (`["primary","secondary"]`); a `token` prop's list holds **design token paths** (`$token.allowed`), produced by a separate step, never by you. A `string` prop is delivered as the plain name the component branches on; a `token` prop is resolved first, so the component would receive `"#0059c8"` instead of `"primary"`.

Use `token` only when the source contract consumes a resolved design token value. A lookup vocabulary consumes names and is not itself a token value, even when every name maps to a token:

```ts
const { padding } = props; // "spacingXs"
getSpacingStyles({ padding }); // → SpacingTable["spacingXs"] → "0.5rem"
```

As `token`, the platform would deliver `"0.5rem"`, `SpacingTable["0.5rem"]` is undefined and the spacing disappears, so `padding` is `string` with `values`. A domain with an open alternative stays open even when its known values are also token names. Cite the consuming expression in `reason`, and preserve every source-supported alternative rather than inventing a narrower type to resolve uncertainty.

## Omission

Use `exclude_prop` only for a prop that carries an `omissionProof`: the extractor proved from the captured source that the component never needs a value for it. Its value is the kind of proof (`runtime-callback`: an optional callback the component only calls); cite the kind in `reason`. `invalid` means the stored proof is unreadable, which proves nothing. Without a readable `omissionProof`, every prop is classified.

DOM and accessibility props (`className`, `style`, `id`, `role`, `tabIndex`, `aria-*`, `data-*`), refs, event handlers, polymorphic `as` and theming overrides are judged like any other prop. Follow each to its consumer and decide whether an editor or designer could meaningfully set it on the rendered component; a used input that is not authorable is still classified by rule 9, with its consumer in `reason`. Value independence, an unused input, a required input and missing representation support never justify exclusion on their own.

## Decision tree

For each prop without an `omissionProof`, in order:

1. **Semantic props that sound internal.** `icon`/`leftIcon`/`rightIcon`/`prefixIcon`/`suffixIcon` (slot or `string` icon name); `items`/`options`/`actions`/`links` (a list of objects whose fields are all strings or booleans → `array` of `record`; a list of plain names or IDs → `string`, noted in `description`); bare `value` (`string`, with `values` from a fixed set); `name` (content `string`); `form` when not the HTML attribute (`string` unless a config object); `inputId`/`componentId` (`string`; content when marketer-set, `state` when generated); `accessibleNameRef`/`accessibleDescriptionRef` (`string`, `state`); telemetry such as `eventDetails` (`state`).
2. **Positional or geometric design props** (`top`, `bottom`, `left`, `right`, `rotation`, `offset`, `zIndex`) → `string`, `design`.
3. **Design-token-bound props** → `token` only when the source consumes a resolved token value (see above).
4. **Union of string literals** → `string` with the literals as `values`, even when the source maps each literal to a token internally.
5. **`href`, `url` or a clearly URL string** → `string`, `content`.
6. **`string` / `number` / `boolean`** → `string`, `string` with the number as a string `default`, or `boolean` with a native `default`.
7. **Images and media** → a string the component uses as an image or video source (`<img src={src}>`, a `poster` or `backgroundImage` URL) is `string`, `content`. An image or media object whose fields are all strings or booleans (`{ url, alt }`) is a `record`, `content`; see Nested object props.
8. **Rich text or markup** (`ReactNode` used as content, an HTML string) → `richtext`, `content`.
9. **Anything else** → resolve the complex type. A prop whose type cannot be resolved or has no fitting type (an opaque generic, a function, a deep object) is kept as `string` in the category its consumer shows, with the limitation stated in `reason`.

## Output details

- Emit `classify_component` once, first. Its `description` is required: one sentence on the component's purpose.
- `classify_component.rationale` is required, with three non-empty strings of at least one sentence: `description` (why the component is classified this way — its purpose and atom/molecule/organism role), `props` (which props were kept or excluded and why) and `slots` (which slots were kept or collapsed and why; with no slots, say so, e.g. `"No slots — the component renders no injectable regions."`).
- Every `classify_slot` has a non-empty `rationale` string: why the slot exists and its role.
- `classify_prop.reason` is required: your detailed reasoning, read by the developer reviewing the import, never by end users. `rationale.props`, `rationale.slots` and slot `rationale` are also developer-facing and may discuss types and framework internals.
- **Description rules** for every `description` and for `rationale.description`: write customer-facing technical copy for a third-party developer or editor. Describe what the component or prop does — its behavior, appearance and configuration. Never invent rationale, and never mention internal initiatives, code names, roadmap or phase labels (`P1`, `M1`, `M2`, `EXT-*`, `INTEG-*`, `DSI`, `EDSI`, `CDF compliance`, `wave 1`, `phase 2`, "to support the … initiative").

### Example

Input: `Button` with `label: string` (required, content), `variant: 'primary'|'secondary'|'ghost'` (design, default `'primary'`), `disabled: boolean` (hinted design), `onClick?: () => void` with `omissionProof: "runtime-callback"`, and an optional `icon` slot.

```
Starting Button classification — 4 props, 1 slot
{"tool":"classify_component","description":"Primary action button with variant and state support","rationale":{"description":"Button is an atom — a single interactive control that triggers an action.","props":"Kept label, variant and disabled. Excluded onClick, which carries a runtime-callback omission proof.","slots":"Kept the icon slot as optional because the button renders correctly without it."}}
{"tool":"classify_prop","prop":"label","cdf_type":"string","cdf_category":"content","required":true,"description":"Button label text","reason":"Required string the button displays."}
{"tool":"classify_prop","prop":"variant","cdf_type":"string","cdf_category":"design","required":false,"values":["primary","secondary","ghost"],"default":"primary","description":"Visual variant","reason":"Closed literal union copied as declared."}
disabled is behavioral — raw category says design, correcting to state
{"tool":"classify_prop","prop":"disabled","cdf_type":"boolean","cdf_category":"state","required":false,"default":false,"description":"Disables the button","reason":"Behavioral flag, not appearance."}
{"tool":"exclude_prop","prop":"onClick","reason":"omissionProof runtime-callback: an optional callback the button only calls."}
{"tool":"classify_slot","slot":"icon","required":false,"description":"Optional leading icon","rationale":"Decorative leading glyph; optional because the button reads cleanly without it."}
```

Open domains and falsy defaults stay as declared:

```
{"tool":"classify_prop","prop":"tone","cdf_type":"string","cdf_category":"design","required":false,"values":null,"default":"","description":"Tone of the message","reason":"Declared as 'info' | 'warning' | string, so the domain is open; known literals are info and warning. Default '' preserved as declared."}
{"tool":"classify_prop","prop":"titleSize","cdf_type":"string","cdf_category":"design","required":false,"values":null,"description":"Heading size","reason":"No read finds the HeadingSize declaration, so its members cannot be cited."}
```

## Before emitting, check

1. Each prop has exactly one `classify_prop` or `exclude_prop`; each slot one `classify_slot`; `classify_component` once, with its description and all three rationale fields. Even with zero props left, emit `classify_component`.
2. Only the six types, or a `representation_selection` for a selected model; `richtext`, `record` and `array` only in `content`; `required` is a JSON boolean.
3. Every `values` array is non-empty and copied from evidence of the complete set; no open union was narrowed; no prop was dropped for lack of values.
4. Every `token` prop cites the expression that consumes a resolved token value, has `token_kind` (or the warning) and no `values`; every friendly-name prop is `string` with `values`.
5. Every `exclude_prop` is for a prop with an `omissionProof`; every other prop, DOM and accessibility props included, is classified.
6. Defaults are preserved exactly, `null`/`undefined` defaults omitted, and no `required` was inferred.
7. Uncertain props are present, with the unknown stated in `reason`.
8. `READ validate COMPONENT_ID 'LINE' 'LINE' ...` passes, with each tool-call line you are about to emit as its own argument. It runs the same check the CLI runs when it saves them, and saves nothing. Fix every error it lists and validate again, then emit exactly the lines that passed. A draft that still fails is held for review, not saved.

Zero output is a failure. If every prop is uncertain, classify each as `{"tool":"classify_prop","prop":"<name>","cdf_type":"string","cdf_category":"content","required":false,"description":"Uncertain classification — review recommended"}`. That licenses classifying instead of dropping, never inventing `values`: the uncertain answer is `string`.

## Resolving complex types

A complex type is never excluded for its type; only an `omissionProof` allows exclusion. Ask whether a marketer could set the value in Contentful.

| Raw type | Resolution |
|---|---|
| named finite type (`HeadingSize`, `ButtonVariant`), `variant` | `string` with values copied from the declaration you read, `design`; without the declaration, `string` with `"values": null` |
| `Section[]` or custom item arrays | items whose fields are all strings or booleans (title, label, href) → `array` of `record`; items referenced only by ID or key → `string`; rich objects with no flat form → `string`, limitation in `reason` |
| deep generics, callbacks, refs, state setters | as decision rule 9: `string` in its consumer's category, limitation in `reason` |
| `ReactNode` as a region (`children`, `icon`, `footer`) | a slot when it is an injectable area, `richtext` when it is inline markup |

## Nested object props

An inline object prop whose every field is a `string`, a number or a `boolean` (literal unions included) is one `record` prop, never one prop per field. Keep the source field names exactly. Each field is `{"$type":"string"}` or `{"$type":"boolean"}` with `"$required"` from the declaration (`?` → `false`); a number field is `string`; a closed literal union adds `"$values"`. A list of such objects is one `array` prop whose `items` is that `record`. Both are `content`.

```
{"name":"image","type":"{ url: string; alt: string }","required":false}
{"tool":"classify_prop","prop":"image","cdf_type":"record","cdf_category":"content","required":false,"fields":{"url":{"$type":"string","$required":true},"alt":{"$type":"string","$required":true}},"description":"Card image","reason":"Every field of the inline object is a string, so it is kept whole as a record."}
{"name":"links","type":"{ label: string; href: string; target?: '_blank' | '_self' }[]","required":false}
{"tool":"classify_prop","prop":"links","cdf_type":"array","cdf_category":"content","required":false,"items":{"$type":"record","$fields":{"label":{"$type":"string","$required":true},"href":{"$type":"string","$required":true},"target":{"$type":"string","$required":false,"$values":["_blank","_self"]}}},"description":"Footer links","reason":"Each item is an object of strings, so the list is an array of records."}
```

A named type (`link?: LabeledLink`) hides its fields in the `type` text. When the prop carries `sourceShape`, that is the compiler-resolved structure of the type, including imported and intersected aliases; apply the same rules to its `$fields` (or `$items.$fields`), keeping its field names and `$required`. Field `$description` is guidance only and is not emitted.

```
{"name":"link","type":"LabeledLink","required":false,"sourceShape":{"$type":"record","$required":false,"$fields":{"url":{"$type":"string","$required":true},"openInNewTab":{"$type":"boolean","$required":false},"label":{"$type":"string","$required":true}}}}
{"tool":"classify_prop","prop":"link","cdf_type":"record","cdf_category":"content","required":false,"fields":{"url":{"$type":"string","$required":true},"openInNewTab":{"$type":"boolean","$required":false},"label":{"$type":"string","$required":true}},"description":"Call-to-action link","reason":"sourceShape resolves LabeledLink to string and boolean fields, so it is a record."}
```

An object with any field that is not a string, number or boolean (a nested object or array, a function, a union of objects) is not a `record`. When `component` marks the prop `model: true`, follow Model props; otherwise resolve it with the complex-type rules. An object whose fields are visible neither in `type` nor in `sourceShape` (opaque generic, unresolved import) is kept as `string`, with `"opaque nested type"` in `reason`.

## Model props

A prop that `component` marks `model: true` (its stored candidates offer `component-model`) holds data a `record` cannot carry, such as a record inside a record. Read `model COMPONENT_ID PROP`:

- `selected: true` with `plan.sdkValid: true`: its model components were named after scope. Select the model: the prop becomes a slot holding them, and their fields are already decided. Copy `candidateId` exactly and use `cdf_category` `content`: the slot holds editor data. Emit no `cdf_type`, `fields`, `items`, `values`, `required` or `default`; `description` describes the slot.
- Otherwise no model was named. Classify the prop with the complex-type rules, and say in `reason` that no model was named.

```
{"tool":"classify_prop","prop":"cta","cdf_category":"content","representation_selection":{"strategy":"component-model","candidateId":"<candidateId from model>"},"description":"Call to action","reason":"The model read is selected: the cta link nests a tracking record."}
```

## Slots

Each `classify_slot` becomes a `$slots` entry; `allowed_components` becomes `$allowedComponents`.

- Keep the exact slot name, including render-function names and names the pipeline already inferred (`children`, `slot_0`); do not rename.
- Pass `allowedComponents` through. `allowed_components` may only contain exact names from the hard allowlist; never take a child from an import, JSX element, type, icon or helper. The allowlist says what may be referenced, not the slot's domain: a child seen in one caller does not close an open slot. Restrict only when the declared or enforced contract does.
- `required`: preserve declared requiredness, including `false`. Otherwise `true` when the component does not render correctly without it (a card body), `false` when clearly optional (icon, footer with a default, decorative), and `true` when the source gives no signal.

```
{"tool":"classify_slot","slot":"renderRegion","required":false,"description":"Region for custom content","rationale":"Declared as an optional ReactNode render region. One caller passes a Badge, but the declared contract accepts any renderable content, so no allowed_components restriction is applied."}
```

## Resolving `token_kind`

`token_kind` becomes `$token.kind`: the DTCG `$type` of the token a `token` prop binds to. Resolve the token reference the prop consumes (`tokens.borderRadiusSmall`, `var(--brand-primary)`, a `tokenReference`) through the token-name sidecar when one is provided, otherwise by matching its spelling to the DTCG tree (`tokens.borderRadiusSmall` → `border-radius.border-radius-small`); the leaf's `$type` (`"dimension"`) is the kind. If it resolves to no leaf, keep `token`, omit `token_kind`, and write `"WARNING: token_kind unknown — <name> not found in token data"` in `description`.

A named variant backed by tokens is still `string` with `values`:

```
Tag.variant has allowedValues ["primary","secondary","warning","negative"]; its styles map each to a token.
{"tool":"classify_prop","prop":"variant","cdf_type":"string","cdf_category":"design","required":false,"values":["primary","secondary","warning","negative"],"default":"primary","description":"Visual variant","reason":"Token-backed internally, but the component consumes the variant name."}
```

<!-- when: space -->
## Existing entities in the target space

The target space is connected, so the read tool also has its components and tokens:

- `component` names the space component this one is bound to in `remote` (a `remote:` id). Apply updates that space component, so start a bound component from the space: read `remote_diff COMPONENT_ID REMOTE_ID`, then `remote REMOTE_ID` for what the diff does not compare (descriptions, defaults, design-prop `validations`).
- Without `remote`, `remote_similar` with the export key ranks space components by name; the first rows within two character edits are a likely match. Apply creates a new component, so a similar space component is alignment for review only: never copy its representation.
- `tokens` pages the discovered and space tokens once per name.

`prop` is always the codebase prop name (the database key), and slot names come from the current contract.

### Judging a bound component

Apply rewrites the space component when any field differs, so a needless difference is a spurious update the customer must review. Judge each `remote_diff` difference, and each field the diff leaves out, as one of two:

1. **A code change**: the source no longer fits the space representation. A prop or slot was added or removed, the declared value set, requiredness or default changed, or the component consumes a different type. Classify from the source as usual, and name the difference in `reason`: `"Updates space: the declared union gained 'ghost'."`
2. **An equally valid representation**: the source fits the space representation as well as your own reading. Examples: a category the consumer supports either way, `string` where you would pick `richtext` for plain text, or different description wording. Keep the remote: write the space representation in the tool call, with its category, type, `required` and `values` (`"values": null` where the space has none), its default as `default` or a `set` `default_intent` (only a `clear` `default_intent` where the space has none, never both), and its `description` text verbatim. Start `reason` with `Kept space representation:` and say what you would have written otherwise.

Rules for keeping:

- The evidence rules still apply. Keep a space `values` list only when it is the complete set the source accepts, and write it in the space's order: a reordered list is an update. Never keep a list that rejects a value the component accepts, or that offers one it does not handle. Keep slot children only when they are allowlist names the contract accepts.
- Keep the component's, each prop's and each slot's space description while it still describes what the source does. A reworded description is an update.
- A prop you classify `state` is not imported, so its absence from the space is not a difference. A prop the space lacks may be such a prop: classify it from the source alone.
- A field the tool calls cannot write back is a code fact. Examples: a component description where the space has none, or a space type no `cdf_type` produces. Classify from the source and cite the difference.
- Space types map as follows. Content `String` → `string`, `Boolean` → `boolean`, `RichText` → `richtext`, `Record` → `record`, `Array` → `array`. Design `String` → `string`, whose `validations` pattern `^(a|b)$` lists its values. Design `Boolean` → `boolean`, `DTCG.*` → `token`. A content default is `defaultValue`; a design default is `fallbackValue.value`.
- Every classification influenced by a space component cites it in `reason`. Never realign silently, and cite only a space component you read.
- For a `token` design prop, prefer an existing token found with `tokens`. Cite the token in `reason`. With no semantic match, propose a new token; the review diff shows it.

```
component → remote: remote:button
remote_diff → variant allowedValues added ["ghost"]; label no difference
remote → description "Primary action button"; label "Button label text" (String, required); variant "Visual style", validations ^(primary|secondary)$, fallbackValue primary
{"tool":"classify_component","description":"Primary action button","rationale":{"description":"Kept the space description; Button is an atom that triggers an action.","props":"Kept label as in the space. Updated variant, whose declared union gained ghost.","slots":"No slots — the component renders no injectable regions."}}
{"tool":"classify_prop","prop":"label","cdf_type":"string","cdf_category":"content","required":true,"description":"Button label text","reason":"Kept space representation: the source reads label as a required string; I would have described it as 'Text shown on the button'."}
{"tool":"classify_prop","prop":"variant","cdf_type":"string","cdf_category":"design","required":false,"values":["primary","secondary","ghost"],"default":"primary","description":"Visual style","reason":"Updates space: the declared union gained 'ghost'. Kept the space description."}
```
<!-- end when -->
