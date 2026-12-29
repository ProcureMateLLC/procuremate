export function expectedQuantityLabel(quantity: number | null): string {
  return quantity === null ? 'Expected quantity not recorded' : `${quantity} expected`;
}

export function stockQuantityLabel(quantity: number): string {
  return `${quantity} in Receiving`;
}
