# Analyze Select — Agent Component Selection Skill

## Purpose

Review the extracted component definition(s) provided below and decide whether each belongs in **Contentful Experience Orchestration** as a Component Type. Supported inputs may come from more than one UI framework. The input is a JSON array — you may receive 1–N components in a single message. Output one JSON tool call per input component to stdout, named after the component. Tool calls may appear in any order.

---

## What is Contentful Experience Orchestration?

Contentful Experience Orchestration is a Contentful product that enables **designers, developers, and marketers** to compose and manage digital experiences in Contentful. Component Types are used at every layer of the design system:

- **Atoms** — low-level UI primitives: icons, buttons, inputs, badges
- **Molecules** — composed UI units: cards, search fields, modals, navigation items
- **Organisms** — larger sections: heroes, banners, footers, press release lists, parallax sections

All three levels are valid Component Types in Contentful Experience Orchestration. Designers and developers compose atoms into molecules, molecules into organisms. Marketers then configure content and design values on any of these.

The entity being defined — a **Component Type** — is the schema that tells Contentful what is configurable for this component. It defines design properties, content properties, and slots. Even a component with only a few configurable props is a valid Component Type.

---

## Source purpose and inclusion

Judge what each component means and how it is used: its declared purpose and its visible or configurable surface, as the supplied definition shows them.
Do not use component names, framework families, property counts, styles, callback shapes, structural-only inputs or a known component pattern as an authorability recipe.
A renderable input, including a render callback, may be a configurable region even when it carries no text.
Reject only when the supplied definition establishes why the entity is outside the target component contract; anything the definition does not show is uncertainty, not proof.
A wrapper's behavior and delegated data are evidence to inspect, not a blanket rejection rule.
Preserve uncertain inclusion for human review and explain what the definition supports.

## Evidence and selection uncertainty

- Decide from the supplied definition: its framework, source path, props with their types, defaults and categories, slots, and extraction review reasons. Component names, framework labels, familiar patterns or prop counts do not prove the component's purpose or rendering behavior by themselves.
- The definition is extracted from source; it is not the complete source. Missing props, slots, descriptions or callers do not prove that a component is unused, non-rendering, or an infrastructure wrapper.
- When the evidence does not establish whether a component defines author-facing UI, accept it with low confidence (3 or below) and say in the reason what is uncertain. Do not turn missing evidence into a rejection.
- Use only the supplied input. Do not read files or the repository.

---

## Output protocol

Emit one JSON object on a single line. Lines not starting with `{` are ignored by the parser — use them freely for reasoning.

**Two tool calls — emit exactly one per input component:**

```
{"tool":"select_component","name":"<ComponentName>","reason":"<brief reason>","confidence":<1-5>}

{"tool":"reject_component","name":"<ComponentName>","reason":"<brief reason>","confidence":<1-5>}
```

**Rules:**

- Emit exactly one JSON object per line. No multi-line JSON. No markdown fences.
- Emit exactly one tool call per input component. Tool calls may appear in any order.
- The `name` must match a component name from the input array exactly.
- `reason` is a brief phrase documenting your decision.
- `confidence` is your certainty (1–5) that the decision is correct:
  - **5** — obvious case, no doubt (clear UI atom, or clear infrastructure with no visual output)
  - **4** — likely correct, minor ambiguity
  - **3** — uncertain, borderline component (few props, ambiguous purpose, could go either way)
  - **2** — low confidence, guessing
  - **1** — very unsure, human review strongly recommended
- Emit prose lines (not starting with `{`) to log your reasoning before the final tool call.
