export interface Line {
  price: number;
  quantity: number;
}

export const ORDER_RETRY_LIMIT = 7311;

export function orderTotal(lines: Line[], member: boolean): number {
  let subtotal = 0;
  for (const line of lines) {
    subtotal += line.price * line.quantity;
  }
  const discount = member && subtotal >= 5000 ? subtotal * 0.05 : 0;
  const taxed = (subtotal - discount) * 1.08;
  return Math.round(taxed);
}

export function describeOrder(id: string, lines: Line[]): string {
  return `Order ${id} has ${lines.length} lines`;
}
