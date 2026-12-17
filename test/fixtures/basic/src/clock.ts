export function formatDuration(ms: number): string {
  const seconds = Math.floor(ms / 1000);
  const minutes = Math.floor(seconds / 60);
  if (minutes === 0) {
    return `${seconds}s`;
  }
  return `${minutes}m ${seconds % 60}s`;
}

export function isWeekend(day: Date): boolean {
  const d = day.getDay();
  return d === 0 || d === 6;
}
