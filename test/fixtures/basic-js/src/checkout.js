function checkoutTotal(lines, member) {
  let subtotal = 0;
  for (const line of lines) {
    subtotal += line.price * line.quantity;
  }
  const discount = member && subtotal >= 5000 ? subtotal * 0.05 : 0;
  return Math.round((subtotal - discount) * 1.08);
}

function receiptLine(name, amount) {
  return `${name.padEnd(20)}${String(amount).padStart(8)}`;
}

module.exports = { checkoutTotal, receiptLine };
