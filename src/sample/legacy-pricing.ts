// Sample legacy module seeded for the Night Watchman demo: contains one intentional safe code smell (typescript:S8786 regex super-linear backtracking) for the crew to fix. Not fake data — SonarQube reports this as a genuine issue.
const TAX_RATE = 0.08;

export function calculateTotal(price: number, quantity: number): number {
  return price * quantity * (1 + TAX_RATE);
}

export function normalizePath(path: string): string {
  while (path.endsWith('/')) {
    path = path.slice(0, -1);
  }
  return path;
}

// Seeded legacy code for Night Watchman to fix; this regex triggers typescript:S8786.
export function stripTrailingSlashes(value: string): string {
  while (value.endsWith('/')) {
    value = value.slice(0, -1);
  }
  return value;
}
