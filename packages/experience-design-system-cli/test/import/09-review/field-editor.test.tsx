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

  it('keeps type and default accessible when editing a property', async () => {
    const view = render(
      <FieldEditor
        value={value}
        width={80}
        height={18}
        fixedHeight
        initialFocusTarget={{ kind: 'prop', name: 'title' }}
        onChange={vi.fn()}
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
    await press('\x1b[B');
    expect(stripAnsi(view.lastFrame() ?? '')).toContain('› type:');
    await press('\x1b[B');
    await press('\x1b[B');
    expect(stripAnsi(view.lastFrame() ?? '')).toContain('› default:');
    expect(stripAnsi(view.lastFrame() ?? '')).not.toContain('Slot description');
  });
  it('preserves content fields that the editor does not change', async () => {
    const onChange = vi.fn();
    const sourceInput = {
      schemaVersion: 1,
      componentId: 'example',
      componentDeclarationId: 'declaration',
      rootSymbolId: 'inputs',
      inputName: 'title',
      inputPath: ['title'],
    };
    const content = JSON.stringify({
      $type: 'component',
      $properties: { title: { $type: 'string', $category: 'content', $default: 'Hello', $sourceInput: sourceInput } },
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
    expect(saved.$properties.title).toEqual({
      $type: 'string',
      $category: 'content',
      $default: 'Hello',
      $sourceInput: sourceInput,
      $required: true,
    });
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

  it('shows an invalid proposed type so the user can repair it', async () => {
    const invalid = JSON.stringify({
      $type: 'component',
      $properties: {
        title: { $type: 'impossible', $category: 'content' },
      },
    });
    const view = render(
      <FieldEditor
        value={invalid}
        width={80}
        height={18}
        fixedHeight
        initialFocusTarget={{ kind: 'prop', name: 'title' }}
        onChange={vi.fn()}
        onSave={vi.fn()}
        onDiscard={vi.fn()}
      />,
    );
    await settle();
    expect(stripAnsi(view.lastFrame() ?? '')).toContain('impossible');
  });
});
