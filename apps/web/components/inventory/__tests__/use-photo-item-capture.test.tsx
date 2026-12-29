import { describe, it, expect, vi } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { usePhotoItemCapture } from '../use-photo-item-capture';
import type { AddInventoryApi, ParsedItem } from '../add-inventory-api';

function fakeApi(
  overrides: Partial<AddInventoryApi> = {},
): Pick<AddInventoryApi, 'photoParse' | 'describeParse' | 'confirmItems'> {
  return {
    photoParse: vi.fn(() => Promise.resolve([] as ParsedItem[])),
    describeParse: vi.fn(() => Promise.resolve([] as ParsedItem[])),
    confirmItems: vi.fn(() => Promise.resolve(undefined)),
    ...overrides,
  };
}

function file(name = 'shelf.png') {
  return new File(['bytes'], name, { type: 'image/png' });
}

const water: ParsedItem = { name: 'Water', quantity: 2, unit: 'case' };
const masks: ParsedItem = { name: 'Masks', quantity: 5, unit: 'box' };

describe('usePhotoItemCapture', () => {
  it('parsePhotos: reads each photo and pools the rows', async () => {
    const photoParse = vi.fn().mockResolvedValueOnce([water]).mockResolvedValueOnce([masks]);
    const { result } = renderHook(() => usePhotoItemCapture(fakeApi({ photoParse })));

    let outcome: { added: number; failed: number } | null = null;
    await act(async () => {
      outcome = await result.current.parsePhotos([file('a.png'), file('b.png')]);
    });

    expect(photoParse).toHaveBeenCalledTimes(2);
    expect(outcome).toEqual({ added: 2, failed: 0 });
    expect(result.current.parsed).toEqual([water, masks]);
    expect(result.current.busy).toBe(false);
    expect(result.current.error).toBeNull();
  });

  it('parsePhotos: keeps rows from photos that read when one fails, and reports the failure count', async () => {
    const photoParse = vi
      .fn()
      .mockResolvedValueOnce([water])
      .mockRejectedValueOnce(new Error('network down'));
    const { result } = renderHook(() => usePhotoItemCapture(fakeApi({ photoParse })));

    let outcome: { added: number; failed: number } | null = null;
    await act(async () => {
      outcome = await result.current.parsePhotos([file('a.png'), file('b.png')]);
    });

    expect(outcome).toEqual({ added: 1, failed: 1 });
    expect(result.current.parsed).toEqual([water]);
    expect(result.current.error).toBeNull(); // a partial read is not a hard error
  });

  it('parsePhotos: surfaces an error and returns null when every photo fails', async () => {
    const photoParse = vi.fn().mockRejectedValue(new Error('image too large'));
    const { result } = renderHook(() => usePhotoItemCapture(fakeApi({ photoParse })));

    let outcome: unknown = 'unset';
    await act(async () => {
      outcome = await result.current.parsePhotos([file()]);
    });

    expect(outcome).toBeNull();
    expect(result.current.parsed).toBeNull();
    expect(result.current.error).toMatch(/image too large/i);
  });

  it('parsePhotos: pools onto rows already parsed (does not replace them)', async () => {
    const photoParse = vi.fn().mockResolvedValueOnce([water]).mockResolvedValueOnce([masks]);
    const { result } = renderHook(() => usePhotoItemCapture(fakeApi({ photoParse })));

    await act(async () => {
      await result.current.parsePhotos([file('a.png')]);
    });
    await act(async () => {
      await result.current.parsePhotos([file('b.png')]);
    });

    expect(result.current.parsed).toEqual([water, masks]);
  });

  it('parseText: parses a freeform description into rows', async () => {
    const describeParse = vi.fn().mockResolvedValue([water]);
    const { result } = renderHook(() => usePhotoItemCapture(fakeApi({ describeParse })));

    let outcome: { added: number; failed: number } | null = null;
    await act(async () => {
      outcome = await result.current.parseText('2 cases of water');
    });

    expect(describeParse).toHaveBeenCalledWith('2 cases of water');
    expect(outcome).toEqual({ added: 1, failed: 0 });
    expect(result.current.parsed).toEqual([water]);
  });

  it('parseText: surfaces an error when nothing was understood', async () => {
    const describeParse = vi.fn().mockResolvedValue([]);
    const { result } = renderHook(() => usePhotoItemCapture(fakeApi({ describeParse })));

    let outcome: unknown = 'unset';
    await act(async () => {
      outcome = await result.current.parseText('uh');
    });

    expect(outcome).toBeNull();
    expect(result.current.error).toMatch(/couldn't make out/i);
  });

  it('parseText: ignores a blank message without calling the API', async () => {
    const describeParse = vi.fn();
    const { result } = renderHook(() => usePhotoItemCapture(fakeApi({ describeParse })));

    await act(async () => {
      await result.current.parseText('   ');
    });

    expect(describeParse).not.toHaveBeenCalled();
  });

  it('commit: saves the parsed rows to the given location and reports how many were saved', async () => {
    const confirmItems = vi.fn().mockResolvedValue(undefined);
    const photoParse = vi.fn().mockResolvedValue([water, masks]);
    const { result } = renderHook(() => usePhotoItemCapture(fakeApi({ photoParse, confirmItems })));

    await act(async () => {
      await result.current.parsePhotos([file()]);
    });

    let saved = -1;
    await act(async () => {
      saved = await result.current.commit('room-1');
    });

    expect(confirmItems).toHaveBeenCalledWith([water, masks], 'room-1');
    expect(saved).toBe(2);
    // The reviewed list is cleared once it's safely saved.
    expect(result.current.parsed).toBeNull();
  });

  it('commit: throws and keeps the rows when there is nothing parsed yet', async () => {
    const confirmItems = vi.fn();
    const { result } = renderHook(() => usePhotoItemCapture(fakeApi({ confirmItems })));

    await expect(result.current.commit('room-1')).rejects.toThrow(/nothing to save/i);
    expect(confirmItems).not.toHaveBeenCalled();
  });

  it('commit: surfaces the server error and keeps the rows for retry', async () => {
    const photoParse = vi.fn().mockResolvedValue([water]);
    const confirmItems = vi.fn().mockRejectedValue(new Error('Could not save items.'));
    const { result } = renderHook(() => usePhotoItemCapture(fakeApi({ photoParse, confirmItems })));

    await act(async () => {
      await result.current.parsePhotos([file()]);
    });

    await act(async () => {
      await expect(result.current.commit('room-1')).rejects.toThrow('Could not save items.');
    });

    expect(result.current.parsed).toEqual([water]);
    expect(result.current.error).toBe('Could not save items.');
  });

  it('commit: saves and clears the reviewed rows without a follow-up fetch', async () => {
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockRejectedValue(new Error('No follow-up expected'));
    const photoParse = vi.fn().mockResolvedValue([water]);
    const confirmItems = vi.fn().mockResolvedValue(undefined);
    const { result } = renderHook(() => usePhotoItemCapture(fakeApi({ photoParse, confirmItems })));
    try {
      await act(async () => {
        await result.current.parsePhotos([file()]);
      });
      await act(async () => {
        await expect(result.current.commit('room-1')).resolves.toBe(1);
      });
      expect(confirmItems).toHaveBeenCalledExactlyOnceWith([water], 'room-1');
      expect(fetchMock).not.toHaveBeenCalled();
      expect(result.current.parsed).toBeNull();
      expect(result.current.error).toBeNull();
      expect(result.current.busy).toBe(false);
    } finally {
      fetchMock.mockRestore();
    }
  });

  it('commit: re-entrancy guard rejects a second commit while one is already in flight', async () => {
    let resolveConfirm: () => void = () => undefined;
    const confirmItems = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveConfirm = resolve;
        }),
    );
    const photoParse = vi.fn().mockResolvedValue([water]);
    const { result } = renderHook(() => usePhotoItemCapture(fakeApi({ photoParse, confirmItems })));

    await act(async () => {
      await result.current.parsePhotos([file()]);
    });

    let firstCommit!: Promise<number>;
    act(() => {
      firstCommit = result.current.commit('room-1');
    });
    expect(result.current.busy).toBe(true);

    await expect(result.current.commit('room-1')).rejects.toThrow(/already saving/i);
    expect(confirmItems).toHaveBeenCalledTimes(1);

    await act(async () => {
      resolveConfirm();
      await firstCommit;
    });
  });
});
