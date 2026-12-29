'use client';
import { useState } from 'react';
import { SoftRemoveDialog } from './soft-remove-dialog';

export function RemoveButton({
  itemId,
  itemName,
  cascadedRecsCount,
}: {
  itemId: string;
  itemName: string;
  cascadedRecsCount: number;
}) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button
        type="button"
        className="pm-btn"
        onClick={() => setOpen(true)}
        style={{ color: 'var(--pm-err)' }}
      >
        Remove from inventory
      </button>
      {open ? (
        <SoftRemoveDialog
          itemIds={[itemId]}
          itemName={itemName}
          cascadedRecsCount={cascadedRecsCount}
          onClose={() => setOpen(false)}
        />
      ) : null}
    </>
  );
}
