import {
  pipelineBankEnabled,
  pipelineFilterOptions,
  pipelineQuestionSlice,
  pipelineTopicGroups,
  type BankFilters,
} from './pipelineBank';

/**
 * The shared question bank, merged into the per-institute question endpoints
 * for the pickers that ask for it with `withShared=1`.
 *
 * ── Why (owner's decision, 2026-11-23) ──────────────────────────────────────
 * On the platform web dashboard institutes keep authoring their own questions
 * (add/edit, Smart Import, the AI generator, bulk imports), and every PICKER —
 * the exam builders, the question bank picker, quick create, paper creation,
 * public tests — lists the shared question pipeline bank as well, so both what
 * an institute wrote and the shared bank can go into its papers. Management
 * screens do not send the flag: they keep showing only the institute's own,
 * editable questions. Nothing here writes; the shared bank is read-only.
 *
 * ── Shape ────────────────────────────────────────────────────────────────────
 * The institute's own questions first, then the shared bank (book order).
 * Shared items carry `questionBank: 'pipeline'`, the bank's normalised types
 * (mcq, multi_select, integer, short, long) and their diagrams. A failure in
 * the shared bank is logged and the institute's own result is returned as is.
 */

type Query = Record<string, unknown>;

const str = (v: unknown) => (typeof v === 'string' ? v.trim() : '');

/** Did this request ask for the shared bank, and is it available here? */
export function wantsSharedBank(query: Query | undefined): boolean {
  const v = str(query?.withShared).toLowerCase();
  return (v === '1' || v === 'true') && pipelineBankEnabled();
}

/**
 * The older endpoints' query as shared-bank filters, or null when it narrows
 * on something only an institute's own bank has (its section labels, its
 * import source, "has explanation", "no correct answer") — the shared bank then
 * adds nothing rather than ignoring the filter.
 */
export function sharedFiltersFrom(query: Query): BankFilters | null {
  if (str(query.section) || str(query.source) || str(query.hasExplanation) || str(query.hasCorrectAnswer) === 'no') {
    return null;
  }
  const subjects = str(query.subject)
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const chapter = str(query.chapter);
  const hasImage = str(query.hasImage);
  return {
    subjects,
    chapters: chapter ? [chapter] : [],
    topic: str(query.topic),
    board: str(query.board),
    type: str(query.type).toLowerCase(),
    difficulty: str(query.difficulty).toLowerCase(),
    isPYQ: str(query.isPYQ) === 'true',
    pyqYear: str(query.pyqYear),
    pyqExam: str(query.pyqExam),
    hasDiagram: hasImage === 'yes' || hasImage === 'no' ? hasImage : '',
    q: str(query.query) || str(query.q),
  };
}

function warn(where: string, err: unknown) {
  console.warn(`[question-bank] shared bank skipped in ${where}:`, (err as Error)?.message || err);
}

/** Most a "fetch everything" request takes from the shared bank (diagrams included). */
const ALL_CAP = 1000;

/**
 * One page of the institute's own questions, followed by the shared bank.
 * `own.limit <= 0` means "everything" (the paper flow's chapter-scoped read).
 * Returns the merged items and the combined total.
 */
export async function withSharedPage(
  classLevel: unknown,
  query: Query,
  own: { items: any[]; total: number; skip: number; limit: number },
): Promise<{ items: any[]; total: number }> {
  const filters = sharedFiltersFrom(query);
  if (!filters) return { items: own.items, total: own.total };
  try {
    if (own.limit <= 0) {
      const shared = await pipelineQuestionSlice(classLevel, filters, 0, ALL_CAP);
      return { items: [...own.items, ...shared.questions], total: own.total + shared.total };
    }
    const room = Math.max(0, own.limit - own.items.length);
    const sharedSkip = Math.max(0, own.skip - own.total);
    const shared = await pipelineQuestionSlice(classLevel, filters, sharedSkip, room);
    return { items: [...own.items, ...shared.questions], total: own.total + shared.total };
  } catch (err) {
    warn('a question list', err);
    return { items: own.items, total: own.total };
  }
}

const union = (a: unknown[] | undefined, b: unknown[]) => {
  const out = [...(a || [])];
  const seen = new Set(out.map((v) => String(v).toLowerCase()));
  for (const v of b) {
    const key = String(v).toLowerCase();
    if (v === '' || v === null || v === undefined || seen.has(key)) continue;
    seen.add(key);
    out.push(v);
  }
  return out;
};

/**
 * The dropdown lists of `/ai/questions/class/:class/filters` with the shared
 * bank's values added (subject/board scoping as the request asked).
 */
export async function withSharedFilters(
  classLevel: unknown,
  query: Query,
  own: Record<string, unknown[]>,
): Promise<Record<string, unknown[]>> {
  try {
    const filters = sharedFiltersFrom(query);
    if (!filters) return own;
    const shared = await pipelineFilterOptions(classLevel, { subjects: filters.subjects, board: filters.board });
    const values = (rows: Array<{ value: string }>) => rows.map((r) => r.value);
    return {
      ...own,
      subjects: union(own.subjects, values(shared.subjects)),
      chapters: union(own.chapters, values(shared.chapters)),
      topics: union(own.topics, values(shared.topics)),
      boards: union(own.boards, values(shared.boards)),
      types: union(own.types, values(shared.types)),
      pyqYears: union(own.pyqYears, shared.pyqYears.map((r) => Number(r.value))),
      pyqExams: union(own.pyqExams, values(shared.pyqExams)),
    };
  } catch (err) {
    warn('question filters', err);
    return own;
  }
}

/** `/exams/questions/chapters`: the institute's chapters, then the shared bank's (counts summed by name). */
export async function withSharedChapters(
  classLevel: unknown,
  query: Query,
  own: Array<{ chapter: string; count: number }>,
): Promise<Array<{ chapter: string; count: number }>> {
  try {
    const filters = sharedFiltersFrom(query);
    if (!filters) return own;
    const shared = await pipelineFilterOptions(classLevel, { subjects: filters.subjects, board: filters.board });
    const out = own.map((c) => ({ ...c }));
    const byName = new Map(out.map((c) => [String(c.chapter).toLowerCase(), c]));
    for (const c of shared.chapters) {
      const hit = byName.get(c.value.toLowerCase());
      if (hit) hit.count += c.count;
      else {
        const row = { chapter: c.value, count: c.count };
        out.push(row);
        byName.set(c.value.toLowerCase(), row);
      }
    }
    return out;
  } catch (err) {
    warn('chapters', err);
    return own;
  }
}

/** `/exams/questions/topics`: the institute's topic groups, then the shared bank's. */
export async function withSharedTopics(
  classLevel: unknown,
  query: Query,
  own: Array<{ subject?: string; topic?: string; chapter?: string; board?: string; count: number }>,
) {
  try {
    const filters = sharedFiltersFrom(query);
    if (!filters) return own;
    const shared = await pipelineTopicGroups(classLevel, { subjects: filters.subjects, board: filters.board });
    return [...own, ...shared];
  } catch (err) {
    warn('topics', err);
    return own;
  }
}
