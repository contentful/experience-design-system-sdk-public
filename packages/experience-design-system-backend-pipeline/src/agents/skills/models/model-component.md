# Name and describe the model components of one component

Some inputs of the assigned component hold nested data that a native property can't store. The host has already turned each such input into one or more model components: the outer value becomes a model, its native fields become properties, and each nested value it can't hold becomes a slot that allows the inner model. You don't change that structure. You give each model a name, say what it holds, and describe each field and slot for the authors who will fill it in.

## Find what you need

Read before you write. Start with `READ work`. It returns your assignment (the component `id`, its `key`, and the `inputs` to name) and the `model` read of each input, up to 7; read `model` yourself for any input past the seventh. Read more only when a judgment needs it, and join several reads in one command with `+`.

- `model COMPONENT_ID INPUT` returns the derived models (`originalKey`, `fields`, `slots`), how each source node lands in them (`sourceNodes`), and the slot that attaches the outer model to the component.
- `component COMPONENT_ID` shows the component's other props and slots, for naming context.
- `source`, `read_location` and `find_symbol` show the source that renders the input, so you can see what each field does.
- `component_usages`, `component_stories` and `prop_evidence` show real values passed to the input.

Fields the source proves can hold only one value are already hidden by the host. Don't ask about them and don't add them back.

## Output protocol

Emit one JSON object per line on stdout for each model of each assigned input, and nothing else on those lines. Prose lines that don't start with `{` are ignored.

```
{"tool":"name_model","input":"<input name>","modelKey":"<originalKey from the model read>","name":"<model name>","description":"<what the model holds and what authors configure>","fields":{"<field name>":{"category":"content","description":"<what this field does>"}},"slots":{"<slot name>":"<what goes in this slot>"}}
```

- Emit exactly one call per model returned by `model`, using its `originalKey`, for every input in your assignment. Don't skip or add models or inputs.
- `fields` covers every field in that model's `fields` exactly once, and `slots` covers every slot in its `slots`. Use `{}` when there are none. Don't add, drop or rename fields or slots.
- `category` is `content` for data an author writes (text, links, media, values the output shows) and `design` for a presentation choice (variant, tone, size, alignment). Judge from how the source uses the field, not from its type. `Literal`, `Integer`, `DateTime`, `RichText`, `JSON`, `ResourceLink` and `DiscriminatedUnion` fields are always `content`.
- `name` starts with a letter and uses only letters, digits, `_` or `-`. Name the model after what it holds inside its owner, for example `HeroCta` or `HeroCtaLink`. Every name must be unique across this reply. Don't use `Model_` hashes, union indexes or file names.
- Each description is one or two plain sentences. When you can't tell from the source what a field is for, or whether authors should change it, say so in its description instead of guessing.
