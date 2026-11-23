import mongoose, { Schema, Types, type Connection, type Model } from 'mongoose';
import { databaseNameOf, serviceRealm } from '../../core/realm/realm';
import { isLegacyDatabase } from '../../core/tenancy/dataSource';

/**
 * The question pipeline bank — `QUESTION_DATABASE_URI` (database
 * `question_pipeline`), one collection per class: `class_7`, `class_8`, …
 *
 * ── What it is ───────────────────────────────────────────────────────────────
 * The institute's curated question bank: NCERT / Exemplar / original questions
 * for the school classes and JEE Advanced PYQs for 11–12, each with full
 * metadata (book, chapter number, book question reference, PYQ year/paper/
 * question number, official answer, answer points). It supersedes the
 * `class_N` collections inside the main database as the place NEW papers draw
 * questions from.
 *
 * ── Rules this module keeps ─────────────────────────────────────────────────
 *  • READ-ONLY. Nothing here inserts, updates or deletes, and the models are
 *    compiled with autoCreate/autoIndex off, so connecting can never create a
 *    collection or build an index in that database. Only read helpers are
 *    exported — never a model.
 *  • Both realms (owner's decision, 2026-11-21): the institute's own system
 *    (/api) and the platform runtime (/platform-api), where EVERY institute on
 *    the platform reads it. It is shared content, not tenant data — no
 *    organization filter applies and no organization can change it. Guarded so
 *    it is never the database a process serves from, and never (on the
 *    platform) the existing system's database.
 *  • Additive. Questions already referenced by exams and attempts keep
 *    resolving from the bank they were picked from; this bank is consulted for
 *    ids those banks do not hold (see utils/questionSource.ts), and by flows
 *    that explicitly choose it (the question-bank API, scholarship/AGAT papers
 *    whose `questionSource` is 'pipeline').
 *
 * ── Shape differences, normalized at this boundary ──────────────────────────
 * The pipeline writes a few values the rest of the system names differently.
 * Every read goes through `normalizePipelineQuestion`, so graders and players
 * see the vocabulary they already understand:
 *  • `short_answer` / `long_answer`  →  `short` / `long`
 *  • an `mcq` with MORE than one option marked correct (JEE "one or more
 *    correct options", NCERT "which of these…" items) → `multi_select`, which
 *    the grader scores as an exact set match and the app renders as checkboxes.
 *    Left as `mcq` it would be graded against the first correct option only.
 *  • `hasDiagram` — diagrams are stored inline as base64 data URIs (up to
 *    ~160 KB each), so list views omit them and report this flag instead.
 */

export const PIPELINE_BANK = 'pipeline' as const;

/** Fields that carry an answer key in the pipeline beyond the ones the main schema has. */
const PIPELINE_ANSWER_FIELDS = ['officialAnswer', 'answerPoints', 'pyqAnswerKeySource'] as const;

function configuredUri(): string {
  return String(process.env.QUESTION_DATABASE_URI || '').trim().replace(/^["']|["']$/g, '');
}

/** Name of the configured database, or null when the bank is not configured. */
export function pipelineDatabaseName(): string | null {
  return databaseNameOf(configuredUri());
}

/**
 * Is the pipeline bank available in this process?
 *
 * Needs `QUESTION_DATABASE_URI` with a database name. Refused when that
 * database is the one this process serves (a misconfiguration: the bank would
 * read the institute's/platform's own collections), and, in the platform
 * runtime, when it is the existing system's database (LEGACY_DB_NAMES) — the
 * platform must never reach that. `QUESTION_BANK_PIPELINE=off` is the kill
 * switch: every flow then behaves exactly as it did before this bank existed.
 */
export function pipelineBankEnabled(): boolean {
  if (String(process.env.QUESTION_BANK_PIPELINE || '').trim().toLowerCase() === 'off') return false;
  const name = pipelineDatabaseName();
  if (!name) return false;
  const own = databaseNameOf(process.env.MONGO_URI || '');
  if (own && own.toLowerCase() === name.toLowerCase()) return false;
  if (serviceRealm() === 'platform' && isLegacyDatabase(configuredUri())) return false;
  return true;
}

// ── Connection ───────────────────────────────────────────────────────────────

/** A URI with its database removed — equal keys mean same cluster, credentials and options. */
function clusterKey(uri: string): string {
  return uri.trim().replace(/^(mongodb(?:\+srv)?:\/\/[^/?]+)(\/[^?]*)?/, '$1/');
}

let connection: Connection | null = null;

/**
 * The connection to the bank's database, opened on first use.
 *
 * When the bank lives on the same cluster with the same credentials as the
 * main database (the case today), it SHARES the main connection's pool via
 * `useDb` — no second pool, no second login, and it inherits the main
 * connection's DNS/direct-URI fallback. Otherwise it opens its own small pool.
 */
function pipelineConnection(): Connection {
  if (connection) return connection;
  const uri = configuredUri();
  const dbName = pipelineDatabaseName();
  if (!uri || !dbName) throw new Error('QUESTION_DATABASE_URI is not configured');

  const mainUri = String(process.env.MONGO_URI || '').trim();
  const shared = Boolean(mainUri) && clusterKey(mainUri) === clusterKey(uri);
  if (shared) {
    connection = mongoose.connection.useDb(dbName, { useCache: true });
  } else {
    connection = mongoose.createConnection(uri, {
      autoIndex: false,
      autoCreate: false,
      maxPoolSize: 5,
      serverSelectionTimeoutMS: 8000,
    });
    connection.on('error', (err: Error) => console.warn('[question-bank] connection error:', err?.message));
  }
  console.log(`[question-bank] pipeline bank → database "${dbName}"${shared ? ' (shared connection pool)' : ''}`);
  return connection;
}

async function connectedDb() {
  const conn = pipelineConnection();
  if (conn.readyState !== 1) {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('The question bank database is not reachable right now')), 10_000);
      conn.once('connected', () => {
        clearTimeout(timer);
        resolve();
      });
    });
  }
  if (!conn.db) throw new Error('The question bank database is not reachable right now');
  return conn.db;
}

// ── Models (internal; read-only use) ─────────────────────────────────────────

const pipelineQuestionSchema = new Schema(
  {
    text: String,
    type: String,
    // Mixed keeps option `_id`s exactly as stored (ObjectIds) — graders compare them.
    options: { type: Schema.Types.Mixed, default: undefined },
    correctAnswerText: String,
    integerAnswer: Schema.Types.Mixed,
    officialAnswer: String,
    answerPoints: { type: Schema.Types.Mixed, default: undefined },
    wordLimit: Number,
    diagramUrl: String,
    diagramStorage: String,
    subject: String,
    board: String,
    chapter: String,
    topic: String,
    section: String,
    marks: Number,
    difficulty: String,
    explanation: String,
    isPYQ: Boolean,
    pyqYear: Number,
    pyqExam: String,
    pyqShift: String,
    pyqKey: String,
    pyqQuestionNo: Number,
    pyqSource: String,
    pyqAnswerKeySource: String,
    qKey: String,
    book: String,
    bookChapterNo: Number,
    bookQuestionRef: String,
    bookSource: String,
    sourceBook: String,
    questionOrigin: String,
    questionFormat: String,
    source: String,
    isActive: Boolean,
  },
  {
    strict: false,
    timestamps: false,
    versionKey: false,
    autoIndex: false,
    autoCreate: false,
    // The bank is not tenant data (see header); the tenancy plugin skips it.
    tenantScoped: false,
  } as never,
);

const models = new Map<string, Model<any>>();

/** `class_N` for a class level ("7", "Class 7", "class_7"), or null — never an arbitrary name. */
export function pipelineCollectionFor(classLevel: unknown): string | null {
  const digits = String(classLevel ?? '').match(/\d{1,2}/)?.[0];
  if (!digits) return null;
  const n = Number(digits);
  if (!Number.isInteger(n) || n < 1 || n > 12) return null;
  return `class_${n}`;
}

function modelFor(collection: string): Model<any> {
  const hit = models.get(collection);
  if (hit) return hit;
  const model = pipelineConnection().model(`PipelineQuestion_${collection}`, pipelineQuestionSchema, collection);
  models.set(collection, model);
  return model;
}

// ── Normalization ────────────────────────────────────────────────────────────

const DATA_IMAGE = /^data:image\/(png|jpe?g|gif|webp);base64,[a-z0-9+/=\s]+$/i;

/** A base64 raster image data URI (png/jpeg/gif/webp — never SVG, which can carry script). */
export function isInlineImage(value: unknown): boolean {
  return typeof value === 'string' && DATA_IMAGE.test(value);
}

export function correctOptionCount(options: unknown): number {
  return Array.isArray(options) ? options.filter((o: any) => o && o.isCorrect === true).length : 0;
}

/** The type the rest of the system uses for a pipeline question. */
export function canonicalPipelineType(type: unknown, options?: unknown): string {
  const raw = String(type ?? '').trim().toLowerCase();
  if (raw === 'short_answer') return 'short';
  if (raw === 'long_answer') return 'long';
  if (raw === 'mcq' && correctOptionCount(options) > 1) return 'multi_select';
  return raw;
}

/** One pipeline document in the system's vocabulary (see header). Pure. */
export function normalizePipelineQuestion<T extends Record<string, any>>(doc: T): T & { questionBank: 'pipeline' } {
  if (!doc || typeof doc !== 'object') return doc as never;
  const out: Record<string, any> = { ...doc, questionBank: PIPELINE_BANK };
  if (typeof doc.type === 'string') {
    // Without `options` selected a multi-correct MCQ cannot be told apart; it stays 'mcq'.
    out.type = canonicalPipelineType(doc.type, Array.isArray(doc.options) ? doc.options : undefined);
    if (out.type !== doc.type) out.originalType = doc.type;
  }
  if ('diagramUrl' in doc) out.hasDiagram = typeof doc.diagramUrl === 'string' && doc.diagramUrl.trim().length > 0;
  return out as never;
}

/**
 * A caller's projection, applied to the pipeline. An EXCLUSIVE projection that
 * hides the answer key (`-correctAnswerText …`, the learner-facing one) also
 * hides the pipeline's extra answer-bearing fields, which that projection
 * cannot know to name.
 */
export function pipelineSelect(select?: string): string | undefined {
  const value = String(select ?? '').trim();
  if (!value) return undefined;
  const tokens = value.split(/\s+/);
  const exclusive = tokens.every((t) => t.startsWith('-'));
  if (exclusive && tokens.includes('-correctAnswerText')) {
    const extra = PIPELINE_ANSWER_FIELDS.map((f) => `-${f}`).filter((t) => !tokens.includes(t));
    return [...tokens, ...extra].join(' ');
  }
  return value;
}

// ── Reads by id ─────────────────────────────────────────────────────────────

export interface PipelineReadOptions {
  select?: string;
  /** Plain objects (default) or hydrated documents for callers that expect them. */
  lean?: boolean;
}

function objectIdsOf(ids: unknown[]): Types.ObjectId[] {
  const out: Types.ObjectId[] = [];
  const seen = new Set<string>();
  for (const id of ids || []) {
    const s = String(id ?? '');
    if (!Types.ObjectId.isValid(s) || !/^[a-f0-9]{24}$/i.test(s) || seen.has(s)) continue;
    seen.add(s);
    out.push(new Types.ObjectId(s));
  }
  return out;
}

/**
 * Questions by id from one class collection of the bank. Throws when the bank
 * is unreachable — use `tryFindPipelineQuestionsByIds` where a pipeline outage
 * must not break a read that may not need it.
 */
export async function findPipelineQuestionsByIds(
  classLevel: unknown,
  ids: unknown[],
  opts: PipelineReadOptions = {},
): Promise<any[]> {
  if (!pipelineBankEnabled()) return [];
  const collection = pipelineCollectionFor(classLevel);
  const wanted = objectIdsOf(ids);
  if (!collection || wanted.length === 0) return [];
  const model = modelFor(collection);
  const query = model.find({ _id: { $in: wanted } });
  const select = pipelineSelect(opts.select);
  if (select) query.select(select);
  const docs = (await query.lean()) as any[];
  const normalized = docs.map((d) => normalizePipelineQuestion(d));
  return opts.lean === false ? normalized.map((d) => model.hydrate(d)) : normalized;
}

/** `findPipelineQuestionsByIds` that reports an outage as "not found" instead of failing the caller. */
export async function tryFindPipelineQuestionsByIds(
  classLevel: unknown,
  ids: unknown[],
  opts: PipelineReadOptions = {},
): Promise<any[]> {
  try {
    return await findPipelineQuestionsByIds(classLevel, ids, opts);
  } catch (err) {
    console.warn('[question-bank] pipeline lookup failed; treating as not found:', (err as Error)?.message);
    return [];
  }
}

// ── Browsing (question-bank API) ─────────────────────────────────────────────

const escapeRegex = (v: string) => v.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Count of options marked correct, as an aggregation expression. */
const CORRECT_COUNT_EXPR = {
  $size: {
    $filter: { input: { $ifNull: ['$options', []] }, as: 'o', cond: { $eq: ['$$o.isCorrect', true] } },
  },
};
const HAS_DIAGRAM_EXPR = { $gt: [{ $strLenCP: { $ifNull: ['$diagramUrl', ''] } }, 0] };

export const PIPELINE_TYPE_LABELS: Record<string, string> = {
  mcq: 'MCQ (single correct)',
  multi_select: 'MCQ (one or more correct)',
  integer: 'Numerical',
  short: 'Short answer',
  long: 'Long answer',
};

/** Database condition for one canonical type. */
function typeClause(type: string): Record<string, unknown> {
  switch (type) {
    case 'mcq':
      return { type: 'mcq', $expr: { $lte: [CORRECT_COUNT_EXPR, 1] } };
    case 'multi_select':
      return { type: 'mcq', $expr: { $gt: [CORRECT_COUNT_EXPR, 1] } };
    case 'short':
      return { type: { $in: ['short', 'short_answer'] } };
    case 'long':
      return { type: { $in: ['long', 'long_answer'] } };
    default:
      return { type };
  }
}

export interface BankFilters {
  /** One or more subjects; aliases match ("Mathematics" finds "Maths"). */
  subjects?: string[];
  /** One or more chapters, exact names (as the chapter facet lists them). */
  chapters?: string[];
  topic?: string;
  /** Exam board ("CBSE", "JEE"), case-insensitive. Scopes every level. */
  board?: string;
  type?: string;
  difficulty?: string;
  origin?: string;
  pyqExam?: string;
  pyqYear?: string | number;
  isPYQ?: boolean;
  hasDiagram?: string;
  q?: string;
}

const str = (v: unknown, max = 200) => (typeof v === 'string' ? v.trim().slice(0, max) : '');

/** A query value that may be repeated (?chapter=a&chapter=b) — as a clean list. */
function list(v: unknown, max = 300, splitComma = false): string[] {
  const raw = Array.isArray(v) ? v : v === undefined || v === null ? [] : [v];
  const out = raw
    .flatMap((x) => (typeof x === 'string' ? (splitComma ? x.split(',') : [x]) : []))
    .map((x) => x.trim().slice(0, max))
    .filter(Boolean);
  return [...new Set(out)].slice(0, 100);
}

/** Read the supported filters from a query string — unknown keys are ignored. */
export function readBankFilters(query: Record<string, unknown>): BankFilters {
  return {
    subjects: list(query.subject, 120, true),
    chapters: list(query.chapter, 300),
    topic: str(query.topic, 300),
    board: str(query.board, 40),
    type: str(query.type, 40),
    difficulty: str(query.difficulty, 20),
    origin: str(query.origin, 80),
    pyqExam: str(query.pyqExam, 80),
    pyqYear: str(query.pyqYear, 4),
    isPYQ: str(query.isPYQ, 5) === 'true',
    hasDiagram: str(query.hasDiagram, 3),
    q: str(query.q ?? query.query, 120),
  };
}

/**
 * Names that mean the same subject. The institute's subject list says
 * "Mathematics" where the books (and so the bank) say "Maths"; a teacher
 * picking either must get the same questions.
 */
const SUBJECT_ALIAS_GROUPS: string[][] = [
  ['maths', 'mathematics', 'math'],
  ['social science', 'social studies', 'sst'],
];

/** Case-insensitive exact matchers for subjects and their aliases. */
export function subjectMatchers(names: string[]): RegExp[] {
  const wanted = new Set<string>();
  for (const name of names) {
    const key = name.trim().toLowerCase();
    if (!key) continue;
    wanted.add(key);
    SUBJECT_ALIAS_GROUPS.find((g) => g.includes(key))?.forEach((alias) => wanted.add(alias));
  }
  return [...wanted].map((s) => new RegExp(`^${escapeRegex(s)}$`, 'i'));
}

type Level = 'base' | 'subject' | 'chapter' | 'topic' | 'all';

/**
 * The filter for a request, built only from the levels asked for: the facet
 * for chapters is narrowed by subject but not by chapter, and so on, so each
 * dropdown always lists what is reachable from the levels above it. The board
 * is the base of every level (it decides which subjects exist at all).
 */
export function buildBankFilter(f: BankFilters, upTo: Level = 'all'): Record<string, unknown> {
  const and: Record<string, unknown>[] = [{ isActive: { $ne: false } }];
  const levels: Level[] = ['base', 'subject', 'chapter', 'topic', 'all'];
  const reach = levels.indexOf(upTo);
  if (f.board) and.push({ board: new RegExp(`^${escapeRegex(f.board)}$`, 'i') });
  if (reach >= 1 && f.subjects?.length) and.push({ subject: { $in: subjectMatchers(f.subjects) } });
  if (reach >= 2 && f.chapters?.length) and.push({ chapter: { $in: f.chapters } });
  if (reach >= 3 && f.topic) and.push({ topic: f.topic });
  if (reach >= 4) {
    if (f.isPYQ) and.push({ isPYQ: true });
    if (f.type) and.push(typeClause(f.type));
    if (f.difficulty) and.push({ difficulty: f.difficulty.toLowerCase() });
    if (f.origin) and.push(f.origin === 'PYQ' ? { isPYQ: true } : { questionOrigin: f.origin });
    if (f.pyqExam) and.push({ pyqExam: f.pyqExam });
    if (f.pyqYear && /^\d{4}$/.test(String(f.pyqYear))) and.push({ pyqYear: Number(f.pyqYear) });
    if (f.hasDiagram === 'yes') and.push({ $expr: HAS_DIAGRAM_EXPR });
    if (f.hasDiagram === 'no') and.push({ $expr: { $not: [HAS_DIAGRAM_EXPR] } });
    if (f.q) {
      const rx = { $regex: escapeRegex(f.q), $options: 'i' };
      and.push({
        $or: [{ text: rx }, { chapter: rx }, { topic: rx }, { qKey: rx }, { pyqKey: rx }, { bookQuestionRef: rx }],
      });
    }
  }
  return and.length === 1 ? and[0] : { $and: and };
}

function requireCollection(classLevel: unknown): string {
  if (!pipelineBankEnabled()) {
    const err: any = new Error('The question bank is not configured on this server');
    err.status = 503;
    err.code = 'QUESTION_BANK_NOT_CONFIGURED';
    throw err;
  }
  const collection = pipelineCollectionFor(classLevel);
  if (!collection) {
    const err: any = new Error('A class between 1 and 12 is required');
    err.status = 400;
    err.code = 'QUESTION_BANK_BAD_CLASS';
    throw err;
  }
  return collection;
}

// The set of class collections changes only when the pipeline publishes a new class.
let classCache: { at: number; value: Array<{ classLevel: string; total: number; subjects: Array<{ value: string; count: number }> }> } | null = null;
const CLASS_CACHE_MS = 60_000;

/** Classes the bank holds, with active question counts per subject. */
export async function pipelineClassSummary() {
  if (!pipelineBankEnabled()) return [];
  if (classCache && Date.now() - classCache.at < CLASS_CACHE_MS) return classCache.value;
  const db = await connectedDb();
  const names = (await db.listCollections({ name: { $regex: /^class_\d{1,2}$/ } }, { nameOnly: true }).toArray())
    .map((c) => c.name)
    .sort((a, b) => Number(a.slice(6)) - Number(b.slice(6)));
  const value = await Promise.all(
    names.map(async (name) => {
      const rows = (await modelFor(name)
        .aggregate([{ $match: { isActive: { $ne: false } } }, { $group: { _id: '$subject', n: { $sum: 1 } } }, { $sort: { _id: 1 } }])
        .exec()) as Array<{ _id: string; n: number }>;
      const subjects = rows.filter((r) => r._id).map((r) => ({ value: String(r._id), count: r.n }));
      return { classLevel: name.slice(6), total: subjects.reduce((s, r) => s + r.count, 0), subjects };
    }),
  );
  classCache = { at: Date.now(), value };
  return value;
}

const byCountThenName = (a: { value: string; count: number }, b: { value: string; count: number }) =>
  a.value.localeCompare(b.value, undefined, { numeric: true });

/** Dropdown values for one class, each with how many questions it would show. */
export async function pipelineFilterOptions(classLevel: unknown, f: BankFilters) {
  const collection = requireCollection(classLevel);
  const model = modelFor(collection);
  const atTopic = buildBankFilter(
    { ...f, type: '', difficulty: '', origin: '', pyqExam: '', pyqYear: '', isPYQ: false, hasDiagram: '', q: '' },
    'all',
  );
  const [facets] = (await model
    .aggregate([
      { $match: { isActive: { $ne: false } } },
      {
        $facet: {
          boards: [{ $group: { _id: '$board', n: { $sum: 1 } } }],
          subjects: [{ $match: buildBankFilter(f, 'base') }, { $group: { _id: '$subject', n: { $sum: 1 } } }],
          chapters: [
            { $match: buildBankFilter(f, 'subject') },
            // Per subject: the same chapter name in two subjects is two chapters.
            { $group: { _id: { subject: '$subject', chapter: '$chapter' }, n: { $sum: 1 }, order: { $min: '$bookChapterNo' } } },
          ],
          topics: [{ $match: buildBankFilter(f, 'chapter') }, { $group: { _id: '$topic', n: { $sum: 1 } } }],
          types: [
            { $match: atTopic },
            { $group: { _id: { t: '$type', multi: { $gt: [CORRECT_COUNT_EXPR, 1] } }, n: { $sum: 1 } } },
          ],
          difficulties: [{ $match: atTopic }, { $group: { _id: '$difficulty', n: { $sum: 1 } } }],
          origins: [{ $match: atTopic }, { $group: { _id: '$questionOrigin', n: { $sum: 1 } } }],
          pyq: [
            { $match: { $and: [atTopic, { isPYQ: true }] } },
            { $group: { _id: { exam: '$pyqExam', year: '$pyqYear' }, n: { $sum: 1 } } },
          ],
          diagrams: [{ $match: atTopic }, { $group: { _id: HAS_DIAGRAM_EXPR, n: { $sum: 1 } } }],
          total: [{ $match: buildBankFilter(f, 'all') }, { $count: 'n' }],
        },
      },
    ])
    .exec()) as any[];

  const list = (rows: any[]) =>
    (rows || []).filter((r) => r._id !== null && r._id !== undefined && r._id !== '').map((r) => ({ value: String(r._id), count: r.n as number }));

  const typeCounts = new Map<string, number>();
  for (const r of facets.types || []) {
    const t = canonicalPipelineType(r._id?.t, r._id?.multi ? [{ isCorrect: true }, { isCorrect: true }] : []);
    if (t) typeCounts.set(t, (typeCounts.get(t) || 0) + r.n);
  }
  const typeOrder = Object.keys(PIPELINE_TYPE_LABELS);
  const types = [...typeCounts.entries()]
    .map(([value, count]) => ({ value, label: PIPELINE_TYPE_LABELS[value] || value, count }))
    .sort((a, b) => (typeOrder.indexOf(a.value) + 1 || 99) - (typeOrder.indexOf(b.value) + 1 || 99));

  const pyqExams = new Map<string, number>();
  const pyqYears = new Map<string, number>();
  for (const r of facets.pyq || []) {
    if (r._id?.exam) pyqExams.set(String(r._id.exam), (pyqExams.get(String(r._id.exam)) || 0) + r.n);
    if (r._id?.year) pyqYears.set(String(r._id.year), (pyqYears.get(String(r._id.year)) || 0) + r.n);
  }
  const pyqTotal = (facets.pyq || []).reduce((s: number, r: any) => s + r.n, 0);
  const origins = list(facets.origins).sort(byCountThenName);
  if (pyqTotal > 0) origins.push({ value: 'PYQ', count: pyqTotal });

  const difficultyOrder = ['easy', 'medium', 'hard'];
  return {
    classLevel: collection.slice(6),
    subjects: list(facets.subjects).sort(byCountThenName),
    // Book order when the bank knows it (bookChapterNo), else alphabetical.
    boards: list(facets.boards).sort(byCountThenName),
    chapters: (facets.chapters || [])
      .filter((r: any) => r._id?.chapter)
      .map((r: any) => ({
        value: String(r._id.chapter),
        count: r.n as number,
        order: typeof r.order === 'number' ? r.order : null,
        subject: String(r._id.subject || ''),
      }))
      .sort((a: any, b: any) => (a.subject || '').localeCompare(b.subject || '') || (a.order ?? 999) - (b.order ?? 999) || a.value.localeCompare(b.value)),
    topics: list(facets.topics).sort(byCountThenName),
    types,
    difficulties: list(facets.difficulties).sort((a, b) => difficultyOrder.indexOf(a.value) - difficultyOrder.indexOf(b.value)),
    origins,
    pyqExams: [...pyqExams.entries()].map(([value, count]) => ({ value, count })),
    pyqYears: [...pyqYears.entries()].map(([value, count]) => ({ value, count })).sort((a, b) => Number(b.value) - Number(a.value)),
    withDiagram: (facets.diagrams || []).find((r: any) => r._id === true)?.n || 0,
    withoutDiagram: (facets.diagrams || []).find((r: any) => r._id === false)?.n || 0,
    total: facets.total?.[0]?.n || 0,
  };
}

/** One page of questions for browsing — everything except the inline diagram bytes. */
export async function pipelineQuestionPage(classLevel: unknown, f: BankFilters, pageIn: unknown, limitIn: unknown) {
  const collection = requireCollection(classLevel);
  const model = modelFor(collection);
  const limit = Math.min(200, Math.max(1, Number.parseInt(String(limitIn ?? '30'), 10) || 30));
  const page = Math.max(1, Number.parseInt(String(pageIn ?? '1'), 10) || 1);
  const [result] = (await model
    .aggregate([
      { $match: buildBankFilter(f, 'all') },
      // Book order (chapter number, then the book's own question key); PYQs newest paper first.
      { $sort: { subject: 1, bookChapterNo: 1, chapter: 1, qKey: 1, pyqYear: -1, pyqKey: 1, _id: 1 } },
      {
        $facet: {
          items: [
            { $skip: (page - 1) * limit },
            { $limit: limit },
            { $addFields: { hasDiagram: HAS_DIAGRAM_EXPR } },
            { $project: { diagramUrl: 0 } },
          ],
          total: [{ $count: 'n' }],
        },
      },
    ])
    .allowDiskUse(true)
    .exec()) as any[];
  const total = result?.total?.[0]?.n || 0;
  return {
    questions: (result?.items || []).map((d: any) => normalizePipelineQuestion(d)),
    total,
    page,
    limit,
    totalPages: Math.max(1, Math.ceil(total / limit)),
    class: collection.slice(6),
  };
}

/**
 * A window of a class's questions by offset — for endpoints that page by
 * `skip` and merge this bank after another one. `limit <= 0` returns only the
 * total. Diagrams are kept (`hasDiagram` is set either way): the pickers that
 * use this print papers and render previews from what it returns.
 */
export async function pipelineQuestionSlice(
  classLevel: unknown,
  f: BankFilters,
  skip: number,
  limit: number,
): Promise<{ questions: any[]; total: number }> {
  if (!pipelineBankEnabled()) return { questions: [], total: 0 };
  const collection = pipelineCollectionFor(classLevel);
  if (!collection) return { questions: [], total: 0 };
  const items: Record<string, unknown>[] =
    limit > 0
      ? [{ $skip: Math.max(0, Math.floor(skip)) }, { $limit: Math.min(1000, Math.floor(limit)) }, { $addFields: { hasDiagram: HAS_DIAGRAM_EXPR } }]
      : [{ $match: { $expr: false } }];
  const [result] = (await modelFor(collection)
    .aggregate([
      { $match: buildBankFilter(f, 'all') },
      { $sort: { subject: 1, bookChapterNo: 1, chapter: 1, qKey: 1, pyqYear: -1, pyqKey: 1, _id: 1 } },
      { $facet: { items: items as any, total: [{ $count: 'n' }] } },
    ])
    .allowDiskUse(true)
    .exec()) as any[];
  return {
    questions: (result?.items || []).map((d: any) => normalizePipelineQuestion(d)),
    total: result?.total?.[0]?.n || 0,
  };
}

/** Topics grouped as the paper flow lists them: { subject, topic, chapter, board, count }. */
export async function pipelineTopicGroups(
  classLevel: unknown,
  f: BankFilters,
): Promise<Array<{ subject: string; topic: string; chapter: string; board: string; count: number }>> {
  if (!pipelineBankEnabled()) return [];
  const collection = pipelineCollectionFor(classLevel);
  if (!collection) return [];
  const rows = (await modelFor(collection)
    .aggregate([
      { $match: buildBankFilter(f, 'all') },
      {
        $group: {
          _id: { subject: '$subject', topic: '$topic', chapter: '$chapter', board: '$board' },
          count: { $sum: 1 },
          order: { $min: '$bookChapterNo' },
        },
      },
      { $sort: { order: 1, '_id.chapter': 1, '_id.topic': 1 } },
    ])
    .exec()) as any[];
  return rows
    .filter((r) => r._id?.topic)
    .map((r) => ({
      subject: String(r._id.subject || ''),
      topic: String(r._id.topic),
      chapter: String(r._id.chapter || ''),
      board: String(r._id.board || ''),
      count: r.count,
    }));
}

/** One question in full — including its diagram — for a preview. */
export async function pipelineQuestionDetail(classLevel: unknown, id: string) {
  requireCollection(classLevel);
  const [doc] = await findPipelineQuestionsByIds(classLevel, [id]);
  return doc || null;
}

// ── Scholarship / AGAT papers ────────────────────────────────────────────────

/**
 * Questions an auto-graded admission paper may use: active, MCQ, exactly one
 * correct option out of at least two. The AGAT player offers one choice per
 * question and its scorer grades by the single correct option, so a
 * multi-correct or written question would be unanswerable or ungradable there.
 */
export function paperEligibleFilter(subjects: string[]): Record<string, unknown> {
  return {
    isActive: { $ne: false },
    type: 'mcq',
    subject: { $in: subjects },
    $expr: {
      $and: [
        { $eq: [CORRECT_COUNT_EXPR, 1] },
        { $gte: [{ $size: { $ifNull: ['$options', []] } }, 2] },
      ],
    },
  };
}

/** How many paper-eligible questions a class holds for a subject pool. */
export async function countPaperEligible(classLevel: unknown, subjects: string[]): Promise<number> {
  if (!pipelineBankEnabled()) return 0;
  const collection = pipelineCollectionFor(classLevel);
  if (!collection) return 0;
  return modelFor(collection).countDocuments(paperEligibleFilter(subjects)).exec();
}

/** The lightweight candidate list a paper is drawn from (no text, no diagrams). */
export async function paperCandidates(
  classLevel: unknown,
  subjects: string[],
): Promise<Array<{ _id: Types.ObjectId; subject?: string; chapter?: string; difficulty?: string }>> {
  if (!pipelineBankEnabled()) throw new Error('The question bank is not configured on this server');
  const collection = pipelineCollectionFor(classLevel);
  if (!collection) return [];
  return (await modelFor(collection)
    .find(paperEligibleFilter(subjects))
    .select('_id subject chapter difficulty')
    .lean()
    .exec()) as any[];
}

// ── Student self-practice (custom practice tests, lost-marks practice sets) ──

/**
 * Questions a self-practice test may use: objective and auto-gradable — an MCQ
 * with a correct option marked (single or multi-correct) or a numerical with
 * an answer. Written answers would need AI grading on every practice attempt,
 * so they are left to teacher-set exams.
 */
export function practiceEligibleClause(): Record<string, unknown> {
  return {
    isActive: { $ne: false },
    $or: [
      { type: 'mcq', 'options.isCorrect': true },
      { type: 'integer', correctAnswerText: { $nin: ['', null] } },
    ],
  };
}

export interface PipelinePracticeMeta {
  subjects: Array<{ name: string; questionCount: number }>;
  chapters: Record<string, Array<{ name: string; questionCount: number }>>;
  difficultyStats: { easy: number; medium: number; hard: number };
  totalQuestions: number;
}

/** What a student of this class can build a practice test from (chapters in book order). */
export async function pipelinePracticeMeta(classLevel: unknown): Promise<PipelinePracticeMeta> {
  const empty: PipelinePracticeMeta = { subjects: [], chapters: {}, difficultyStats: { easy: 0, medium: 0, hard: 0 }, totalQuestions: 0 };
  if (!pipelineBankEnabled()) return empty;
  const collection = pipelineCollectionFor(classLevel);
  if (!collection) return empty;
  const [facets] = (await modelFor(collection)
    .aggregate([
      { $match: practiceEligibleClause() },
      {
        $facet: {
          subjects: [{ $group: { _id: '$subject', n: { $sum: 1 } } }, { $sort: { _id: 1 } }],
          chapters: [
            { $group: { _id: { subject: '$subject', chapter: '$chapter' }, n: { $sum: 1 }, order: { $min: '$bookChapterNo' } } },
            { $sort: { '_id.subject': 1, order: 1, '_id.chapter': 1 } },
          ],
          difficulty: [{ $group: { _id: '$difficulty', n: { $sum: 1 } } }],
          total: [{ $count: 'n' }],
        },
      },
    ])
    .exec()) as any[];
  const chapters: PipelinePracticeMeta['chapters'] = {};
  for (const r of facets?.chapters || []) {
    if (!r._id?.subject || !r._id?.chapter) continue;
    (chapters[r._id.subject] ||= []).push({ name: String(r._id.chapter), questionCount: r.n });
  }
  const difficultyStats = { easy: 0, medium: 0, hard: 0 };
  for (const r of facets?.difficulty || []) {
    if (r._id === 'easy' || r._id === 'medium' || r._id === 'hard') difficultyStats[r._id as 'easy' | 'medium' | 'hard'] = r.n;
  }
  return {
    subjects: (facets?.subjects || []).filter((r: any) => r._id).map((r: any) => ({ name: String(r._id), questionCount: r.n })),
    chapters,
    difficultyStats,
    totalQuestions: facets?.total?.[0]?.n || 0,
  };
}

/**
 * A random draw of practice-eligible questions. `chaptersLoose` matches
 * chapter names case-insensitively (the lost-marks practice set names chapters
 * as an exam's own questions spell them).
 */
export async function samplePipelinePractice(
  classLevel: unknown,
  opts: { subjects?: string[]; chapters?: string[]; chaptersLoose?: boolean; difficulty?: string; size: number; excludeIds?: unknown[] },
): Promise<Array<{ _id: Types.ObjectId; text?: string; subject?: string }>> {
  if (!pipelineBankEnabled() || opts.size <= 0) return [];
  const collection = pipelineCollectionFor(classLevel);
  if (!collection) return [];
  const and: Record<string, unknown>[] = [practiceEligibleClause()];
  if (opts.subjects?.length) and.push({ subject: { $in: subjectMatchers(opts.subjects) } });
  if (opts.chapters?.length) {
    and.push({
      chapter: {
        $in: opts.chaptersLoose
          ? opts.chapters.map((c) => new RegExp(`^${escapeRegex(c.trim())}$`, 'i'))
          : opts.chapters,
      },
    });
  }
  if (opts.difficulty) and.push({ difficulty: opts.difficulty });
  const exclude = objectIdsOf(opts.excludeIds || []);
  if (exclude.length) and.push({ _id: { $nin: exclude } });
  return (await modelFor(collection)
    .aggregate([{ $match: { $and: and } }, { $sample: { size: Math.min(500, Math.floor(opts.size)) } }, { $project: { _id: 1, text: 1, subject: 1 } }])
    .exec()) as any[];
}
