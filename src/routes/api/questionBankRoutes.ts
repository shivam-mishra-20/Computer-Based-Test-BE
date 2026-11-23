import { Router, type Request, type Response } from 'express';
import { authMiddleware } from '../../middlewares/authMiddleware';
import { requireStaffPermission } from '../../middlewares/requirePermission';
import { requireModule } from '../../middlewares/requireModule';
import { tenantScope } from '../../core/tenancy';
import { findExamQuestions } from '../../utils/questionSource';
import {
  isInlineImage,
  pipelineBankEnabled,
  pipelineClassSummary,
  pipelineCollectionFor,
  pipelineDatabaseName,
  pipelineFilterOptions,
  pipelineQuestionDetail,
  pipelineQuestionPage,
  readBankFilters,
} from '../../services/questionBank/pipelineBank';

/**
 * /api/question-bank — browsing the question pipeline bank
 * (QUESTION_DATABASE_URI) to build papers.
 *
 * READ-ONLY, staff-only (`questions.read`, the permission the older
 * /api/ai/questions/class/* reads use). Every question picker in the website
 * (test builder) and the mobile app (exam builder, Question Paper, Lecture
 * PPT) reads through these, and so does the platform app's Questions tab
 * (/platform-api — the bank is shared with every institute on the platform).
 * The older class banks are read only to resolve questions that existing
 * exams already use.
 *
 * Filters (query): subject (repeatable/comma list, aliases match: Mathematics
 * finds Maths), chapter (repeatable), topic, board, type, difficulty, origin,
 * isPYQ, pyqExam, pyqYear, hasDiagram, q.
 *
 *   GET  /classes                       classes the bank holds, with counts
 *   GET  /:classLevel/filters           dropdown values with counts (cascading:
 *                                       board → subjects → chapters → topics)
 *   GET  /:classLevel/questions         one page (≤200), book order, diagrams omitted
 *   GET  /:classLevel/questions/:id     one question in full, diagram included
 *   POST /:classLevel/questions/lookup  { ids, withDiagrams? } — questions a paper
 *                                       already uses, from WHICHEVER bank holds
 *                                       them (so editing an older paper still
 *                                       shows its questions); diagrams only
 *                                       with withDiagrams (≤200 ids)
 */
const router = Router();

// Declared on each route (not router.use) so route audits see the guard.
const staffRead = [authMiddleware, requireModule('questionBank'), requireStaffPermission('questions.read')];

function fail(res: Response, err: any, fallback: string) {
  const status = Number(err?.status) >= 400 && Number(err?.status) < 600 ? Number(err.status) : 500;
  if (status >= 500) console.error(`[question-bank] ${fallback}:`, err?.message || err);
  return res.status(status).json({
    success: false,
    message: status >= 500 && !err?.status ? fallback : err?.message || fallback,
    ...(err?.code ? { code: err.code } : {}),
  });
}

router.get('/classes', ...staffRead, async (_req: Request, res: Response) => {
  try {
    if (!pipelineBankEnabled()) {
      return res.status(503).json({
        success: false,
        code: 'QUESTION_BANK_NOT_CONFIGURED',
        message: 'The question bank is not configured on this server',
      });
    }
    const classes = await pipelineClassSummary();
    return res.json({ success: true, data: { bank: pipelineDatabaseName(), classes } });
  } catch (err) {
    return fail(res, err, 'Failed to load the question bank');
  }
});

router.get('/:classLevel/filters', ...staffRead, async (req: Request, res: Response) => {
  try {
    const data = await pipelineFilterOptions(req.params.classLevel, readBankFilters(req.query as Record<string, unknown>));
    return res.json({ success: true, data });
  } catch (err) {
    return fail(res, err, 'Failed to load question filters');
  }
});

router.get('/:classLevel/questions', ...staffRead, async (req: Request, res: Response) => {
  try {
    const data = await pipelineQuestionPage(
      req.params.classLevel,
      readBankFilters(req.query as Record<string, unknown>),
      req.query.page,
      req.query.limit,
    );
    return res.json({ success: true, data });
  } catch (err) {
    return fail(res, err, 'Failed to load questions');
  }
});

router.post('/:classLevel/questions/lookup', ...staffRead, async (req: Request, res: Response) => {
  try {
    const collection = pipelineCollectionFor(req.params.classLevel);
    if (!collection) return res.status(400).json({ success: false, message: 'A class between 1 and 12 is required' });
    const raw: unknown[] = Array.isArray(req.body?.ids) ? req.body.ids : [];
    // `withDiagrams`: keep inline diagrams (printing a paper or building slides
    // needs the figures). They are large, so that form takes at most 200 ids.
    const withDiagrams = req.body?.withDiagrams === true;
    const ids = [...new Set(raw.map(String).filter((id) => /^[a-f0-9]{24}$/i.test(id)))].slice(0, withDiagrams ? 200 : 500);
    if (ids.length === 0) return res.json({ success: true, data: { questions: [], missing: [] } });

    // Exactly how an exam of this class resolves its questions: the class
    // bank, the general bank, then the pipeline bank.
    const found = await findExamQuestions(`Class ${collection.slice(6)}`, ids, { classFilter: tenantScope(), lean: true });
    const questions = found.map((q: any) => {
      const out: any = { ...q, questionBank: q.questionBank || 'legacy' };
      const diagram = q.diagram?.url || q.diagramUrl;
      out.hasDiagram = Boolean(diagram || q.diagram?.svgInline);
      // Inline diagrams are large; unless asked for, the preview endpoint serves them on demand.
      if (!withDiagrams && isInlineImage(out.diagramUrl)) delete out.diagramUrl;
      return out;
    });
    const have = new Set(questions.map((q: any) => String(q._id)));
    return res.json({ success: true, data: { questions, missing: ids.filter((id) => !have.has(id)) } });
  } catch (err) {
    return fail(res, err, 'Failed to load the selected questions');
  }
});

router.get('/:classLevel/questions/:id', ...staffRead, async (req: Request, res: Response) => {
  try {
    if (!/^[a-f0-9]{24}$/i.test(String(req.params.id))) {
      return res.status(404).json({ success: false, message: 'Question not found' });
    }
    let question: any = await pipelineQuestionDetail(req.params.classLevel, req.params.id);
    if (!question) {
      // A question from the older banks (a paper made before the switch).
      const [legacy] = await findExamQuestions(`Class ${pipelineCollectionFor(req.params.classLevel)?.slice(6) || ''}`, [req.params.id], {
        classFilter: tenantScope(),
        lean: true,
      });
      question = legacy ? { ...legacy, questionBank: 'legacy' } : null;
    }
    if (!question) return res.status(404).json({ success: false, message: 'Question not found' });
    return res.json({ success: true, data: question });
  } catch (err) {
    return fail(res, err, 'Failed to load the question');
  }
});

export default router;
