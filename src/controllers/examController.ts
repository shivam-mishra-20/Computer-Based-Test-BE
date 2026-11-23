import { Request, Response } from 'express';
import { Types } from 'mongoose';
import { assignExam, createExam, createQuestion, deleteExam, deleteQuestion, getExam, listExams, listGeneralBankQuestions, listQuestions, updateExam, updateQuestion, createBlueprint, listBlueprints, updateBlueprint, deleteBlueprint, createExamFromPaper } from '../services/examService';
import { logAudit } from '../utils/logger';
import { tenantScope } from '../core/tenancy';
import type { GeneratedPaperResult } from '../services/aiService';
import { AnswerKeyError } from '../services/questionAnswerKey';
import {
  wantsSharedBank,
  withSharedChapters,
  withSharedPage,
  withSharedTopics,
} from '../services/questionBank/sharedBank';

/** 400 body; an answer-key refusal also lists the offending questions. */
function badRequest(err: any, fallback: string) {
  if (err instanceof AnswerKeyError) return { message: err.message, code: err.code, issues: err.issues };
  return { message: err?.message || fallback };
}

export const createQuestionCtrl = async (req: Request, res: Response) => {
  try {
    const createdBy = new Types.ObjectId((req as any).user.id);
    const q = await createQuestion({ ...req.body, createdBy });
    res.status(201).json(q);
  } catch (err: any) {
    res.status(400).json(badRequest(err, 'Failed to create question'));
  }
};

export const listQuestionsCtrl = async (req: Request, res: Response) => {
  const { q, subject, topic, difficulty, limit = '50', skip = '0', bank } = req.query as any;
  // ?bank=general lists the general `Question` collection itself — where
  // POST /exams/questions has always written, but which the default listing
  // below (imported + class banks) never included, so those questions could
  // not be seen, edited or moved anywhere.
  if (bank === 'general') {
    const result = await listGeneralBankQuestions(
      { text: q ? String(q) : undefined, subject, topic, difficulty },
      parseInt(limit, 10),
      parseInt(skip, 10),
    );
    return res.json(result);
  }
  const filter: any = {};
  if (q) filter.text = { $regex: q, $options: 'i' };
  if (subject) filter['tags.subject'] = subject;
  if (topic) filter['tags.topic'] = topic;
  if (difficulty) filter['tags.difficulty'] = difficulty;
  const result = await listQuestions(filter, parseInt(limit, 10), parseInt(skip, 10));
  res.json(result);
};

export const updateQuestionCtrl = async (req: Request, res: Response) => {
  try {
    const q = await updateQuestion(req.params.id, req.body);
    if (!q) return res.status(404).json({ message: 'Question not found' });
    res.json(q);
  } catch (err: any) {
    if (err instanceof AnswerKeyError) return res.status(400).json(badRequest(err, 'Failed to update question'));
    throw err;
  }
};

export const deleteQuestionCtrl = async (req: Request, res: Response) => {
  const deleted = await deleteQuestion(req.params.id);
  if (!deleted) return res.status(404).json({ message: 'Question not found' });
  res.json({ message: 'Question deleted' });
};

export const createExamCtrl = async (req: Request, res: Response) => {
  try {
    const createdBy = new Types.ObjectId((req as any).user.id);
  const exam = await createExam({ ...req.body, createdBy });
  await logAudit((req as any).user?.id, 'admin.exam.create', String(exam._id), { title: exam.title });
    res.status(201).json(exam);
  } catch (err: any) {
    res.status(400).json(badRequest(err, 'Failed to create exam'));
  }
};

export const updateExamCtrl = async (req: Request, res: Response) => {
  try {
    const exam = await updateExam(req.params.id, req.body);
    if (!exam) return res.status(404).json({ message: 'Exam not found' });
    await logAudit((req as any).user?.id, 'admin.exam.update', String(exam._id), { patch: req.body });
    res.json(exam);
  } catch (err: any) {
    res.status(400).json(badRequest(err, 'Failed to update exam'));
  }
};

export const getExamCtrl = async (req: Request, res: Response) => {
  const exam = await getExam(req.params.id);
  if (!exam) return res.status(404).json({ message: 'Exam not found' });
  res.json(exam);
};

export const listExamsCtrl = async (req: Request, res: Response) => {
  const { title, createdBy, isPublished, limit = '50', skip = '0' } = req.query as any;
  const authUser = (req as any).user;
  const filter: any = {};
  if (title) filter.title = { $regex: title, $options: 'i' };
  if (isPublished !== undefined) filter.isPublished = isPublished === 'true';
  // Teachers may only list their own exams; admins see all (and may still scope
  // to a specific author via ?createdBy=). Without this a teacher's list returns
  // every teacher's exams.
  if (authUser?.role === 'teacher') {
    filter.createdBy = authUser.id;
  } else if (createdBy) {
    filter.createdBy = createdBy;
  }
  const result = await listExams(filter, parseInt(limit, 10), parseInt(skip, 10));
  res.json(result);
};

export const deleteExamCtrl = async (req: Request, res: Response) => {
  const deleted = await deleteExam(req.params.id);
  if (!deleted) return res.status(404).json({ message: 'Exam not found' });
  await logAudit((req as any).user?.id, 'admin.exam.delete', String(req.params.id));
  res.json({ message: 'Exam deleted' });
};

export const assignExamCtrl = async (req: Request, res: Response) => {
  // groups can be batch or classLevel labels, UI can choose which to send
  const { users, groups } = req.body as { users?: string[]; groups?: string[] };
  const exam = await assignExam(req.params.id, users, groups);
  if (!exam) return res.status(404).json({ message: 'Exam not found' });
  await logAudit((req as any).user?.id, 'admin.exam.assign', String(exam._id), { users, groups });
  res.json(exam);
};

// Blueprint CRUD
export const createBlueprintCtrl = async (req: Request, res: Response) => {
  try {
    const owner = new Types.ObjectId((req as any).user.id);
    const bp = await createBlueprint({ ...req.body, owner });
    res.status(201).json(bp);
  } catch (err: any) {
    res.status(400).json({ message: err.message || 'Failed to create blueprint' });
  }
};

export const listBlueprintsCtrl = async (req: Request, res: Response) => {
  const owner = new Types.ObjectId((req as any).user.id);
  const items = await listBlueprints(owner);
  res.json({ items, total: items.length });
};

export const updateBlueprintCtrl = async (req: Request, res: Response) => {
  const owner = new Types.ObjectId((req as any).user.id);
  const bp = await updateBlueprint(req.params.id, owner, req.body);
  if (!bp) return res.status(404).json({ message: 'Blueprint not found' });
  res.json(bp);
};

export const deleteBlueprintCtrl = async (req: Request, res: Response) => {
  const owner = new Types.ObjectId((req as any).user.id);
  await deleteBlueprint(req.params.id, owner);
  res.json({ message: 'Blueprint deleted' });
};

// Create exam from generated paper
export const createExamFromPaperCtrl = async (req: Request, res: Response) => {
  try {
    const { paper, options } = req.body as { paper: GeneratedPaperResult; options?: any };
    if (!paper || !paper.sections) return res.status(400).json({ message: 'paper is required' });
    const createdBy = new Types.ObjectId((req as any).user.id);
    const exam = await createExamFromPaper(paper, createdBy, options || {});
    res.status(201).json(exam);
  } catch (err: any) {
    res.status(400).json(badRequest(err, 'Failed to create exam from paper'));
  }
};

// Get topics/chapters for selection (enhanced for paper creation)
export const getTopicsCtrl = async (req: Request, res: Response) => {
  try {
    const { subject, class: className, board } = req.query as { subject?: string; class?: string; board?: string };
    if (!className) return res.status(400).json({ message: 'class is required' });
    const { getClassQuestionModel } = await import('../models/ClassQuestion');
    const ClassQuestion = getClassQuestionModel(className);

    // Scoped by organization explicitly. The tenancy plugin filters reads only
    // under `enforce`, and the per-class question collections are shared across
    // every institute — without this, one organization's teacher browsing a
    // class sees another institute's question bank.
    const filter: any = { isActive: true, ...tenantScope() };
    if (subject) filter.subject = subject;
    if (board) filter.board = board;

    // Group by chapter/topic for this class-only collection
    const topics = await ClassQuestion.aggregate([
      { $match: filter },
      {
        $group: {
          _id: { subject: '$subject', topic: '$topic', chapter: '$chapter', board: '$board' },
          count: { $sum: 1 },
        },
      },
      { $sort: { '_id.chapter': 1, '_id.topic': 1 } },
    ]);

    const ownTopics = topics.map((t) => ({
      subject: t._id.subject,
      topic: t._id.topic,
      chapter: t._id.chapter,
      board: t._id.board,
      count: t.count,
    }));
    // Pickers that ask (`withShared=1`) also get the shared bank's topics.
    res.json(
      wantsSharedBank(req.query as Record<string, unknown>)
        ? await withSharedTopics(className, req.query as Record<string, unknown>, ownTopics)
        : ownTopics,
    );
  } catch (err: any) {
    res.status(500).json({ message: err.message || 'Failed to fetch topics' });
  }
};

// Get filtered questions for paper creation
export const getQuestionsForPaperCtrl = async (req: Request, res: Response) => {
  try {
    const {
      subject,
      class: className,
      board,
      chapter,
      topic,
      type,
      difficulty,
      isPYQ,
      pyqYear,
      pyqExam,
      limit = '0', // Default to 0 = fetch all
      skip = '0'
    } = req.query as any;
    if (!className) return res.status(400).json({ message: 'class is required' });
    const { getClassQuestionModel } = await import('../models/ClassQuestion');
    const ClassQuestion = getClassQuestionModel(className);

  const ci = (v?: string) => (v && v.trim() ? new RegExp(`^${v.trim().replace(/[.*+?^${}()|[\\]\\]/g, "\\$&")}$`, 'i') : undefined);
  // Scoped by organization explicitly. The tenancy plugin filters reads only
  // under `enforce`, and the per-class question collections are shared across
  // every institute — without this, one organization's teacher browsing a
  // class sees another institute's question bank.
  const filter: any = { isActive: true, ...tenantScope() };
  const subj = ci(subject);
  const top = ci(topic);
  const diff = ci(difficulty);
  const typ = ci(type);
  const brd = ci(board);
  const ch = ci(chapter);
  if (subj) filter.subject = subj;
  if (top) filter.topic = top;
  if (diff) filter.difficulty = diff;
  if (typ) filter.type = typ;
  if (brd) filter.board = brd;
  if (ch) filter.chapter = ch;
  // PYQ filters
  if (isPYQ === 'true' || isPYQ === true) filter.isPYQ = true;
  if (pyqYear && String(pyqYear).trim()) filter.pyqYear = Number(pyqYear);
  const exam = ci(pyqExam);
  if (exam) filter.pyqExam = exam;

    const limitNum = parseInt(limit, 10);
    const skipNum = parseInt(skip, 10);
    
    // Build query - fetch all if limit is 0
    let query = ClassQuestion.find(filter)
      .sort({ chapter: 1, type: 1, createdAt: -1 })
      .lean();
    
    // Only apply limit if > 0
    if (limitNum > 0) {
      query = query.limit(limitNum).skip(skipNum);
    }
    
    const ownQuestions = await query;
    const ownTotal = await ClassQuestion.countDocuments(filter);
    // Pickers that ask (`withShared=1`) also get the shared question bank,
    // after the institute's own questions (limit 0 = everything, as before).
    const { items: questions, total } = wantsSharedBank(req.query as Record<string, unknown>)
      ? await withSharedPage(className, req.query as Record<string, unknown>, {
          items: ownQuestions,
          total: ownTotal,
          skip: skipNum,
          limit: limitNum,
        })
      : { items: ownQuestions, total: ownTotal };

    res.json({
      items: questions,
      total,
      page: limitNum > 0 ? Math.floor(skipNum / limitNum) + 1 : 1,
      pageSize: limitNum > 0 ? limitNum : total,
    });
  } catch (err: any) {
    res.status(500).json({ message: err.message || 'Failed to fetch questions' });
  }
};

// Get distinct chapters available for given class+subject+board
export const getChaptersCtrl = async (req: Request, res: Response) => {
  try {
    const { subject, class: className, board } = req.query as { subject?: string; class?: string; board?: string };
    if (!className) return res.status(400).json({ message: 'class is required' });
    const { getClassQuestionModel } = await import('../models/ClassQuestion');
    const ClassQuestion = getClassQuestionModel(className);

  const ci = (v?: string) => (v && v.trim() ? new RegExp(`^${v.trim().replace(/[.*+?^${}()|[\\]\\]/g, "\\$&")}$`, 'i') : undefined);
  // Scoped by organization explicitly. The tenancy plugin filters reads only
  // under `enforce`, and the per-class question collections are shared across
  // every institute — without this, one organization's teacher browsing a
  // class sees another institute's question bank.
  const filter: any = { isActive: true, ...tenantScope() };
  const subj = ci(subject);
  const brd = ci(board);
  if (subj) filter.subject = subj;
  if (brd) filter.board = brd;

    const chapters = await ClassQuestion.aggregate([
      { $match: filter },
      {
        $group: {
          _id: '$chapter',
          count: { $sum: 1 },
        },
      },
      { $match: { _id: { $ne: null } } },
      { $sort: { _id: 1 } },
    ]);

    const ownChapters = chapters.map((c) => ({ chapter: c._id, count: c.count }));
    // Pickers that ask (`withShared=1`) also get the shared bank's chapters.
    res.json(
      wantsSharedBank(req.query as Record<string, unknown>)
        ? await withSharedChapters(className, req.query as Record<string, unknown>, ownChapters)
        : ownChapters,
    );
  } catch (err: any) {
    res.status(500).json({ message: err.message || 'Failed to fetch chapters' });
  }
};
