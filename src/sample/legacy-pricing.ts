// Sample legacy module seeded for the Night Watchman demo: contains two intentional safe code smells (typescript:S3863 duplicate import and typescript:S1854 useless assignment) for the crew to fix. Not fake data — SonarQube reports these as genuine issues.
import { format } from 'node:util';
import { format as duplicateFormat } from 'node:util';

const TAX_RATE = 0.08;

export function calculateTotal(price: number, quantity: number): number {
  let subtotal = price * quantity;
  subtotal = subtotal * (1 + TAX_RATE);
  return subtotal;
}

export function formatTotal(total: number): ReturnType<typeof duplicateFormat> {
  return format('$%d', total);
}
