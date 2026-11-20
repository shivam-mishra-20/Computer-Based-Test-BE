/**
 * Retrieval over a generation's knowledge chunks — lexical (BM25), local.
 *
 * Until 2026-10-31 this embedded chunks with NVIDIA's embedding endpoint and
 * re-ordered them with NVIDIA's reranker. Both went with the NVIDIA removal,
 * and none of the approved zero-cost providers offers embeddings on terms
 * suitable for student data. The corpus here is tiny (one lecture's knowledge
 * graph, scoped per generation), which is exactly where BM25 is competitive:
 * no network call, no quota, deterministic, and nothing leaves the server.
 *
 * Same API as before (indexChunks / retrieveChunks / retrieveNodeIds /
 * deleteScope), so the PPT pipeline is unchanged.
 */
import RagChunk from '../../models/RagChunk';
import type { RagIndexableChunk, RetrievedChunk } from './types';

const STOP = new Set(
  'a an and are as at be by for from has have in is it its of on or that the this to was were will with into than then there these those which what when where who how why not no can may also such'.split(' '),
);

export function tokenize(text: string): string[] {
  // \p{M} is kept: Devanagari vowel signs and anusvara are combining MARKS,
  // and stripping them split every Hindi word with a matra into single
  // letters, which were then dropped — Hindi material never matched.
  return String(text || '')
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^\p{L}\p{M}\p{N}\s]/gu, ' ')
    .split(/\s+/)
    .filter((t) => t.length > 1 && !STOP.has(t));
}

/** Okapi BM25 over the given documents. k1/b are the textbook defaults. */
export function bm25Scores(query: string, docs: string[], k1 = 1.2, b = 0.75): number[] {
  const docTokens = docs.map(tokenize);
  const N = docs.length || 1;
  const avgLen = docTokens.reduce((n, d) => n + d.length, 0) / N || 1;
  const df = new Map<string, number>();
  for (const toks of docTokens) for (const t of new Set(toks)) df.set(t, (df.get(t) || 0) + 1);
  const qTerms = [...new Set(tokenize(query))];
  return docTokens.map((toks) => {
    const tf = new Map<string, number>();
    for (const t of toks) tf.set(t, (tf.get(t) || 0) + 1);
    let score = 0;
    for (const q of qTerms) {
      const f = tf.get(q) || 0;
      if (!f) continue;
      const n = df.get(q) || 0;
      const idf = Math.log(1 + (N - n + 0.5) / (n + 0.5));
      score += idf * ((f * (k1 + 1)) / (f + k1 * (1 - b + (b * toks.length) / avgLen)));
    }
    return score;
  });
}

/** Persist a scope's chunks (idempotent per scopeId+chunkId). */
export async function indexChunks(scopeId: string, chunks: RagIndexableChunk[]): Promise<number> {
  if (!chunks.length) return 0;
  const ops = chunks.map((c) => ({
    updateOne: {
      filter: { scopeId, chunkId: c.chunkId },
      update: {
        $set: { scopeId, chunkId: c.chunkId, text: c.text, nodeIds: c.nodeIds, meta: c.meta },
        // Rows written before 2026-10-31 carry NVIDIA vectors; new rows none.
        $unset: { embedding: '' },
      },
      upsert: true,
    },
  }));
  await RagChunk.bulkWrite(ops as any, { ordered: false });
  return chunks.length;
}

/** Top-K chunks for a query within a scope, BM25-ranked. */
export async function retrieveChunks(scopeId: string, query: string, topK = 6): Promise<RetrievedChunk[]> {
  const rows = await RagChunk.find({ scopeId }).select('chunkId text nodeIds meta').lean();
  if (!rows.length) return [];
  const scores = bm25Scores(query, rows.map((r) => r.text));
  return rows
    .map((r, i) => ({ chunkId: r.chunkId, text: r.text, nodeIds: r.nodeIds || [], meta: r.meta, score: scores[i] }))
    .filter((c) => c.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, topK);
}

/** Node ids grounding a query, deduped, retrieval-ranked. */
export async function retrieveNodeIds(scopeId: string, query: string, topK = 6): Promise<string[]> {
  const chunks = await retrieveChunks(scopeId, query, topK);
  const ids: string[] = [];
  for (const c of chunks) {
    for (const id of c.nodeIds) if (!ids.includes(id)) ids.push(id);
  }
  return ids;
}

export async function deleteScope(scopeId: string): Promise<void> {
  await RagChunk.deleteMany({ scopeId }).catch(() => {});
}
