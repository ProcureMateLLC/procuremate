/** Central cache-key vocabulary for client-owned server state. */
export const queryKeys = {
  vendors: (offset: number, limit: number) => ['vendors', { offset, limit }] as const,
  inventoryReview: (itemId: string, index: number) => ['inventory-review', itemId, index] as const,
  inventoryTimeline: (itemId: string) => ['inventory-timeline', itemId] as const,
};
