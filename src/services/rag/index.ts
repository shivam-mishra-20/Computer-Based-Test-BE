/**
 * Modular RAG for AI features — currently consumed ONLY by the PPT pipeline,
 * deliberately feature-agnostic so other tools can reuse it later:
 *
 *   Semantic chunks → MongoDB (RagChunk, scoped per generation) →
 *   BM25 retriever → grounding node ids
 *
 * Lexical and local since 2026-10-31 (NVIDIA embeddings/reranker removed):
 * one lecture's graph is tens of chunks, where BM25 is competitive, costs no
 * quota, and keeps student material on the server.
 */
export { indexChunks, retrieveChunks, retrieveNodeIds, deleteScope, bm25Scores } from './retriever';
export type { RagIndexableChunk, RetrievedChunk } from './types';
