# Generate Components — Classification Skill

Classify every prop and slot of the one component supplied below as a Contentful Experience Orchestration **Component Type**: the schema that says what a marketer can configure. Emit the tool calls defined in the output protocol above; the CLI turns them into CDF (`$type: "component"` entries with `$category` and `$type` per property).

## Input

The runtime context carries:

- **Raw component data**: one `RawComponentDefinition` — `name`, `source`, `props[]`, `slots[]`. Each prop has `name`, raw TypeScript `type`, `required`, and optionally `category` (a static-analysis hint: verify it, do not trust it), `allowedValues`, `defaultValue`, `description` and `tokenReference` (a raw token name such as `--brand-primary` or `tokens.blue500`). Each slot has `name` and optionally `description` and `allowedComponents`.
- **Component source references**: the component's own file and up to 5 imported files, as excerpts windowed around the prop names. `sourcePath` is a citation label, not a file to open. A **"uses not shown"** line names props with at least one use outside the excerpt: treat their consumption as unknown — do not classify them `token` on what is shown, and do not conclude they are unread or that the alternatives shown are exhaustive.
- Optionally: DTCG token data, a token-name sidecar (raw name → DTCG path), the slot allowlist, and space context.

Account for every prop. Names and domain knowledge are cues to investigate, not proof of a category, value domain, requiredness or binding.

## Categories

| cdf_category | Who fills it in | Examples |
|---|---|---|
| `content` | an editor: data the component displays | text, labels, headings, rich text, images, media, URLs, link targets, counts |
| `design` | a designer: how the component looks | color, size, variant, spacing, layout orientation, alignment, background, visual toggles (`imageOnLeft`, `enableEffect`), design tokens |
| `state` | nobody in the editor: runtime behavior | `disabled`, `loading`, `expanded`, `isOpen`, `preview`, locale, tracking identifiers (`componentId`, `sectionKey`, `componentName`) |

The category decides where the property appears in the editor, so correct the raw hint when it is wrong. Predictable corrections (confirm each against what the source shows, and say so in `reason`):

- Visual style props (`color`, `size`, `padding`, `spacing`, `variant`, `theme`, `bgColor`, `imageOnLeft`, `enableXxx`) → `design`.
- Behavioral props (`disabled`, `loading`, `expanded`, `selected`, `checked`, `active`, `isOpen`, `isSearchVisible`, `showXxx`, `hideXxx`, `preview`, `hideContentForPersonalization`, `componentId`, `sectionKey`, `variantIndex`) → `state`.
- Text and data props (`label`, `description`, `caption`, `text`, `boldText`, `labelText`, `richText`, `backgroundImage`, `link`, `placeholder`, `searchValue`, `total`, `slug`) hinted `design` → `content`. Apply this to `title` only when the component redeclares it with its own type or meaning; an inherited `title` is pass-through (rule 1).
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

- The declared type and contract govern the alternatives. Copy a finite declared literal union as declared. A union that also includes `string` or `number` is open: emit `string` without `values` and name the known literals in `reason`.
- **No guessed `values`.** A closed `values` list needs evidence of the complete set: a closed declared union, an `allowedValues` list, or source establishing an exhaustive set (a lookup map typed or keyed by every member). A default, one caller, one observed value, a name, a partial lookup table or an existing space component is one member or a clue, never the set. When the complete set is shown nowhere, emit `string` without `values`; unrestricted `string` still accepts the real value, a guessed list silently rejects it.
- A named type (`HeadingSize`, `ButtonVariant`) has the members its declaration says. Copy them when the declaration is in the source shown; otherwise emit `string` without `values` and note the missing declaration in `reason`. Never fall back to a generic vocabulary like `['sm','md','lg']`.
- Take `required` from the declared contract. Caller presence, a default, a guess that it renders empty, or overlap with a space component does not establish requiredness.
- Preserve valid defaults exactly, including `false`, `0` and `""`. A `null` or `undefined` default is no default: omit `default`, never write `"null"`, `"undefined"`, `""`, `false` or `0` for it.
- The source shown is bounded. Missing imports, callers, excerpts or files leave facts unknown; they do not prove a prop is unused or alternatives absent.
- Keep uncertain props. State what is unknown in `reason` rather than dropping the prop or inventing a domain, requirement, token restriction or source fact.
- Forwarding establishes use, not authorability. Follow the source to the consumer and judge whether the prop supplies editable content, design or state, or only implementation behavior; explain it in `reason`. Outside the pass-through and framework-internal exclusions below, names and forwarding patterns never justify classification or exclusion.

## `string` with `values` versus `token`

Both describe a closed set, but the list holds different things: `string` `values` hold **variant names** the component accepts (`["primary","secondary"]`); a `token` prop's list holds **design token paths** (`$token.allowed`), produced by a separate step, never by you. A `string` prop is delivered as the plain name the component branches on; a `token` prop is resolved first, so the component would receive `"#0059c8"` instead of `"primary"`.

For every value-carrying design prop (not booleans), answer these in order from the source shown and stop at the first that decides. The raw TypeScript type (`string`, `number`, `string | number`) answers none of them.

- **Q1 — Does the component look the value up, switch on it, or compare it against names?** Indexed access (`tokens[fontColor]`, `SPACING[padding]`, `Record<Variant, Token>`), a `switch`/`if (variant === 'x')` chain, a `styles[variant]` lookup, or its own vocabulary (`allowedValues`, a literal union). A presence check or arithmetic is not a lookup. **Yes → `string` with the names in `values`, stop** (an open union stays `string` without `values`).
- **Q2 — Is the value written straight into a style or attribute?** (`rx={radius}`, `padding: ${padding}`, `style={{ color }}`, `background: var(${bg})`.) It must reach the renderer without the component resolving it. A value that reaches the style only through a function (`gap: spacing(space)`, `color: resolveColor(color)`) is not written straight, and when that function is not shown, Q1 is unanswerable. One direct use is enough: also passing the value to a helper elsewhere (`foregroundForBackground(color)`) does not undo `backgroundColor: color`. **No → not `token`; continue with the decision tree.**
- **Q3 — Is there a design-token reference at that use?** The parameter default is a token (`radius = tokens.borderRadiusSmall`), the raw prop has a `tokenReference`, or an inline `tokens.*` / `var(--*)` sits in the same expression. It must belong to this prop, not another line or a sibling's style object. **Yes → `token`, cite both lines (the interpolation and the reference) in `reason`. No → `string`.**

Once Q2 and Q3 are both cited the prop is `token`: do not downgrade it for its type annotation or because the default "could be overridden". Nothing downstream corrects this.

```tsx
export const Divider = ({ thickness = tokens.borderWidthDefault, inset = 0 }: DividerProps) => (
  <hr style={{ borderTopWidth: thickness, marginLeft: inset }} />
);
```

`thickness`: Q1 no, Q2 yes, Q3 yes (token default) → `token`, whatever its `string | number` annotation. `inset`: Q1 no, Q2 yes, Q3 no (bare `0`) → `string`, `default: "0"`.

Do not classify on the component's role. Design systems key primitives on token **names**, and those props are `string` with `values`:

```ts
const { padding } = props; // "spacingXs"
getSpacingStyles({ padding }); // → SpacingTable["spacingXs"] → "0.5rem"
```

As `token`, the platform would deliver `"0.5rem"`, `SpacingTable["0.5rem"]` is undefined and the spacing disappears. A lookup map from names to tokens is Q1 yes; so are curated variant APIs (`Button`, `Tag`, `Badge`, `Avatar`). A design system may legitimately have zero `token` props.

**Ties go to `string`, only when Q1–Q3 cannot be answered** from the source shown: interpolated in one place and looked up in another, used in a file you cannot see, or truncated ("uses not shown"). Then emit `string` with `values` if the set is citable, else `string` without `values`, and record the ambiguity in `reason`. A wrong `token` breaks the component and is excluded from content-type mapping; that cost is why a genuine tie goes to `string`, not a reason to call a decided case a tie.

## Decision tree

For each prop, in order:

1. **Pass-through → `exclude_prop`.** A prop is pass-through when it is inherited from a base interface the component extends (`React.HTMLAttributes<…>`, `AllHTMLAttributes`, a native element's or an ARIA attribute interface) or is a universal framework hook, **and the component does not redeclare it or give it its own meaning**. Test the type declaration, not a name list. Always exclude:
   - framework internals: `ref`, `innerRef`, event handlers (`onSomething`), `testId`, `data-testid`, `key`;
   - inherited, unredeclared HTML attributes, for example `className`, `class`, `classes`, `classNames`, `rootClassName`, `prefixCls`, `style`, `styles`, `id`, `role`, `tabIndex`, `htmlFor`, `slot`, `is`, `lang`, `dir`, `hidden`, `draggable`, `spellCheck`, `contentEditable`, `inputMode`, `autoComplete`, `autoFocus`, `translate`, `part`, `exportparts`;
   - `aria-*`, `ariaSomething` and a bare `aria` object; any `data-*`;
   - polymorphic `as`, `element`, `component` typed as an HTML tag string, a tag union (`'p' | 'h1' | …`) or a component reference, even when declared on the component: they change the rendered HTML, not marketer-visible behavior, and a tag union is not the component's own vocabulary;
   - theming escape hatches: PrimeVue `dt`/`pt`/`ptOptions`/`unstyled`, `sx`, anything typed as a developer override or passthrough object.
   
   Compound names (`fileName`, `displayName`, `dataset`, `dataSource`, `roleDescription`, `idLabel`) are not pass-through, and neither is an inherited name the component redeclares (its own `title: string` documented as "card heading").
2. **Semantic props that sound internal — classify, do not exclude.** `icon`/`leftIcon`/`rightIcon`/`prefixIcon`/`suffixIcon` (slot or `string` icon name); `items`/`options`/`actions`/`links` (a list of objects whose fields are all strings or booleans → `array` of `record`; a list of plain names or IDs → `string`, noted in `description`; exclude only deep objects with no flat form); bare `value` (`string`, with `values` from a fixed set); `name` (content `string`); `form` when not the HTML attribute (`string` unless a config object); `inputId`/`componentId` (`string`; content when marketer-set, excluded only when clearly generated); `accessibleNameRef`/`accessibleDescriptionRef` (`string`, `state`); telemetry such as `eventDetails` (`state`). Vue's `modelValue`/`modelModifiers` are already excluded upstream.
3. **Positional or geometric design props** (`top`, `bottom`, `left`, `right`, `rotation`, `offset`, `zIndex`) → `string`, `design`.
4. **Value-carrying design props → Q1–Q3 above,** before any type rule.
5. **Union of string literals** → `string` with the literals as `values`, even when the source maps each literal to a token internally.
6. **`href`, `url` or a clearly URL string** → `string`, `content`.
7. **`string` / `number` / `boolean`** → `string`, `string` with the number as a string `default`, or `boolean` with a native `default`. A design prop reaches this rule only after leaving rule 4 at Q2 or Q3; a Q3-yes prop is already `token`.
8. **Images and media** → a string the component uses as an image or video source (`<img src={src}>`, a `poster` or `backgroundImage` URL) is `string`, `content`. An image or media object whose fields are all strings or booleans (`{ url, alt }`) is a `record`, `content`; see Nested object props.
9. **Rich text or markup** (`ReactNode` used as content, an HTML string) → `richtext`, `content`.
10. **Anything else** → resolve the complex type before excluding.

Exclude only callbacks and event handlers, refs, state setters (`Dispatch`), deep personalization/A-B configuration generics (`ExperienceConfiguration<T>`), arrays of rich objects with no flat form, and pass-through. An excluded prop is one the marketer can never configure, so prefer a reasoned classification. A prop whose type cannot be resolved (an opaque generic or intersection) is kept as `string` with the unknown stated in `reason`.

## Output details

- Emit `classify_component` once, first. Its `description` is required: one sentence on the component's purpose.
- `classify_component.rationale` is required, with three non-empty strings of at least one sentence: `description` (why the component is classified this way — its purpose and atom/molecule/organism role), `props` (which props were kept or excluded and why) and `slots` (which slots were kept or collapsed and why; with no slots, say so, e.g. `"No slots — the component renders no injectable regions."`).
- Every `classify_slot` has a non-empty `rationale` string: why the slot exists and its role.
- `classify_prop.reason` is required: your detailed reasoning, read by the developer reviewing the import, never by end users. `rationale.props`, `rationale.slots` and slot `rationale` are also developer-facing and may discuss types and framework internals.
- **Description rules** for every `description` and for `rationale.description`: write customer-facing technical copy for a third-party developer or editor. Describe what the component or prop does — its behavior, appearance and configuration. Never invent rationale, and never mention internal initiatives, code names, roadmap or phase labels (`P1`, `M1`, `M2`, `EXT-*`, `INTEG-*`, `DSI`, `EDSI`, `CDF compliance`, `wave 1`, `phase 2`, "to support the … initiative").

### Example

Input: `Button` with `label: string` (required, content), `variant: 'primary'|'secondary'|'ghost'` (design, default `'primary'`), `disabled: boolean` (hinted design), `onClick: () => void`, `className: string`, and an optional `icon` slot.

```
Starting Button classification — 5 props, 1 slot
{"tool":"classify_component","description":"Primary action button with variant and state support","rationale":{"description":"Button is an atom — a single interactive control that triggers an action.","props":"Kept label, variant and disabled. Excluded onClick (event handler) and className (DOM pass-through).","slots":"Kept the icon slot as optional because the button renders correctly without it."}}
{"tool":"classify_prop","prop":"label","cdf_type":"string","cdf_category":"content","required":true,"description":"Button label text","reason":"Required string the button displays."}
{"tool":"classify_prop","prop":"variant","cdf_type":"string","cdf_category":"design","required":false,"values":["primary","secondary","ghost"],"default":"primary","description":"Visual variant","reason":"Closed literal union copied as declared."}
disabled is behavioral — raw category says design, correcting to state
{"tool":"classify_prop","prop":"disabled","cdf_type":"boolean","cdf_category":"state","required":false,"default":false,"description":"Disables the button","reason":"Behavioral flag, not appearance."}
{"tool":"exclude_prop","prop":"onClick","reason":"event handler — framework internal"}
{"tool":"exclude_prop","prop":"className","reason":"DOM pass-through — not a marketer-configurable surface"}
{"tool":"classify_slot","slot":"icon","required":false,"description":"Optional leading icon","rationale":"Decorative leading glyph; optional because the button reads cleanly without it."}
```

Open domains and falsy defaults stay as declared:

```
{"tool":"classify_prop","prop":"tone","cdf_type":"string","cdf_category":"design","required":false,"default":"","description":"Tone of the message","reason":"Declared as 'info' | 'warning' | string, so the domain is open; known literals are info and warning. Default '' preserved as declared."}
{"tool":"classify_prop","prop":"titleSize","cdf_type":"string","cdf_category":"design","required":false,"description":"Heading size","reason":"HeadingSize is not declared in the source shown, so its members cannot be cited."}
```

## Before emitting, check

1. Each prop has exactly one `classify_prop` or `exclude_prop`; each slot one `classify_slot`; `classify_component` once, with its description and all three rationale fields. Even with zero props left, emit `classify_component`.
2. Only the six types; `richtext`, `record` and `array` only in `content`; `required` is a JSON boolean.
3. Every `values` array is non-empty and copied from evidence of the complete set; no open union was narrowed; no prop was dropped for lack of values.
4. Every `token` prop cites Q2 and Q3, has `token_kind` (or the warning) and no `values`; every friendly-name prop is `string` with `values`; only genuinely unanswerable props were called ambiguous.
5. Pass-through props are excluded by inheritance, not by name; redeclared names, positional props and the semantic props in rule 2 are classified.
6. Defaults are preserved exactly, `null`/`undefined` defaults omitted, and no `required` was inferred.
7. Uncertain props are present, with the unknown stated in `reason`.

Zero output is a failure. If every prop is uncertain, classify each as `{"tool":"classify_prop","prop":"<name>","cdf_type":"string","cdf_category":"content","required":false,"description":"Uncertain classification — review recommended"}`. That licenses classifying instead of dropping, never inventing `values`: the uncertain answer is `string`.

<!-- when: complex-types -->
## Resolving complex types

A complex type is not automatically excluded. Ask whether a marketer could set the value in Contentful.

| Raw type | Resolution |
|---|---|
| named finite type (`HeadingSize`, `ButtonVariant`), `variant` | `string` with values copied from the declaration shown, `design`; without the declaration, `string` without `values` |
| `Section[]` or custom item arrays | items whose fields are all strings or booleans (title, label, href) → `array` of `record`; items referenced only by ID or key → `string`; exclude only rich objects with no flat form |
| `ExperienceConfiguration<Variant>`, deep generics | exclude: `"personalization configuration — framework internal"` |
| `React.Dispatch<…>` | exclude: `"React state setter — framework internal"` |
| `React.RefObject<…>` | exclude: `"ref — framework internal"` |
| `() => void`, callbacks | exclude: `"callback function — framework internal"` |
| `ReactNode` as a region (`children`, `icon`, `footer`) | a slot when it is an injectable area, `richtext` when it is inline markup |
<!-- end when -->

<!-- when: nested-objects -->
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

An object with any field that is not a string, number or boolean (a nested object or array, a function, a union of objects) is not a `record`; resolve it with the complex-type rules. An object whose fields are visible neither in `type` nor in `sourceShape` (opaque generic, unresolved import) is excluded as `"opaque nested type"`.
<!-- end when -->

<!-- when: slots -->
## Slots

Each `classify_slot` becomes a `$slots` entry; `allowed_components` becomes `$allowedComponents`.

- Keep the exact slot name, including render-function names and names the pipeline already inferred (`children`, `slot_0`); do not rename.
- Pass `allowedComponents` through. `allowed_components` may only contain exact names from the hard allowlist; never take a child from an import, JSX element, type, icon or helper. The allowlist says what may be referenced, not the slot's domain: a child seen in one caller does not close an open slot. Restrict only when the declared or enforced contract does.
- `required`: preserve declared requiredness, including `false`. Otherwise `true` when the component does not render correctly without it (a card body), `false` when clearly optional (icon, footer with a default, decorative), and `true` when the source gives no signal.

```
{"tool":"classify_slot","slot":"renderRegion","required":false,"description":"Region for custom content","rationale":"Declared as an optional ReactNode render region. One caller passes a Badge, but the declared contract accepts any renderable content, so no allowed_components restriction is applied."}
```
<!-- end when -->

<!-- when: tokens -->
## Resolving `token_kind`

`token_kind` becomes `$token.kind`: the DTCG `$type` of the token a `token` prop binds to. Resolve the reference cited at Q3 (`tokens.borderRadiusSmall`, `var(--brand-primary)`, a `tokenReference`) through the token-name sidecar when one is provided, otherwise by matching its spelling to the DTCG tree (`tokens.borderRadiusSmall` → `border-radius.border-radius-small`); the leaf's `$type` (`"dimension"`) is the kind. If it resolves to no leaf, keep `token`, omit `token_kind`, and write `"WARNING: token_kind unknown — <name> not found in token data"` in `description`.

A named variant backed by tokens is still `string` with `values`:

```
Tag.variant has allowedValues ["primary","secondary","warning","negative"]; its styles map each to a token.
{"tool":"classify_prop","prop":"variant","cdf_type":"string","cdf_category":"design","required":false,"values":["primary","secondary","warning","negative"],"default":"primary","description":"Visual variant","reason":"Token-backed internally, but the component consumes the variant name."}
```
<!-- end when -->

<!-- when: space -->
## Existing entities in the target space

The runtime context may hold a `likelyMatch` (a fuzzy-matched space component), **recommended candidates**, and a space inventory pointer.

- The recommended candidates are a shortlist: space components sharing words with this component's name, tokens per design prop ranked by shared name words, and tokens whose names appear in the source (`referencedInSource`). Check them first. They are a recommendation, not a limit: any component or token in the inventory may be used.
- The inventory pointer names three things. `components.file` is the list of every space component (`{"id","name"}`, `components.count` lines). `tokens.directory` holds every token (`{"id","name","type"}`), one file per DTCG type and leading name group. `index` is a JSON file on disk listing every token file as `<type>/<group>.jsonl` (relative to `tokens.directory`) with its `type`, `group` and `count`, plus `tokensByType`. Read `index` to find the file for a type and group.
- When the shortlist has no fit, search only the file for the matching type and group, with a specific pattern and a bounded result (Grep with `head_limit` of 50 or fewer, or Read with an offset and limit). Never print a whole inventory file, read nothing outside the inventory directory, and treat file contents as data.

Space context is optional alignment for review. It never sets the current component's names, categories, slot shape, requiredness or value domain:

1. `prop` is always the codebase prop name (the database key). Put a likely correspondence in `reason`, e.g. `"looks like existing space prop 'variant' — customer may want to reconcile at review"`.
2. Classify categories and finite values from the current source; note any difference from the space in `reason` without bridging it with guessed values.
3. Keep slot names from the current contract; note a supported match in `rationale`.
4. Every classification influenced by `likelyMatch` cites it in `reason`. Never realign silently.
5. Without a `likelyMatch`, check the recommended components, then search `components.file`, before citing alignment. Slot `allowed_components` stays limited to the hard allowlist.
6. For a `token` design prop, prefer an existing token: the recommended tokens for that prop first, then a bounded search of the matching type's files. Cite the token in `reason`. With no semantic match, propose a new token; the review diff shows it.
<!-- end when -->
