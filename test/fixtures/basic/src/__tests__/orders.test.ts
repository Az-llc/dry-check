import { orderTotal } from "../orders";

export function expectedTotal(lines: { price: number; quantity: number }[], member: boolean): number {
  let subtotal = 0;
  for (const line of lines) {
    subtotal += line.price * line.quantity;
  }
  const discount = member && subtotal >= 5000 ? subtotal * 0.05 : 0;
  const taxed = (subtotal - discount) * 1.08;
  return Math.round(taxed);
}

export const sample = orderTotal([{ price: 100, quantity: 2 }], false) === expectedTotal([{ price: 100, quantity: 2 }], false);
