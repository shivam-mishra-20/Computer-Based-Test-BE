import { randomInt } from 'crypto';

/**
 * Scholarship / AGAT papers and the bank they draw from.
 *
 * A paper (`scholarshiptests`) and each attempt on it (`scholarshipattempts`)
 * carry `questionSource`. Absent — every record made before the pipeline bank
 * existed — means the main database's `class_N` bank filtered to the
 * Scholarship/AGTS board, exactly as before. 'pipeline' means the question
 * pipeline bank (see pipelineBank.ts). The attempt keeps its own copy because
 * its question ids only resolve in the bank they were drawn from.
 */

export type QuestionSource = 'legacy' | 'pipeline';

export function questionSourceOf(record: { questionSource?: unknown } | null | undefined): QuestionSource {
  return record?.questionSource === 'pipeline' ? 'pipeline' : 'legacy';
}

/** Parse a client-sent source; anything unrecognised is null (caller decides the default). */
export function parseQuestionSource(value: unknown): QuestionSource | null {
  const v = String(value ?? '').trim().toLowerCase();
  if (v === 'pipeline') return 'pipeline';
  if (v === 'legacy') return 'legacy';
  return null;
}

/**
 * The pipeline-bank subjects a paper subject draws on. Paper subjects are the
 * builder's four (Math, Science, English, History); the bank names them as the
 * books do ("Maths", "Social Science", and Physics/Chemistry/Biology from
 * Class 11).
 */
export function pipelineSubjectPool(subject: string, classLevel: number): string[] {
  switch (subject) {
    case 'Math':
      return ['Maths', 'Mathematics', 'Math'];
    case 'Science':
      return classLevel >= 11 ? ['Physics', 'Chemistry', 'Biology', 'Science'] : ['Science'];
    case 'English':
      return ['English'];
    case 'History':
      return ['Social Science', 'History'];
    default:
      return [subject];
  }
}

type Rand = (exclusiveMax: number) => number;
const cryptoRand: Rand = (n) => randomInt(0, n);

function shuffle<T>(arr: T[], rand: Rand): T[] {
  for (let i = arr.length - 1; i > 0; i--) {
    const j = rand(i + 1);
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

/**
 * Pick `count` questions spread across chapters.
 *
 * Questions are grouped by subject+chapter; each group is shuffled and the
 * groups are taken round-robin in a shuffled order — one question from every
 * chapter before any chapter gives a second. A paper therefore covers as much
 * of the syllabus as its length allows, and two candidates get different
 * papers. O(n) over the candidate list (ids and labels only, no text).
 *
 * Ids in `used` (already on the paper for another subject) and duplicate ids
 * are skipped. Returns fewer than `count` only when the pool is too small.
 */
export function stratifiedPick<T extends { _id?: unknown; subject?: string; chapter?: string }>(
  docs: T[],
  count: number,
  used: Set<string> = new Set(),
  rand: Rand = cryptoRand,
): T[] {
  const groups = new Map<string, T[]>();
  const seen = new Set<string>();
  for (const doc of docs || []) {
    const id = doc?._id != null ? String(doc._id) : '';
    if (!id || seen.has(id) || used.has(id)) continue;
    seen.add(id);
    const key = `${doc.subject || ''}::${doc.chapter || ''}`;
    const group = groups.get(key);
    if (group) group.push(doc);
    else groups.set(key, [doc]);
  }
  const buckets = shuffle(
    [...groups.values()].map((g) => shuffle(g, rand)),
    rand,
  );
  const out: T[] = [];
  for (let round = 0; out.length < count; round++) {
    let took = false;
    for (const bucket of buckets) {
      if (out.length >= count) break;
      if (round < bucket.length) {
        out.push(bucket[round]);
        took = true;
      }
    }
    if (!took) break;
  }
  return out;
}
