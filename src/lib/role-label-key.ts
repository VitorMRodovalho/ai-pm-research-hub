/**
 * #1358: the operational role `chapter_liaison` covers two groups, the chapter board and the program focal points.
 * This returns the key a screen DISPLAYS for a person: `chapter_board` for who holds that designation and is not also
 * a focal point, `legal_support` for a guest who is part of the legal support, and the role itself in every other case.
 *
 * It is a label, never a gate: access keeps reading `operational_role`, `designations` and the engagements.
 * Twin of `public.role_label_key` in the database, which the reports group by.
 */
export function roleLabelKey(role: string | null | undefined, designations?: readonly string[] | null): string {
  const r = role || '';
  const d = designations || [];
  if (r === 'guest') return d.includes('legal_support') ? 'legal_support' : r;
  if (r !== 'chapter_liaison') return r;
  return d.includes('chapter_board') && !d.includes('chapter_liaison') ? 'chapter_board' : r;
}
