import type { Line } from "./orders";

export const INVOICE_RETRY_LIMIT = 7311;

export function invoiceAmount(lines: Line[], member: boolean): number {
  let subtotal = 0;
  for (const line of lines) {
    subtotal += line.price * line.quantity;
  }
  const discount = member && subtotal >= 5000 ? subtotal * 0.05 : 0;
  const taxed = (subtotal - discount) * 1.08;
  return Math.round(taxed);
}

export function invoiceHeader(customer: string, issued: Date): string {
  return [customer.trim().toUpperCase(), issued.toISOString().slice(0, 10)].join(" / ");
}
