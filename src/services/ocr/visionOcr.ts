/**
 * Page OCR through the AI gateway's vision route.
 *
 * Replaces nvidiaOcr.ts (NVIDIA's nemotron-ocr endpoints, removed 2026-10-31).
 * Same signature: an image in, `{ text }` out, or null when nothing usable
 * came back — callers already treat null as "try the next fallback".
 */
import { ai, pickModel } from '../../ai';

export interface OcrResult {
  text: string;
}

const OCR_PROMPT = `Transcribe ALL text in this page image exactly as printed.
- Keep question numbers, options (A, B, C, D), headings and line breaks.
- Write mathematics in LaTeX between $...$.
- For a figure or diagram write [DIAGRAM: short description].
- Do not summarize, explain, translate or add anything.
Return only the transcription.`;

export async function ocrImage(imageBuffer: Buffer, mimeType: string): Promise<OcrResult | null> {
  try {
    const text = await ai.visionText(OCR_PROMPT, [{ data: imageBuffer, mimeType }], {
      model: pickModel('vision'),
      maxTokens: 4096,
      temperature: 0,
      label: 'ocr-page',
    });
    const trimmed = (text || '').trim();
    return trimmed ? { text: trimmed } : null;
  } catch (err) {
    console.warn('[ocr] vision OCR failed:', (err as Error)?.message);
    return null;
  }
}
