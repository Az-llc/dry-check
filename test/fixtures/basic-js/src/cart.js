function cartTotal(lines, member) {
  let subtotal = 0;
  for (const line of lines) {
    subtotal += line.price * line.quantity;
  }
  const discount = member && subtotal >= 5000 ? subtotal * 0.05 : 0;
  return Math.round((subtotal - discount) * 1.08);
}

module.exports = { cartTotal };
