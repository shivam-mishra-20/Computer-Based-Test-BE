/**
 * Chunk question extraction for Smart Import: one ~1200-char text chunk in,
 * structured questions out, through the AI gateway's fast task.
 *
 * Formerly ollamaService.ts (local qwen3:8b via Ollama, or NVIDIA when the
 * caller passed provider:'nvidia'). Both were removed on 2026-10-31; the
 * legacy `provider` option is accepted and ignored so older clients keep
 * working.
 */

import { ai, pickModel } from '../ai';

export interface ChunkQuestion {
  question: string;
  options: string[];          // empty array if not MCQ
  answer: string;             // correct option text or answer text
  question_type: 'mcq' | 'truefalse' | 'fill' | 'short' | 'long' | 'assertionreason' | 'integer';
  subject: string;
  topic_name: string;
  chapter_name: string;
  class: string;
  board: string;
  difficulty: 'easy' | 'medium' | 'hard';
}

interface ChunkResponse {
  questions: ChunkQuestion[];
}

/**
 * Build a compact, token-efficient extraction prompt.
 * Chunk should be ~1200 chars max to stay within context.
 */
function buildPrompt(
  chunk: string,
  context: { subject?: string; chapter?: string; class?: string; board?: string }
): string {
  const subject = context.subject || 'Unknown';
  const chapter = context.chapter || 'General';
  const cls = context.class || 'Unknown';
  const board = context.board || 'CBSE';

  return `Extract ALL exam questions from the text. Return ONLY valid JSON.

JSON schema:
{"questions":[{"question":"string","options":["a","b","c","d"],"answer":"string","question_type":"mcq|truefalse|fill|short|long|assertionreason|integer","subject":"${subject}","topic_name":"string","chapter_name":"${chapter}","class":"${cls}","board":"${board}","difficulty":"easy|medium|hard"}]}

Rules:
- options: array of strings (MCQ/TrueFalse), else []
- answer: correct option text for MCQ, or answer text
- question_type: mcq if 4 options, truefalse if 2, fill if blanks, short/long otherwise
- Extract subject/topic/chapter from headings in the text if visible
- difficulty: easy/medium/hard based on complexity
- MATH FORMATTING (CRITICAL): ALL math expressions MUST be wrapped in $ delimiters
  - Inline math: $expression$ (e.g., $x^2 + y^2 = z^2$)
  - Display math: $$expression$$ for standalone equations
  - Matrices: $\begin{bmatrix} a & b \\ c & d \end{bmatrix}$
  - Never output bare LaTeX commands outside $ delimiters
  - Convert Unicode: × → $\times$, ² → $^{2}$, √ → $\sqrt{}$, ÷ → $\div$, ≠ → $\neq$, ≤ → $\leq$, ≥ → $\geq$, α → $\alpha$, β → $\beta$, π → $\pi$
  - Fractions: $\frac{a}{b}$, integrals: $\int_a^b f(x)dx$

TEXT:
${chunk}

JSON:`;
}

/**
 * Extract questions from a single chunk. Returns [] on any failure: one bad
 * chunk must not sink a whole import (the caller reports the count it got).
 */
export async function extractQuestionsFromChunk(
  chunk: string,
  context: {
    subject?: string;
    chapter?: string;
    class?: string;
    board?: string;
    startPage?: number;
    /** Legacy (nvidia | ollama). Ignored: the gateway routes every call. */
    provider?: string;
  }
): Promise<ChunkQuestion[]> {
  const prompt = buildPrompt(chunk, context);
  try {
    const parsed = await ai.chatJSON<ChunkResponse>([{ role: 'user', content: prompt }], {
      model: pickModel('fast'),
      temperature: 0,
      maxTokens: 4096,
      label: 'import-extract',
      feature: 'smart_import',
    });
    if (!Array.isArray(parsed?.questions)) return [];
    return parsed.questions.filter((q) => q && typeof q.question === 'string' && q.question.trim());
  } catch (error) {
    console.error('[import-extract] extraction error:', error instanceof Error ? error.message : error);
    return [];
  }
}

/**
 * Wrap bare LaTeX in $ delimiters and convert Unicode math symbols.
 * Catches cases where the model outputs valid LaTeX but forgets the delimiters.
 */
function normalizeMath(text: string): string {
  if (!text) return text;
  // Wrap \begin{...}...\end{...} blocks not already in $
  text = text.replace(/(?<!\$)(\\begin\{[^}]+\}[\s\S]*?\\end\{[^}]+\})(?!\$)/g, '$$$1$$');
  // Wrap isolated LaTeX commands not already delimited
  text = text.replace(
    /(?<!\$)(\\(?:frac|sqrt|int|sum|prod|lim|alpha|beta|gamma|delta|pi|theta|lambda|mu|sigma|omega|times|div|pm|mp|leq|geq|neq|approx|infty|partial|nabla|cdot|ldots|forall|exists|in|notin|subset|cup|cap|mathbf|mathrm|text|overline|hat|vec|bar)\b[^$\n]*?)(?!\$)/g,
    '$$$1$$'
  );
  // Unicode math characters
  text = text.replace(/(?<!\$)×(?!\$)/g, ' $\\times$ ');
  text = text.replace(/(?<!\$)÷(?!\$)/g, ' $\\div$ ');
  text = text.replace(/(?<!\$)≠(?!\$)/g, ' $\\neq$ ');
  text = text.replace(/(?<!\$)≤(?!\$)/g, ' $\\leq$ ');
  text = text.replace(/(?<!\$)≥(?!\$)/g, ' $\\geq$ ');
  text = text.replace(/(?<!\$)²(?!\$)/g, '$^{2}$');
  text = text.replace(/(?<!\$)³(?!\$)/g, '$^{3}$');
  text = text.replace(/(?<!\$)½(?!\$)/g, '$\\frac{1}{2}$');
  text = text.replace(/(?<!\$)¼(?!\$)/g, '$\\frac{1}{4}$');
  text = text.replace(/(?<!\$)¾(?!\$)/g, '$\\frac{3}{4}$');
  // Clean up accidental triple-dollar signs
  text = text.replace(/\${3,}/g, '$$');
  return text;
}

/**
 * Map a ChunkQuestion to the ExtractedQuestion interface used throughout the app.
 */
export function mapChunkQuestionToExtracted(
  q: ChunkQuestion,
  index: number,
  startPage: number
): {
  text: string;
  type: 'mcq' | 'truefalse' | 'fill' | 'short' | 'long' | 'assertionreason' | 'integer';
  options?: Array<{ text: string; isCorrect: boolean }>;
  correctAnswerText?: string;
  questionNumber: string;
  subject: string;
  topic: string;
  chapter: string;
  difficulty: 'easy' | 'medium' | 'hard';
  confidence: number;
  needsReview: boolean;
  pageNumber: number;
} {
  let options: Array<{ text: string; isCorrect: boolean }> | undefined;
  let correctAnswerText: string | undefined;

  if ((q.question_type === 'mcq' || q.question_type === 'truefalse') && q.options?.length > 0) {
    options = q.options.map(opt => ({
      text: normalizeMath(opt),
      isCorrect: opt.trim() === (q.answer || '').trim(),
    }));
  } else {
    correctAnswerText = q.answer ? normalizeMath(q.answer) : undefined;
  }
  // No option matched the model's answer: leave the key EMPTY and flag the
  // question for review. This used to mark option A correct with
  // needsReview:false, planting a wrong answer key straight into the bank.
  const unmatchedKey = !!options && options.length > 0 && options.every((o) => !o.isCorrect);

  const difficulty: 'easy' | 'medium' | 'hard' =
    ['easy', 'medium', 'hard'].includes(q.difficulty) ? q.difficulty : 'medium';

  return {
    text: normalizeMath(q.question.trim()),
    type: q.question_type || 'short',
    options,
    correctAnswerText,
    questionNumber: `${index + 1}`,
    subject: q.subject || 'Unknown',
    topic: q.topic_name || q.chapter_name || 'General',
    chapter: q.chapter_name || 'General',
    difficulty,
    confidence: unmatchedKey ? 0.5 : 0.85,
    needsReview: unmatchedKey,
    pageNumber: startPage,
  };
}

