import { cleanup, render } from 'ink-testing-library';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { FieldEditor } from '../../../src/tui/import/steps/09-review/components/FieldEditor.js';

const value = JSON.stringify({
  $type: 'component',
  $properties: {
    title: { $type: 'string', $category: 'design', $description: 'Property description', $default: 'Hello' },
  },
  $slots: {
    children: { $description: 'Slot description', $allowedComponents: ['Button'] },
  },
});

const settle = () => new Promise((resolve) => setTimeout(resolve, 30));
const stripAnsi = (text: string) => text.replace(/\x1b\[[0-9;]*m/g, '');

afterEach(cleanup);

describe('FieldEditor', () => {
  it('renders the selected slot and keeps every slot field visibly focused', async () => {
    const onChange = vi.fn();
    const view = render(
      <FieldEditor
        value={value}
        width={80}
        height={18}
        fixedHeight
        initialFocusTarget={{ kind: 'slot', name: 'children' }}
        onChange={onChange}
        onSave={vi.fn()}
        onDiscard={vi.fn()}
      />,
    );
    const frame = () => stripAnsi(view.lastFrame() ?? '');
    const press = async (key: string) => {
      view.stdin.write(key);
      await settle();
    };

    await settle();
    await press('\r');
    expect(frame()).toContain('Slot description');
    expect(frame()).toContain('› desc:');
    expect(frame()).not.toContain('Property description');
    expect(frame()).not.toContain('type:');
    expect(frame()).not.toContain('default:');

    await press('\x1b[B');
    expect(frame()).toContain('› req:');
    await press('\x1b[B');
    expect(frame()).toContain('› allowed:');
    expect(frame()).toContain('Button');

    await press('\r');
    await press('r');
    const updated = JSON.parse(onChange.mock.lastCall![0]);
    expect(updated.$slots.children.$allowedComponents).toBeUndefined();
    expect(updated.$properties.title).toEqual(JSON.parse(value).$properties.title);

    await press('\r');
    await press('\x1b[B');
    expect(frame()).toContain('Slot description');
    expect(frame()).toContain('› desc:');
    await press('\x1b[B');
    expect(frame()).toContain('› req:');
  });

  it('hides the default of a content property and drops it on save', async () => {
    const onChange = vi.fn();
    const content = JSON.stringify({
      $type: 'component',
      $properties: { title: { $type: 'string', $category: 'content', $default: 'Hello' } },
    });
    const view = render(
      <FieldEditor
        value={content}
        width={80}
        height={18}
        fixedHeight
        initialFocusTarget={{ kind: 'prop', name: 'title' }}
        onChange={onChange}
        onSave={vi.fn()}
        onDiscard={vi.fn()}
      />,
    );
    const press = async (key: string) => {
      view.stdin.write(key);
      await settle();
    };

    await settle();
    await press('\r');
    expect(stripAnsi(view.lastFrame() ?? '')).not.toContain('default:');
    await press('\x1b[B');
    await press('\r');
    await press(' ');
    const saved = JSON.parse(onChange.mock.calls.at(-1)?.[0] ?? '{}');
    expect(saved.$properties.title).toEqual({ $type: 'string', $category: 'content', $required: true });
  });

  it('keeps finite number choices it cannot edit when another field changes', async () => {
    const onChange = vi.fn();
    const numeric = JSON.stringify({
      $type: 'component',
      $properties: { size: { $type: 'number', $category: 'design', $values: [1, 2, 3] } },
    });
    const view = render(
      <FieldEditor
        value={numeric}
        width={80}
        height={18}
        fixedHeight
        initialFocusTarget={{ kind: 'prop', name: 'size' }}
        onChange={onChange}
        onSave={vi.fn()}
        onDiscard={vi.fn()}
      />,
    );
    const press = async (key: string) => {
      view.stdin.write(key);
      await settle();
    };

    await settle();
    await press('\r');
    await press('\x1b[B');
    await press('\r');
    await press(' ');
    const saved = JSON.parse(onChange.mock.calls.at(-1)?.[0] ?? '{}');
    expect(saved.$properties.size).toMatchObject({ $type: 'number', $required: true, $values: [1, 2, 3] });
  });

  const renderProp = (definition: object) => {
    const onChange = vi.fn();
    const view = render(
      <FieldEditor
        value={JSON.stringify({ $type: 'component', $properties: { image: definition } })}
        width={80}
        height={18}
        fixedHeight
        initialFocusTarget={{ kind: 'prop', name: 'image' }}
        onChange={onChange}
        onSave={vi.fn()}
        onDiscard={vi.fn()}
      />,
    );
    const press = async (key: string) => {
      view.stdin.write(key);
      await settle();
    };
    const saved = () => JSON.parse(onChange.mock.calls.at(-1)?.[0] ?? '{}').$properties.image;
    const frame = () => stripAnsi(view.lastFrame() ?? '');
    return { press, saved, frame };
  };

  it('keeps the fields of a record property when another field changes', async () => {
    const fields = { url: { $type: 'string', $required: true }, alt: { $type: 'string', $required: true } };
    const { press, saved } = renderProp({ $type: 'record', $category: 'content', $fields: fields });

    await settle();
    await press('\r');
    await press('\x1b[B');
    await press('\r');
    await press(' ');
    expect(saved()).toEqual({ $type: 'record', $category: 'content', $required: true, $fields: fields });
  });

  it('shows and edits the fields of a record property', async () => {
    const fields = { url: { $type: 'string', $required: true }, alt: { $type: 'string' } };
    const { press, saved, frame } = renderProp({ $type: 'record', $category: 'content', $fields: fields });

    await settle();
    expect(frame()).toContain('url: string · required');
    expect(frame()).toContain('alt: string');

    await press('\r');
    for (let i = 0; i < 3; i++) await press('\x1b[B');
    expect(frame()).toContain('› fields:');
    await press('\r');
    await press('\x1b[B');
    await press(' ');
    await press('\x1b[C');
    await press('a');
    for (const ch of 'caption') await press(ch);
    await press('\r');
    await press('\x1b[A');
    await press('\x1b[A');
    await press('r');
    expect(saved().$fields).toEqual({ alt: { $type: 'boolean', $required: true }, caption: { $type: 'string' } });

    await press('e');
    for (let i = 0; i < 3; i++) await press('\x7f');
    for (const ch of 'label') await press(ch);
    await press('\r');
    expect(Object.keys(saved().$fields)).toEqual(['label', 'caption']);

    await press('r');
    await press('r');
    expect(frame()).toContain('A record needs at least one field.');
    expect(Object.keys(saved().$fields)).toEqual(['caption']);
  });

  it('edits the item fields of an array of records', async () => {
    const items = { $type: 'record', $fields: { label: { $type: 'string' } } };
    const { press, saved } = renderProp({ $type: 'array', $category: 'content', $items: items });

    await settle();
    await press('\r');
    for (let i = 0; i < 3; i++) await press('\x1b[B');
    await press('\r');
    await press(' ');
    expect(saved().$items).toEqual({ $type: 'record', $fields: { label: { $type: 'string', $required: true } } });
  });

  it('offers only types the target platform has when cycling the type', async () => {
    const { press, saved } = renderProp({ $type: 'string', $category: 'content' });

    await settle();
    await press('\r');
    await press('\x1b[B');
    await press('\x1b[B');
    await press('\r');
    const types: string[] = [];
    for (let i = 0; i < 5; i++) {
      await press('\x1b[C');
      types.push(saved().$type);
    }
    expect(types).toEqual(['richtext', 'number', 'token', 'boolean', 'string']);
  });
});
