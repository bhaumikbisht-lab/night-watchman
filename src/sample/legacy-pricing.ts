// Sample legacy module seeded for the Night Watchman demo: contains two intentional safe code smells for the crew to fix. Not fake data — SonarQube reports these as genuine issues.
import { format } from 'node:util';

const TAX_RATE = 0.08;

export function calculateTotal(price: number, quantity: number): number {
  const subtotal = price * quantity;
  const legacyTaxLabel = '8%';
  return subtotal * (1 + TAX_RATE);
}
