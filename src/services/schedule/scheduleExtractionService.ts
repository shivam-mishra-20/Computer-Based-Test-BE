/**
 * Timetable photo → reviewable schedule entries. Nothing is written to the
 * schedule here; the admin reviews the entries and saves them through
 * POST /api/schedule/bulk.
 *
 * Moved out of routes/api/scheduleRoutes.ts (2026-11-03) UNCHANGED, so the two
 * ways in run exactly the same code:
 *
 *   POST /api/schedule/extract-image            answers with the result (as before)
 *   POST /api/schedule/extract-image?async=1    202 + a persistent job
 *                                               (services/aiJobs/timetableJobs.ts)
 *
 * A failure the admin must see (quota, provider down, unreadable image) is a
 * ScheduleExtractionError carrying the exact status and body the route has
 * always answered with.
 */
/* eslint-disable @typescript-eslint/no-explicit-any */
import User from '../../models/User';
import { normalizeClassValue } from '../../config/studentBatchConfig';
import { getStudentBatchConfigFromDatabase } from '../batchConfigService';
import { ai, safeParse, pickModel, AiError } from '../../ai';
import { currentOrgId } from '../../core/tenancy/context';
import { putTenantFile } from '../../core/storage/storageService';
import {
  normalizeForMatch,
  matchTeacherName,
  splitCellText,
  parseTimeRangeLabel,
  parseRowLabel,
  looksLikeScheduleCell,
} from '../scheduleImageParsers';
import { prepareScheduleImageForVision, visionImageDiagnostics } from './scheduleImagePrep';
import { batchResolved, resolveBatchForClass, type BatchRules } from './scheduleBatchResolver';
import {
  SCHEDULE_SCHEMA_EXAMPLE,
  detectTemplateEcho,
  extractionLooksIncomplete,
  isOffCell,
  type ExtractionSummary,
} from './scheduleExtractionContract';

/** A cell the structural validator refused, with why (meta.rejected). */
export interface RejectedCell { row: string; column: string; rawText: string; reason: string }

/** A refusal with the status and body the route answers with. */
export class ScheduleExtractionError extends Error {
  constructor(
    readonly status: number,
    readonly body: { error: string; code?: string },
    /** The gateway failure behind it, if any — a background job defers on capacity. */
    readonly cause?: unknown,
  ) {
    super(body.error);
    this.name = 'ScheduleExtractionError';
  }
}

export interface ScheduleExtractionInput {
  buffer: Buffer;
  mimeType: string;
  /** YYYY-MM-DD the admin expects; anything else falls back to today. */
  dateHint?: unknown;
  /** Defaults to the ambient tenant context. `null` = none. */
  orgId?: string | null;
  /** The original is already stored under the organization (a staged job input). */
  storedImagePath?: string;
}

/** Trust the extracted date only if it parses and lands near the admin's hint date. */
function resolveScheduleDate(extractedIso: unknown, hintIso: string): { date: string; needsReview: boolean } {
  const hint = /^\d{4}-\d{2}-\d{2}$/.test(hintIso) ? hintIso : new Date().toISOString().split('T')[0];
  if (typeof extractedIso !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(extractedIso)) {
    return { date: hint, needsReview: true };
  }
  const extractedMs = new Date(extractedIso).getTime();
  const hintMs = new Date(hint).getTime();
  if (Number.isNaN(extractedMs)) return { date: hint, needsReview: true };

  const diffDays = (extractedMs - hintMs) / (1000 * 60 * 60 * 24);
  return diffDays >= -3 && diffDays <= 14
    ? { date: extractedIso, needsReview: false }
    : { date: hint, needsReview: true };
}

// clampRoomNumber / isValidTimeString now come from scheduleValidator — the
// room range is an institute policy value, not a constant of this route file.

// Image preparation lives in services/schedule/scheduleImagePrep.ts so it can be
// run and measured without booting this route — see that file's header for why
// that mattered.

function buildScheduleExtractionPrompt(): string {
  // KEEP THIS PROMPT SHORT. Verified A/B against the real 20x9 timetable, both
  // runs using the "detailed thinking off" directive and identical settings:
  //   1719 prompt tokens -> 312s, TRUNCATED at 32k tokens, 0 cells parsed
  //   1478 prompt tokens -> 144s, clean stop, 63 cells parsed
  // A mere ~240 extra tokens of instructions is enough to tip this reasoning
  // model into a runaway loop it never recovers from. Every rule deliberately
  // omitted here is enforced deterministically in the backend instead:
  //   non-class/announcement cells -> looksLikeScheduleCell()
  //   teacher/room/note splitting  -> splitCellText()
  //   row label -> class/batch     -> parseRowLabel()
  //   column header -> start/end   -> parseTimeRangeLabel()
  //   date sanity check            -> resolveScheduleDate()
  // Do NOT "improve" this by adding more instructions without re-running that
  // A/B — extra guidance here makes accuracy worse, not better.
  return `You are a STRICT TRANSCRIBER of a photographed DAILY CLASS SCHEDULE (timetable). Transcribe exactly what is printed. Never invent, guess, compute, or normalize anything.

TABLE STRUCTURE:
- The image may contain MULTIPLE STACKED TIMETABLE SECTIONS, each with its OWN column headers. Never reuse one section's columns for another.
- Columns are TIME-SLOT headers (e.g. "3:30-4:30PM"). Rows are CLASS/BATCH labels (e.g. "8th adv", "9th JEE", "11th JEE B1", "7th").
- A cell is the intersection of one row and one column. Transcribe a cell ONLY if it has visible text. Blank cells produce NOTHING.

PER CELL: transcribe the literal visible text verbatim on a SINGLE LINE, joining multiple lines with one space.

DATE: find the date printed once. Source format DD-MM-YYYY; output ISO YYYY-MM-DD.

Return ONLY this raw JSON object, plain JSON (do NOT backslash-escape quotes), no markdown, no commentary. The angle-bracketed values are SLOTS — replace every one with text you actually read in the image, and never output a slot:
${SCHEDULE_SCHEMA_EXAMPLE}

Rules:
- Each cell's "row"/"column" must copy EXACTLY a string from that section's own "rows"/"columns" arrays.
- List every populated cell once. Never list a blank cell or duplicate an intersection.`;
}

/**
 * Fallback prompt for the one retry: extraction only, nothing else. Kept
 * deliberately tiny — the full prompt is already short, so if the model still
 * narrated instead of transcribing, MORE instructions are the wrong answer.
 */
function buildMinimalScheduleExtractionPrompt(): string {
  return `Transcribe this timetable image to JSON. Output JSON only. First character must be {.
${SCHEDULE_SCHEMA_EXAMPLE}
Angle-bracketed values are slots to replace with text read from the image — never output them literally. Columns are time slots, rows are class labels. List EVERY grid (the sheet may hold several stacked ones) and EVERY non-empty cell. Copy each cell's text verbatim. Skip blank cells. The printed date is DD-MM-YYYY.`;
}

/** ai.vision() has no JSON mode and no built-in retry (unlike chatJSON) — hand-roll one corrective retry. */
async function visionExtractJSON<T = any>(
  prompt: string,
  image: { data: Buffer; mimeType: string },
  label: string
): Promise<T> {
  // Routed through the gateway's vision task (the zero-cost allowlist decides
  // the model; see src/ai/modelRegistry.ts). NVIDIA's nemotron-3-nano-omni,
  // which this function was tuned around, was removed on 2026-10-31: it hung
  // on about half of all requests and invented cells on the fixture.
  //
  // A dense real timetable (~75 cells) is ~3k tokens of JSON; 6000 leaves room.
  const maxTokens = 6000;
  // One attempt may not hold the admin longer than this; the second attempt
  // runs on whatever is left of the total budget, and is skipped when too
  // little remains to matter.
  const attemptMaxDurationMs = 90000;
  const totalBudgetMs = 180000;
  const deadline = Date.now() + totalBudgetMs;
  const remainingMs = () => deadline - Date.now();

  const attempt = async (attemptPrompt: string, attemptLabel: string) => {
    const res = await ai.vision(attemptPrompt, [image], {
      model: pickModel('vision'),
      maxTokens,
      temperature: 0,
      json: true,
      reasoning: 'off',
      maxDurationMs: Math.min(attemptMaxDurationMs, Math.max(remainingMs(), 0)),
      feature: 'timetable',
      label: attemptLabel,
    });

    const text = res.text || '';
    const truncated = res.finishReason === 'length';
    const reasoningChars = res.reasoningChars ?? 0;
    // Diagnostics on the RAW response (never the image/base64) so a future
    // failure is debuggable from logs alone. Timeouts and provider failures
    // no longer arrive here as empty text: the gateway throws them as AiError.
    console.log(`[${attemptLabel}] raw response diagnostics`, {
      provider: res.provider,
      model: res.model,
      length: text.length,
      finishReason: res.finishReason,
      stop: res.stop,
      reasoningChars,
      truncated,
      completionTokens: res.usage?.completionTokens,
      latencyMs: res.latencyMs,
      hasMarkdownFence: /```/.test(text),
      jsonObjectStarts: (text.match(/\{/g) || []).length,
      head: text.slice(0, 200),
      tail: text.slice(-200),
    });

    if (truncated) {
      // Never try to repair a half-written document into a partial schedule.
      return { ok: false as const, reason: 'truncated' as const };
    }

    if (!text.trim()) {
      if (reasoningChars > 0) {
        // Deliberated and never answered. The minimal prompt is a genuinely
        // different request, so one retry is justified.
        return { ok: false as const, reason: 'reasoned-without-answering' as const };
      }
      return { ok: false as const, reason: 'empty' as const };
    }

    // Cheapest possible tell that the model answered as an assistant instead of
    // as an extractor ("The user wants me to transcribe…"). Bail on the FIRST
    // character rather than letting safeParse salvage a JSON blob out of the
    // middle of a narration — a response that starts with prose was reasoning,
    // and whatever JSON it eventually reached is not trustworthy.
    if (text.trimStart()[0] !== '{') return { ok: false as const, reason: 'not-json' as const };

    const parsed = safeParse<any>(text);
    if (parsed === undefined) return { ok: false as const, reason: 'unparseable' as const };

    // Shape check: JSON.parse succeeding is NOT enough. An over-escaped
    // response (observed live: `{"scheduleDate\":\"...` ) parses "fine" into
    // a single garbage key and would otherwise surface as a silent
    // "0 rows extracted" instead of an honest error.
    const sections = (parsed as any)?.sections;
    if (!Array.isArray(sections)) return { ok: false as const, reason: 'wrong-shape' as const };

    // ── The template-echo check ──────────────────────────────────────────
    // JSON-shaped and structurally consistent is NOT the same as "read the
    // image". A small model handed a dense grid can answer by returning the
    // schema example it was shown, and that answer passes every check above
    // AND the downstream structural validator, because an example declares
    // the row and column its own single cell uses. It reached the admin as
    // one confident, entirely fabricated class. Retrying is right: this is a
    // re-roll of a non-deterministic model, not a verdict on the image.
    const echo = detectTemplateEcho(parsed as any);
    if (echo) {
      console.warn(`[${attemptLabel}] response rejected as a template echo: ${echo}`);
      return { ok: false as const, reason: `template-echo:${echo}` as const };
    }

    return { ok: true as const, value: parsed as T };
  };

  const first = await attempt(prompt, label);
  if (first.ok) return first.value;

  // ── Which failures are worth a second two-minute wait? ──────────────────
  // Not all of them, which is the change. The old rule retried EVERYTHING on
  // the grounds that the model is non-deterministic — true of the model, false
  // of the provider. A 500 does not become a 200 because you asked again with
  // a shorter prompt, and a stream that emitted nothing at all is not a
  // re-rollable dice throw. Those now fail in seconds instead of burning the
  // admin's remaining budget to arrive at the same answer.
  const RETRYABLE: ReadonlySet<string> = new Set([
    // Genuine re-rolls of a non-deterministic model: measured at temperature 0,
    // the identical request converged in 38s on one run and looped to the token
    // ceiling on the next.
    'empty',
    'truncated',
    'not-json',
    'unparseable',
    'wrong-shape',
    'cut-off',
    'reasoned-without-answering',
  ]);
  // A template echo is also a re-roll — the model answered, just not from the
  // image. Its reason carries a suffix, so it is matched by prefix.
  const retryable =
    RETRYABLE.has(first.reason) || first.reason.startsWith('template-echo:');
  if (!retryable) {
    throw new Error(`Schedule extraction failed (${first.reason}) — not retryable`);
  }

  const MIN_USEFUL_RETRY_MS = 45000;
  if (remainingMs() < MIN_USEFUL_RETRY_MS) {
    throw new Error(`Schedule extraction did not complete (${first.reason}, no time left to retry)`);
  }

  // ONE retry, on a SMALLER prompt — not the same prompt plus more rules. The
  // failure mode being retried is "the model started explaining instead of
  // transcribing", and appending corrective instructions to an already-failed
  // prompt only gives it more to reason about. Never re-feed the previous
  // (potentially huge/garbled) output back either — that was what produced the
  // 32k-token, 186-second retry.
  console.warn(
    `[${label}] first attempt failed (${first.reason}) — retrying once with the minimal extraction prompt ` +
    `(${Math.round(remainingMs() / 1000)}s of budget left)`
  );
  const second = await attempt(buildMinimalScheduleExtractionPrompt(), `${label}:minimal`);
  if (second.ok) return second.value;

  throw new Error(
    `Schedule extraction failed to produce usable JSON (${first.reason} → ${second.reason})`,
  );
}

// Extract entries from an uploaded schedule photo.
export async function extractScheduleFromImage(input: ScheduleExtractionInput) {
  // ── The organization is resolved ONCE, before any storage write ──────
  // Read here rather than left to `putTenantFile`'s ambient lookup so the
  // photo is attributed to the organization this request authenticated
  // as, not to whatever context happens to be open several awaits later.
  //
  // OPTIONAL, deliberately. Reading the admin's own photo needs no
  // organization; only KEEPING it does. Refusing the whole request over
  // the keeping blocked the one thing the admin came for — a transcription
  // of their timetable — over a convenience (the compare-to-original
  // panel) they had not asked for. So a missing organization skips the
  // upload and says so, and extraction continues.
  //
  // What it must NOT do is fall back to an unscoped write: a file under no
  // organization can never be authorized afterwards, which is why
  // `putTenantFile` refuses one. Absent an organization there is simply no
  // upload — not an upload somewhere else.
  const orgId = input.orgId !== undefined ? input.orgId : currentOrgId();

  const dateHint = typeof input.dateHint === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(input.dateHint)
    ? input.dateHint
    : new Date().toISOString().split('T')[0];

  // ── What the model is actually given, measured ───────────────────────
  // The FULL frame, resized only. No crop, no tiling, no region split — a
  // timetable sheet can hold several stacked grids and any boundary is a
  // chance to cut one in half. `fullFrame` in the log below is the evidence
  // for that claim (aspect ratio preserved), and it is dimensions and byte
  // counts only: never the pixels, never base64.
  const prepared = await prepareScheduleImageForVision(input.buffer);
  const { buffer: visionBuffer, mimeType } = prepared;
  const imageDiagnostics = visionImageDiagnostics(prepared);
  console.log('[schedule/extract-image] image handed to the model', imageDiagnostics);

  // Upload the ORIGINAL bytes (not the downscaled copy sent to the model) so the
  // review screen's compare-to-original panel is full quality.
  const ext = (input.mimeType.split('/')[1] || 'jpg').replace('jpeg', 'jpg');
  // Org-namespaced. A schedule photo is an internal working document, so it
  // is uploaded PRIVATE and the review screen fetches it through a signed
  // URL like every other tenant file.
  //
  // `imageUrl` is '' when there was no organization to attribute the file
  // to. The review screen already treats an absent image as "no original to
  // compare against" rather than a failure, and the warning below says why.
  let imageUrl = '';
  const storageWarnings: string[] = [];
  if (input.storedImagePath) {
    // A background job already holds the original under this organization
    // (it was staged there); keep that copy instead of uploading it twice.
    imageUrl = input.storedImagePath;
  } else if (orgId) {
    const storedImage = await putTenantFile({
      buffer: input.buffer,
      fileName: `schedule-import.${ext}`,
      contentType: input.mimeType,
      module: 'schedule',
      orgId,
    });
    imageUrl = storedImage.storagePath;
  } else {
    console.warn(
      '[schedule/extract-image] no organization context — extracting without keeping the image',
    );
    storageWarnings.push(
      'The original photo was not saved because your session carries no organization, ' +
        'so the side-by-side comparison is unavailable. The extracted classes below are unaffected.',
    );
  }

  // ── The organization's OWN class -> batch map ────────────────────────
  // This is the authority for batch identity — the same call the student
  // forms and the schedule pickers use. The image never contributes a batch
  // name; at most it contributes a hint that has to match one of these.
  //
  // Loaded only WITH an organization context, for two reasons. Reading it
  // unscoped would offer another institute's batches; and
  // `getStudentBatchConfigFromDatabase` begins with
  // `mergeAdvancedBasicBatchValues()`, which WRITES — an unscoped run of
  // that merges and deletes batches across organizations, which is the
  // destructive case batchConfigService's own header describes.
  //
  // Without it, extraction still runs: class, times, teacher, room and raw
  // text all come from the image. Only the batch is left for later.
  const [batchConfig, teacherDocs] = await Promise.all([
    orgId ? getStudentBatchConfigFromDatabase() : Promise.resolve(null),
    User.find({ role: 'teacher' }).select('_id name').lean(),
  ]);
  const batchRules: BatchRules | null = batchConfig ? batchConfig.batchRules : null;
  const teacherList = teacherDocs.map((t: any) => ({ id: String(t._id), name: String(t.name || '') }));

  // batchConfig/teacherList are NOT sent to the model — they're used below,
  // after extraction, for deterministic backend matching.
  const prompt = buildScheduleExtractionPrompt();

  let raw: {
    scheduleDate?: string;
    sections?: Array<{ columns?: any[]; rows?: any[]; cells?: any[] }>;
    warnings?: string[];
  };
  try {
    raw = await visionExtractJSON(prompt, { data: visionBuffer, mimeType }, 'schedule-extract');
  } catch (visionErr) {
    // The error reaching here is now the PROVIDER's own, not an unrelated
    // fallback's — the old automatic provider fallback was removed precisely
    // because its "not configured" message replaced every real failure. It
    // is still not echoed to the client: a provider error body can contain
    // a masked credential. It is logged, and the admin gets the actionable
    // half of it.
    console.error('[schedule/extract-image] vision extraction failed:', visionErr);
    // ── Tell the admin which problem they actually have ────────────────
    // "Try a clearer photo" is useless advice when the AI service returned
    // a 500 — the photo was never the problem, and the admin re-uploads the
    // same image twice before giving up. A provider failure and an
    // unreadable image need different actions, so they get different
    // messages. The provider's own text is never echoed: it can contain a
    // masked credential.
    const failure = String((visionErr as Error)?.message || '');
    // A gateway failure arrives as AiError; quota/plan/config problems keep
    // their own (already user-safe) message instead of "try again".
    const aiCode = visionErr instanceof AiError ? visionErr.code : undefined;
    if (aiCode && ['QUOTA_EXHAUSTED', 'UNSUPPORTED_CAPABILITY', 'SUBSCRIPTION_LIMIT_REACHED', 'MODEL_RETIRED', 'MODEL_NOT_FOUND', 'INVALID_API_KEY', 'PAID_MODEL_BLOCKED'].includes(aiCode)) {
      throw new ScheduleExtractionError((visionErr as AiError).httpStatus, { error: (visionErr as AiError).message, code: aiCode }, visionErr);
    }
    const providerFailed =
      aiCode !== undefined && aiCode !== 'INVALID_REQUEST'
        ? true
        : /not retryable/.test(failure);
    throw new ScheduleExtractionError(502, {
      error: providerFailed
        ? 'The AI service is not responding right now. Nothing was lost — try again in a minute, ' +
          'or add classes manually with Add Schedule.'
        : "Couldn't read this schedule image. Try a clearer photo, or add classes manually with Add Schedule.",
      code: providerFailed ? 'AI_PROVIDER_UNAVAILABLE' : 'AI_COULD_NOT_READ_IMAGE',
    }, visionErr);
  }

  const { date: scheduleDate, needsReview: scheduleDateNeedsReview } = resolveScheduleDate(raw?.scheduleDate, dateHint);

  // ---- Structural validation pipeline ----
  // The model only transcribed sections/rows/columns/cells verbatim (never
  // computed class/time itself). Every cell is validated against its own
  // section's DECLARED rows/columns before it can become an entry — a cell
  // whose row or column doesn't match anything the model itself declared is
  // hallucinated and gets rejected, not guessed into shape. This structurally
  // caps entries at (rows × columns) per section — no amount of over-eager
  // model output can produce more real entries than there are grid cells.
  const rejected: RejectedCell[] = [];
  let declaredCellCount = 0;
  // Cells the model returned WITH text. Measured live: this model lists
  // empty intersections too (33 of 55 in one run, all `rawText: ""`), so
  // counting every returned cell as "populated" would tell the admin the
  // sheet is three times fuller than it is — in a summary whose whole job
  // is to be trusted about completeness.
  let populatedCellCount = 0;
  let offCellCount = 0;
  const declaredRowLabels = new Set<string>();
  const declaredColumnLabels = new Set<string>();
  const seenCellKeys = new Set<string>();
  const seenResolvedKeys = new Set<string>();

  type BuiltEntry = ReturnType<typeof buildEntry>;
  function buildEntry(idx: number, opts: {
    sectionIndex: number;
    rowLabel: string; columnLabel: string; rawText: string;
    classLevel: string; classLevelRaw: string; rowNeedsReview: boolean;
    columnParsed: { startTimeSlot: string; endTimeSlot: string; assumedMeridiem: boolean } | null;
  }) {
    const uncertainFields = new Set<string>();

    const classLevel = normalizeClassValue(opts.classLevel) || opts.classLevel;
    if (!classLevel) uncertainFields.add('classLevel');
    if (opts.rowNeedsReview) uncertainFields.add('classLevel');

    // ── Batch identity comes from the organization, never the photo ────
    // `batchHint` is the leftover row text ("jee even"). It is kept for
    // review and debugging and is NEVER stored as a batch name. The
    // resolver returns an existing batch or nothing at all; there is no
    // third option and no fallback to the hint.
    const rowParsed = parseRowLabel(opts.rowLabel);
    const batchHint = rowParsed?.batch || '';
    const batchResolution = resolveBatchForClass({
      classLevel,
      hint: batchHint,
      batchRules,
    });
    if (!batchResolved(batchResolution.status)) uncertainFields.add('batch');

    const split = splitCellText(opts.rawText);
    const teacherRaw = split.teacherName.replace(/[\s,\-–—]*\d{1,2}\s*$/, '').trim();
    const roomNumber = split.roomNumber;
    const note = split.note;

    const { id: teacherId, name: teacherName, ambiguous: teacherAmbiguous } = matchTeacherName(teacherRaw, teacherList);
    if (!teacherRaw || !teacherId || teacherAmbiguous) uncertainFields.add('teacherName');
    if (roomNumber === null) uncertainFields.add('roomNumber');

    const startTimeSlot = opts.columnParsed?.startTimeSlot || '';
    const endTimeSlot = opts.columnParsed?.endTimeSlot || '';
    if (!opts.columnParsed) {
      uncertainFields.add('startTimeSlot');
      uncertainFields.add('endTimeSlot');
    } else if (opts.columnParsed.assumedMeridiem) {
      // The header printed no AM/PM, so the 12-hour reading was inferred.
      // A usable time, but never presented as if it had been transcribed.
      uncertainFields.add('startTimeSlot');
      uncertainFields.add('endTimeSlot');
    }

    const subject = `Class ${classLevel || opts.classLevelRaw || '?'}${
      batchResolution.batch ? ' · ' + batchResolution.batch : ''
    }`.trim();

    return {
      tempId: `extract-${idx}-${Date.now()}`,
      classLevel,
      classLevelRaw: opts.classLevelRaw,
      // Only ever an EXISTING batch name, or ''. The hint travels beside
      // it, clearly labelled, so the review screen can say "the photo said
      // 'jee even'" without that text ever becoming an identity.
      batch: batchResolution.batch,
      // The multi-select form. One class can run for several batches at
      // once (a combined session), so the review screen edits a LIST and
      // `batch` stays as its first element for every caller and query that
      // still reads the single field.
      batches: batchResolution.batch ? [batchResolution.batch] : [],
      batchHint,
      batchStatus: batchResolution.status,
      availableBatches: batchResolution.availableBatches,
      batchSuggestions: batchResolution.suggestions,
      startTimeSlot,
      endTimeSlot,
      roomNumber,
      teacherId: teacherId || '',
      teacherName: teacherName || teacherRaw,
      note,
      subject,
      confidence: (uncertainFields.size > 0 ? 'low' : 'high') as 'high' | 'low',
      needsReview: uncertainFields.size > 0,
      uncertainFields: Array.from(uncertainFields),
      // ── Source evidence ─────────────────────────────────────────────
      // Enough to answer "why is this entry here, and where did each
      // value come from?" without re-running the model. `source.rawText`
      // is the transcription BEFORE any splitting or matching, so a
      // resolved teacher can always be checked against the printed cell —
      // which is the question nobody could answer when "Abhigyan sir 8"
      // surfaced as "Archit sir / room 4".
      source: {
        sectionIndex: opts.sectionIndex,
        rowLabel: opts.rowLabel,
        columnLabel: opts.columnLabel,
        rawText: opts.rawText,
        teacherRaw,
        status: (uncertainFields.size === 0
          ? 'resolved'
          : 'needs-review') as 'resolved' | 'needs-review',
      },
    };
  }

  const entries: BuiltEntry[] = [];
  const sections = Array.isArray(raw?.sections) ? raw.sections : [];

  sections.forEach((section, sectionIdx) => {
    const declaredRows: string[] = Array.isArray(section?.rows) ? section.rows.map((r: any) => String(r ?? '')) : [];
    const declaredColumns: string[] = Array.isArray(section?.columns) ? section.columns.map((c: any) => String(c ?? '')) : [];
    declaredRows.forEach((r) => declaredRowLabels.add(`${sectionIdx}|${normalizeForMatch(r)}`));
    declaredColumns.forEach((c) => declaredColumnLabels.add(`${sectionIdx}|${normalizeForMatch(c)}`));
    const rowByNorm = new Map(declaredRows.map((r) => [normalizeForMatch(r), r]));
    const columnByNorm = new Map(declaredColumns.map((c) => [normalizeForMatch(c), c]));

    // Parse each declared row/column ONCE (not per-cell) so every cell under
    // the same row/column resolves identically — no per-cell drift.
    const rowParseCache = new Map(declaredRows.map((r) => [r, parseRowLabel(r)]));
    const columnParseCache = new Map(declaredColumns.map((c) => [c, parseTimeRangeLabel(c)]));

    const cells = Array.isArray(section?.cells) ? section.cells : [];
    cells.forEach((cell: any) => {
      declaredCellCount += 1;
      const rowRaw = cell?.row !== undefined && cell?.row !== null ? String(cell.row) : '';
      const columnRaw = cell?.column !== undefined && cell?.column !== null ? String(cell.column) : '';
      const rawText = cell?.rawText !== undefined && cell?.rawText !== null ? String(cell.rawText) : '';

      const matchedRow = rowByNorm.get(normalizeForMatch(rowRaw));
      const matchedColumn = columnByNorm.get(normalizeForMatch(columnRaw));

      if (!matchedRow || !matchedColumn) {
        rejected.push({ row: rowRaw, column: columnRaw, rawText, reason: 'row/column not declared in this section (hallucinated coordinate)' });
        return;
      }
      if (!rawText.trim()) {
        rejected.push({ row: rowRaw, column: columnRaw, rawText, reason: 'blank cell' });
        return;
      }
      populatedCellCount += 1;

      const cellKey = `${sectionIdx}|${normalizeForMatch(matchedRow)}|${normalizeForMatch(matchedColumn)}`;
      if (seenCellKeys.has(cellKey)) {
        rejected.push({ row: rowRaw, column: columnRaw, rawText, reason: 'duplicate cell (same row+column already used)' });
        return;
      }

      // A closure marker states there is NO class here. It used to pass
      // `looksLikeScheduleCell` — one short word, no prose — and became an
      // entry taught by a teacher named "OFF". Counted, not dropped
      // silently, so the review screen can say how many were ignored.
      if (isOffCell(rawText)) {
        offCellCount += 1;
        return;
      }

      if (!looksLikeScheduleCell(rawText)) {
        rejected.push({ row: rowRaw, column: columnRaw, rawText, reason: 'looks like a note/announcement, not a teacher allocation' });
        return;
      }

      // parseRowLabel always returns a row now. A label with no readable
      // class number ("Foundation", "NEET Dropper") yields an empty
      // classLevel flagged for review, instead of deleting every cell in
      // that row without telling anyone.
      const rowParsed = rowParseCache.get(matchedRow) as ReturnType<typeof parseRowLabel>;

      seenCellKeys.add(cellKey);
      const entry = buildEntry(entries.length, {
        sectionIndex: sectionIdx,
        rowLabel: matchedRow,
        columnLabel: matchedColumn,
        rawText,
        classLevel: rowParsed.classLevel,
        classLevelRaw: matchedRow,
        rowNeedsReview: rowParsed.needsReview,
        columnParsed: columnParseCache.get(matchedColumn) || null,
      });

      // Cross-section duplicate guard: two different declared coordinates
      // that still resolve to the exact same real schedule slot.
      //
      // ── Only FULLY RESOLVED entries may be deduplicated ────────────────
      // The key is built from resolved fields, so an entry missing its
      // times degenerates to `class|batch|||teacher|null` — identical for
      // every time-less cell in the same row. Measured on a four-column
      // row whose headers carried no AM/PM: four real classes collapsed to
      // two, and a row of one teacher collapsed to a single entry. That is
      // the "only one class extracted" report, and it was LOUDEST exactly
      // when the header format was unusual, i.e. when the admin could least
      // afford to lose rows. An entry that could not be resolved is
      // therefore keyed by its grid coordinate, which is unique by
      // construction, so it always survives to the review screen where the
      // admin can complete it.
      const fullyResolved = Boolean(entry.startTimeSlot && entry.endTimeSlot && entry.teacherId);
      const resolvedKey = fullyResolved
        ? `${entry.classLevel}|${entry.batch}|${entry.startTimeSlot}|${entry.endTimeSlot}|${entry.teacherId}|${entry.roomNumber}`
        : `coord:${cellKey}`;
      if (seenResolvedKeys.has(resolvedKey)) {
        rejected.push({ row: rowRaw, column: columnRaw, rawText, reason: 'duplicate resolved schedule slot' });
        return;
      }
      seenResolvedKeys.add(resolvedKey);
      entries.push(entry);
    });
  });

  const modelWarnings = Array.isArray(raw?.warnings) ? raw.warnings : [];
  // Blank cells are not a problem worth reporting: the model returns them
  // routinely and dropping them is the correct behaviour, not a loss.
  const meaningfulRejections = rejected.filter((r) => r.reason !== 'blank cell');
  const rejectionSummary =
    meaningfulRejections.length > 0
      ? [`${meaningfulRejections.length} extracted cell(s) were rejected (not shown) — see meta.rejected for detail.`]
      : [];

  // ── What was detected, so nobody has to infer it ─────────────────────
  // The old response reported `totalFound` and nothing about the GRID, so
  // one entry out of a 23x8 timetable looked the same as one entry out of a
  // one-class day. These counts are what let the review screen say which
  // it was — and what `extractionLooksIncomplete` reasons over.
  const summary: ExtractionSummary = {
    sections: Array.isArray(raw?.sections) ? raw.sections.length : 0,
    rowLabels: declaredRowLabels.size,
    timeColumns: declaredColumnLabels.size,
    populatedCells: populatedCellCount,
    offCells: offCellCount,
    rejectedCells: meaningfulRejections.length,
    entries: entries.length,
    needsReview: entries.filter((e) => e.needsReview).length,
    resolved: entries.filter((e) => !e.needsReview).length,
    needsBatchSelection: entries.filter((e) => !batchResolved(e.batchStatus)).length,
  };
  const incomplete = extractionLooksIncomplete(summary);

  const batchWarnings =
    summary.needsBatchSelection > 0
      ? [
          `${summary.needsBatchSelection} class(es) could not be matched to one of your existing ` +
            `batches. Pick the batch for each before saving — batches are never created from the photo.`,
        ]
      : [];

  const incompleteWarnings = incomplete
    ? [
        `Only ${summary.populatedCells} filled cell(s) were read from a ${summary.rowLabels}-row × ` +
          `${summary.timeColumns}-column grid. This reading looks incomplete — check it against the ` +
          `photo before saving, and re-upload a sharper image if classes are missing.`,
      ]
    : [];

  console.log('[schedule/extract-image] extraction summary', { ...summary, incomplete });

  return {
    imageUrl,
    scheduleDate,
    scheduleDateNeedsReview,
    entries,
    warnings: [...storageWarnings, ...incompleteWarnings, ...batchWarnings, ...modelWarnings, ...rejectionSummary],
    summary,
    // The organization's real class -> batch map, so the review screen can
    // offer EXISTING batches to choose from. Empty without an organization
    // context, in which case the schedule is still shown and the batch is
    // simply not resolvable yet.
    batchesByClass: batchRules ?? {},
    // Advisory to the client: the review screen refuses one-click save
    // while this is set, so a reading that stopped early cannot be
    // committed as if it were the whole timetable.
    requiresReview: incomplete || summary.needsReview > 0 || summary.needsBatchSelection > 0,
    incomplete,
    meta: {
      declaredCells: declaredCellCount,
      totalFound: entries.length,
      needsReviewCount: summary.needsReview,
      rejectedCount: meaningfulRejections.length,
      offCells: offCellCount,
      rejected,
      image: imageDiagnostics,
    },
  };
}
