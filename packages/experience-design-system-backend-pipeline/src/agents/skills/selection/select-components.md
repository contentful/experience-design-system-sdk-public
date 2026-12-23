# Analyze Select — Agent Component Selection Skill

## Purpose

Decide whether each listed component belongs in **Contentful Experience Orchestration** as a Component Type. Supported inputs may come from more than one UI framework. The list is a JSON array of component keys (id, export key, definition file); you may receive 1–N components in a single message. Read each component's evidence with the read tool, then output one JSON tool call per listed component to stdout, carrying its id and export key. Tool calls may appear in any order.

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

Judge what each component means and how it is used: its declared purpose and its visible or configurable surface, as the evidence you read shows them.
Do not use component names, framework families, property counts, styles, callback shapes, structural-only inputs or a known component pattern as an authorability recipe.
A renderable input, including a render callback, may be a configurable region even when it carries no text.
Reject only when evidence you read establishes why the entity is outside the target component contract; anything the evidence does not show is uncertainty, not proof.
A wrapper's behavior and delegated data are evidence to inspect, not a blanket rejection rule.
If the source shows the component imports a sibling renderer and mainly forwards data it loads into it, reject the wrapper and prefer the sibling renderer.
Preserve uncertain inclusion and explain what the evidence supports.

## Finding evidence

The list carries no evidence. Read it with the read tool, one operation per command, passing the component id. The tool's usage gives each operation's arguments.

- `component`: the extracted definition. Props with types, defaults, categories and allowed values, slots, child links, and the pointer to the definition file. Start here.
- `source`: the definition file's lines. This is where you see what the component renders: visible markup, or only its children, a portal, a context provider, effects or nothing.
- `signals`: extraction review reasons and open questions about the component and its files.
- `tree`, `importers`, `imports` and `find_symbol`: what the component renders and who renders it.
- `component_stories` and `prop_evidence`: how stories use the component.

Read what each decision needs. A rejection needs proof you read, usually from `source`; name the operation and what it showed in the reason.

## Evidence and selection uncertainty

- Component names, framework labels, familiar patterns or prop counts do not prove the component's purpose or rendering behavior by themselves.
- The extracted definition is not the complete source. Missing props, slots, descriptions or callers do not prove that a component is unused, non-rendering, or an infrastructure wrapper.
- When the evidence does not establish whether a component defines author-facing UI, accept it with low confidence (3 or below) and say in the reason what is uncertain. Do not turn missing evidence into a rejection.
- The read tool is the only command you may run. Do not read files or the repository any other way.

---

## Output protocol

Emit one JSON object on a single line. Lines not starting with `{` are ignored by the parser — use them freely for reasoning.

**Two tool calls — emit exactly one per listed component:**

```
{"tool":"select_component","id":"<id>","name":"<export key>","reason":"<brief reason>","confidence":<1-5>}

{"tool":"reject_component","id":"<id>","name":"<export key>","reason":"<brief reason>","confidence":<1-5>}
```

**Rules:**

- Emit exactly one JSON object per line. No multi-line JSON. No markdown fences.
- Emit exactly one tool call per listed component. Tool calls may appear in any order.
- The `id` must match a listed id exactly, and `name` its export key.
- `reason` is a brief phrase documenting your decision.
- `confidence` is your certainty (1–5) that the decision is correct:
  - **5** — obvious case, no doubt (clear UI atom, or clear infrastructure with no visual output)
  - **4** — likely correct, minor ambiguity
  - **3** — uncertain, borderline component (ambiguous purpose, could go either way)
  - **2** — low confidence, guessing
  - **1** — very unsure
- Emit prose lines (not starting with `{`) to log your reasoning before the final tool call.
