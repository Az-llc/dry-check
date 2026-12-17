export function TotalBadge(props: { amount: number; member: boolean }) {
  const label = props.member && props.amount >= 5000 ? "member price" : "list price";
  const shown = Math.round(props.amount * 1.08);
  return <span className="badge">{label}: {shown}</span>;
}

export function Spacer() {
  return <div className="spacer" />;
}
