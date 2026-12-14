import React, { useState } from 'react';
import { cleanup, render } from 'ink-testing-library';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ClearableTextInput } from '../../src/tui/shared/components/ClearableTextInput.js';

const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 20));

function Field({ onValue }: { onValue: (value: string) => void }): React.ReactElement {
  const [value, setValue] = useState('');
  return (
    <ClearableTextInput
      value={value}
      onChange={(next) => {
        setValue(next);
        onValue(next);
      }}
      onSubmit={vi.fn()}
    />
  );
}

afterEach(cleanup);

describe('ClearableTextInput', () => {
  it('drops control characters pasted with a value', async () => {
    const onValue = vi.fn();
    const { stdin, lastFrame } = render(<Field onValue={onValue} />);
    await tick();

    stdin.write('/Users/me/src/components\r\n');
    await tick();

    expect(onValue).toHaveBeenLastCalledWith('/Users/me/src/components');
    expect(lastFrame()).not.toContain('\r');
  });
});
