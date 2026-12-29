import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { StepRooms } from '../step-rooms';

const suggestions = ['Central supply', 'Medication room'];
const buildings = [
  { id: 'b1', name: 'Main building' },
  { id: 'b2', name: 'Warehouse' },
];

function renderRooms(
  overrides: Partial<React.ComponentProps<typeof StepRooms>> = {},
): React.ComponentProps<typeof StepRooms> {
  const props: React.ComponentProps<typeof StepRooms> = {
    buildings,
    roomsByBuilding: { b1: ['Central supply'], b2: [] },
    suggestions,
    areaNoun: 'supply area',
    defaultArea: 'Main supply area',
    multiple: true,
    onToggle: vi.fn(),
    onAddCustom: vi.fn(),
    onBack: vi.fn(),
    onContinue: vi.fn(),
    ...overrides,
  };
  render(<StepRooms {...props} />);
  return props;
}

describe('StepRooms', () => {
  it('lets a building with no rooms continue, naming the default area it will get', () => {
    const props = renderRooms();
    const continueButton = screen.getByRole('button', { name: /continue/i });
    expect(continueButton).toBeEnabled();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();

    const note = screen.getByText(/we’ll add “main supply area” to warehouse/i);
    expect(note).toHaveAttribute('role', 'status');
    expect(note).not.toHaveClass('text-destructive');
    expect(screen.queryByText(/main building/i, { selector: '[role=status]' })).toBeNull();

    fireEvent.click(continueButton);
    expect(props.onContinue).toHaveBeenCalledTimes(1);
  });

  it('hands a name typed but never added to Continue, and says so first', () => {
    const props = renderRooms();
    fireEvent.change(screen.getByRole('textbox', { name: /add a supply area to warehouse/i }), {
      target: { value: 'Bulk storage' },
    });
    expect(
      screen.getByText('We’ll add “Bulk storage” to Warehouse when you continue.'),
    ).toBeInTheDocument();
    expect(screen.queryByText(/main supply area/i)).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /continue/i }));
    expect(props.onContinue).toHaveBeenCalledWith({ b2: 'Bulk storage' });
  });

  it('says a typed name will replace the picked first area', () => {
    renderRooms({
      multiple: false,
      buildings: [buildings[0]!],
      roomsByBuilding: { b1: ['Central supply'] },
    });
    fireEvent.change(screen.getByRole('textbox', { name: /add a supply area to main building/i }), {
      target: { value: 'Clean utility' },
    });
    expect(
      screen.getByText('We’ll use “Clean utility” instead when you continue.'),
    ).toBeInTheDocument();
  });

  it('shows no default-area note once every building has a room', () => {
    renderRooms({ roomsByBuilding: { b1: ['Central supply'], b2: ['Bulk storage'] } });
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /continue/i })).toBeEnabled();
  });

  it('words the step with the business’s own area noun', () => {
    renderRooms({ multiple: false, buildings: [buildings[0]!], roomsByBuilding: {} });
    expect(screen.getByText(/pick your first supply area/i)).toBeInTheDocument();
    expect(
      screen.getByRole('textbox', { name: /add a supply area to main building/i }),
    ).toBeTruthy();
  });

  it('toggles a suggested room for the right building', () => {
    const props = renderRooms({ buildings: [buildings[0]!], roomsByBuilding: { b1: [] } });
    fireEvent.click(screen.getByRole('button', { name: /medication room/i }));
    expect(props.onToggle).toHaveBeenCalledWith('b1', 'Medication room');
  });

  it('holds Continue while the workspace is being created', () => {
    const props = renderRooms({ busy: true });
    const continueButton = screen.getByRole('button', { name: /creating your workspace/i });
    expect(continueButton).toHaveAttribute('aria-disabled', 'true');
    fireEvent.click(continueButton);
    expect(props.onContinue).not.toHaveBeenCalled();
  });
});
