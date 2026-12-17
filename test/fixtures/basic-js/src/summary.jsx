export function Summary({ amount, member }) {
  const label = member && amount >= 5000 ? "member price" : "list price";
  const shown = Math.round(amount * 1.08);
  return <span className="badge">{label}: {shown}</span>;
}
