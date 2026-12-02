/**
 * Which child an enquiry is about — pure, no database.
 *
 * A lead is ONE CHILD of a family: the parent's phone number plus the child's
 * name. Brothers and sisters enquiring on the same number are separate leads,
 * each handled on its own; the same child enquiring again (a second form, an
 * AGAT registration, a walk-in) lands on their existing lead.
 *
 * Names are typed by parents and staff, so the match forgives what does not
 * make a different child: case, spacing, punctuation, accents, and a surname
 * added or left out ("Aarav" / "Aarav Shah" / "AARAV  SHAH."). Siblings differ
 * in their first name, so a different first name is always a different child.
 *
 * Used by leadService (every channel) and scripts/migrate-lead-identity.ts.
 */

/** "  Aarav  Shah. " → "aarav shah" — the stored per-child key. */
export function studentKeyOf(name: unknown): string {
  return String(name ?? '')
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
    .replace(/\s+/g, ' ')
    .slice(0, 120);
}

/**
 * The same child? Equal keys, or the same first name where one name is the
 * other with more words ("aarav" ⊂ "aarav shah", "aarav shah" ⊂ "aarav kumar
 * shah"). "Aarav Shah" and "Aarav Patel" are different children.
 */
export function sameChild(a: unknown, b: unknown): boolean {
  const x = studentKeyOf(a);
  const y = studentKeyOf(b);
  if (!x || !y) return false;
  if (x === y) return true;
  const xs = x.split(' ');
  const ys = y.split(' ');
  if (xs[0] !== ys[0]) return false;
  const [short, long] = xs.length <= ys.length ? [xs, ys] : [ys, xs];
  return short.every((word) => long.includes(word));
}

export interface ChildCandidate {
  studentKey?: string | null;
  student?: { name?: string } | null;
}

/**
 * The lead (among those on one phone number) that is this child, or null.
 * An exact key wins; otherwise the forgiving name match. Leads made before
 * per-child identity have no `studentKey` and are matched by their name.
 * Candidates should be ordered most recently updated first.
 */
export function pickChildLead<T extends ChildCandidate>(candidates: T[], studentName: string): T | null {
  const key = studentKeyOf(studentName);
  if (!key) return null;
  return (
    candidates.find((lead) => (lead.studentKey || studentKeyOf(lead.student?.name)) === key) ||
    candidates.find((lead) => sameChild(lead.student?.name, studentName) || (lead.studentKey ? sameChild(lead.studentKey, studentName) : false)) ||
    null
  );
}

/**
 * Before scripts/migrate-lead-identity.ts has run, the database still holds
 * the old one-lead-per-phone unique index, so a sibling cannot be inserted.
 * Recognise that error so callers can fall back to a note instead of
 * overwriting the other child.
 */
export function isLegacyFamilyIndexError(err: unknown): boolean {
  const e = err as { code?: number; keyPattern?: Record<string, unknown>; message?: string };
  if (e?.code !== 11000) return false;
  if (e.keyPattern) return 'phoneNormalized' in e.keyPattern && !('studentKey' in e.keyPattern);
  return /phoneNormalized/.test(String(e.message || '')) && !/studentKey/.test(String(e.message || ''));
}
