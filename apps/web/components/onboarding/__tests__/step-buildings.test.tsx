import { describe, it, expect, vi } from 'vitest';
import { useState } from 'react';
import { render, screen, fireEvent } from '@testing-library/react';
import { StepBuildings, type BuildingRow } from '../step-buildings';

function setup(buildings: BuildingRow[] = [{ id: 'b1', name: 'Main building' }]) {
  const onChange = vi.fn();
  const onContinue = vi.fn();
  render(
    <StepBuildings
      buildings={buildings}
      onChange={onChange}
      onBack={vi.fn()}
      onContinue={onContinue}
    />,
  );
  return { onChange, onContinue };
}

/** A controlled harness, so adding and typing behave as they do in the router. */
function Harness({ initial, onContinue }: { initial: BuildingRow[]; onContinue: () => void }) {
  const [buildings, setBuildings] = useState(initial);
  return (
    <StepBuildings
      buildings={buildings}
      onChange={setBuildings}
      onBack={vi.fn()}
      onContinue={onContinue}
    />
  );
}

describe('StepBuildings', () => {
  it('prefills one building so a single-site business can continue immediately', () => {
    const { onContinue } = setup();
    expect(screen.getByDisplayValue('Main building')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /continue/i }));
    expect(onContinue).toHaveBeenCalled();
  });

  it('adds another building row', () => {
    const { onChange } = setup();
    fireEvent.click(screen.getByRole('button', { name: /add building/i }));
    expect(onChange).toHaveBeenCalledTimes(1);
    const next = onChange.mock.calls[0]?.[0] as BuildingRow[];
    expect(next).toHaveLength(2);
    expect(next[0]).toEqual({ id: 'b1', name: 'Main building' });
    expect(next[1]?.name).toBe('');
    expect(typeof next[1]?.id).toBe('string');
    expect(next[1]?.id).not.toBe('b1');
  });

  it('shows no red error when an empty building row is added', () => {
    render(<Harness initial={[{ id: 'b1', name: 'Main building' }]} onContinue={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: /add building/i }));
    expect(screen.getAllByLabelText(/building \d name/i)).toHaveLength(2);
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /continue/i })).toBeEnabled();
  });

  it('reveals a blank name only when Continue is tried, and focuses that row', () => {
    const onContinue = vi.fn();
    render(
      <Harness
        initial={[
          { id: 'b1', name: 'Main building' },
          { id: 'b2', name: '   ' },
        ]}
        onContinue={onContinue}
      />,
    );
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();

    const continueButton = screen.getByRole('button', { name: /continue/i });
    fireEvent.click(continueButton);

    expect(onContinue).not.toHaveBeenCalled();
    const alert = screen.getByRole('alert');
    expect(alert).toHaveTextContent(/name before continuing/i);
    expect(continueButton).toHaveAttribute('aria-describedby', alert.id);
    expect(screen.getByLabelText('Building 2 name')).toHaveFocus();
  });

  it('shows a duplicate name once the edited field loses focus', () => {
    render(
      <Harness
        initial={[
          { id: 'b1', name: 'Warehouse' },
          { id: 'b2', name: '' },
        ]}
        onContinue={vi.fn()}
      />,
    );
    const second = screen.getByLabelText('Building 2 name');
    fireEvent.change(second, { target: { value: 'warehouse' } });
    // Still typing: nothing red yet.
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();

    fireEvent.blur(second);
    expect(screen.getByRole('alert')).toHaveTextContent(/already/i);
  });

  it('blocks continue on duplicate names regardless of case', () => {
    const onContinue = vi.fn();
    render(
      <Harness
        initial={[
          { id: 'b1', name: 'Warehouse' },
          { id: 'b2', name: 'warehouse' },
        ]}
        onContinue={onContinue}
      />,
    );
    const continueButton = screen.getByRole('button', { name: /continue/i });
    fireEvent.click(continueButton);
    expect(onContinue).not.toHaveBeenCalled();
    expect(screen.getByRole('alert')).toHaveTextContent(/already/i);
    expect(continueButton).toHaveAttribute('aria-describedby', screen.getByRole('alert').id);
  });

  it('a blank row left untouched never shows red once it is removed', () => {
    const onContinue = vi.fn();
    render(<Harness initial={[{ id: 'b1', name: 'Main building' }]} onContinue={onContinue} />);
    fireEvent.click(screen.getByRole('button', { name: /add building/i }));
    fireEvent.click(screen.getByRole('button', { name: /remove building 2/i }));
    fireEvent.click(screen.getByRole('button', { name: /continue/i }));
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(onContinue).toHaveBeenCalledTimes(1);
  });

  it('explains buildings, rooms and second sites in plain words', () => {
    setup();
    expect(screen.getByText(/a building is one structure/i)).toBeInTheDocument();
    expect(screen.getByText(/name its buildings by site/i)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /email us/i }).getAttribute('href')).toMatch(
      /^mailto:support@procuremateai\.com/,
    );
  });

  it('removes a building row', () => {
    const { onChange } = setup([
      { id: 'b1', name: 'Main building' },
      { id: 'b2', name: 'Warehouse' },
    ]);
    fireEvent.click(screen.getAllByRole('button', { name: /remove/i })[1]!);
    expect(onChange).toHaveBeenCalledWith([{ id: 'b1', name: 'Main building' }]);
  });
});
