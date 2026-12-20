// Normalise Nigerian (and international E.164) phone numbers for Paystack DVA
// customer creation.
//
// Mirrored for Deno at supabase/functions/_shared/phone.ts; the two must stay
// identical below their header comments (asserted by src/lib/phone.test.ts).

/**
 * Turn what a parent or school actually types ("0801 234 5678", "+234 0801...",
 * "2348012345678", "8012345678") into a clean E.164 string ("+2348012345678"),
 * or null if it is not a usable phone number.
 */
export const normalizePhone = (raw: unknown): string | null => {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;

  const hasPlus = trimmed.startsWith("+");
  const digits = trimmed.replace(/\D/g, "");
  if (!digits) return null;

  // Nigerian local: 08012345678 -> +2348012345678 (11 digits starting with 0)
  if (!hasPlus && digits.length === 11 && digits.startsWith("0")) {
    return `+234${digits.slice(1)}`;
  }

  // Nigerian local without leading zero: 8012345678 -> +2348012345678
  if (!hasPlus && digits.length === 10 && /^[789]/.test(digits)) {
    return `+234${digits}`;
  }

  // Common typo: +23408012345678 (extra 0 after 234) -> +2348012345678
  if (digits.length === 14 && digits.startsWith("2340")) {
    return `+234${digits.slice(4)}`;
  }

  // Nigerian E.164: 2348012345678 -> +2348012345678
  if (digits.length === 13 && digits.startsWith("234")) {
    return `+${digits}`;
  }

  // Diaspora / international E.164 (only when explicitly prefixed with +)
  if (hasPlus && digits.length >= 10 && digits.length <= 15 && !digits.startsWith("0")) {
    return `+${digits}`;
  }

  return null;
};
