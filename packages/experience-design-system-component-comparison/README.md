# @contentful/experience-design-system-component-comparison

Compares two component definitions given as plain data: a proposed one and a current one.

`compareComponents(proposed, current)` returns:

- `props.added` and `props.removed`: props only on the proposed or only on the current side.
- `props.matched`: each paired prop with both types side by side, plus any `category`, `required`, `allowedValues` or `tokens` difference.
- `slots.added`, `slots.removed` and `slots.matched`: the same for slots, with `required` and `children` differences.

A field is compared only when both sides state it. Types are shown, never judged, because the two sides may use different type vocabularies.

The SDK backend pipeline uses it to compare discovered components with components in a Contentful space. The CLI bundles it.
