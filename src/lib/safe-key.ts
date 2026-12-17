export function sanitizeKey(key: string, maxLength: number): string {
  let normalized = '';
  let previousWasDash = false;
  for (const character of key.toLowerCase()) {
    const isLowercaseLetter = character >= 'a' && character <= 'z';
    const isDigit = character >= '0' && character <= '9';
    const safeCharacter = isLowercaseLetter || isDigit || character === '-' ? character : '-';
    if (safeCharacter === '-') {
      if (normalized.length === 0 || previousWasDash) continue;
      normalized += '-';
      previousWasDash = true;
    } else {
      normalized += safeCharacter;
      previousWasDash = false;
    }
  }
  if (normalized.endsWith('-')) normalized = normalized.slice(0, -1);
  const truncated = normalized.slice(0, maxLength);
  return truncated.endsWith('-') ? truncated.slice(0, -1) : truncated;
}
