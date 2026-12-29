import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { CameraTag, LastActivityCell, ParCoverage } from '../room-cells';

describe('room overview cells', () => {
  it('marks partial par coverage as an amber setup state', () => {
    const { container } = render(<ParCoverage set={2} total={4} />);
    expect(screen.getByText('2/4')).toBeInTheDocument();
    expect(container.querySelector('.loc-par')).toHaveClass('is-partial');
  });

  it('shows camera state together with its latest heartbeat', () => {
    render(<CameraTag live lastSeenAt={new Date(Date.now() - 60_000).toISOString()} />);
    expect(screen.getByText(/Live ·/)).toBeInTheDocument();
  });

  it('says a retired camera is retired instead of "No camera", and sends managers to remove it', () => {
    // The Cameras page lists the same camera as Retired in this room,
    // so "No camera" with a setup link would contradict it.
    const { rerender } = render(
      <CameraTag
        live={false}
        lastSeenAt={null}
        retired
        canManage
        roomName="Pantry"
        setupHref="/camera/connect?room=room-1&roomName=Pantry"
      />,
    );
    expect(
      screen.getByRole('link', {
        name: 'Camera retired in Pantry — remove it on the Cameras page',
      }),
    ).toHaveAttribute('href', '/camera');
    expect(screen.queryByText('No camera')).not.toBeInTheDocument();

    rerender(<CameraTag live={false} lastSeenAt={null} retired roomName="Pantry" />);
    expect(screen.getByText('Camera retired')).toBeInTheDocument();
    expect(screen.queryByRole('link')).not.toBeInTheDocument();
  });
});

describe('<LastActivityCell>', () => {
  it('names the person instead of printing their email down every row', () => {
    render(
      <LastActivityCell
        activity={{ actorName: 'casey@procuremateai.com', at: new Date().toISOString() }}
      />,
    );
    expect(screen.getByText('Casey')).toBeInTheDocument();
    expect(screen.queryByText(/@procuremateai\.com/)).not.toBeInTheDocument();
  });

  it('leaves a real name alone', () => {
    render(
      <LastActivityCell activity={{ actorName: 'Alex Stone', at: new Date().toISOString() }} />,
    );
    expect(screen.getByText('Alex Stone')).toBeInTheDocument();
  });
});

describe('<ParCoverage>', () => {
  it('carries the item count as its denominator, so no second column prints it', () => {
    const { container } = render(<ParCoverage set={0} total={9} />);
    expect(screen.getByText('0/9')).toBeInTheDocument();
    expect(container.firstElementChild).toHaveAttribute(
      'title',
      '0 of 9 items have a target level set',
    );
  });

  it('says "item has" for a room holding one thing', () => {
    const { container } = render(<ParCoverage set={1} total={1} />);
    expect(container.firstElementChild).toHaveAttribute(
      'title',
      '1 of 1 item has a target level set',
    );
  });
});
