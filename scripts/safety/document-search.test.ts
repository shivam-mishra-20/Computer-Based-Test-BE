/**
 * Document search (services/rag) — the lexical BM25 retriever that replaced
 * the NVIDIA embedding + reranker on 2026-10-31. It grounds the PPT pipeline
 * in the teacher's own uploaded material.
 *
 *   1. Ranking (pure): the relevant chunk ranks first; stop-words and
 *      punctuation do not score; no shared term = no result; deterministic.
 *   2. Store (real MongoDB): index → retrieve → node ids → delete, idempotent
 *      re-index, one generation never retrieves another's chunks, and a row
 *      written before the change loses its NVIDIA vector when re-indexed.
 *
 * Part 2 needs a database and refuses every one except `test` or a name
 * marked scratch:
 *   npx ts-node --transpile-only scripts/safety/document-search.test.ts --uri <mongodb uri of test>
 * Without --uri only part 1 runs.
 */
/* eslint-disable @typescript-eslint/no-explicit-any, @typescript-eslint/no-var-requires */
import dns from 'dns';
import mongoose from 'mongoose';

process.env.REDIS_ENABLED = 'false';
const { bm25Scores, tokenize } = require('../../src/services/rag/retriever');

let checks = 0;
let failures = 0;
function check(label: string, ok: boolean, detail = '') {
  checks++;
  if (ok) console.log(`  ✓ ${label}`);
  else {
    failures++;
    console.log(`  ✗ ${label}${detail ? `\n      ${detail}` : ''}`);
  }
}

const DOCS = [
  "Newton's second law: the rate of change of momentum equals the applied force, F = ma.",
  'Photosynthesis converts light energy into chemical energy in chloroplasts.',
  'Impulse is the product of force and time and equals the change in momentum.',
  'The French Revolution began in 1789 with the storming of the Bastille.',
];

async function main() {
  console.log('\n1. Ranking');
  const s1 = bm25Scores('force and change in momentum', DOCS);
  const order = s1.map((s: number, i: number) => [s, i]).sort((a: number[], b: number[]) => b[0] - a[0]).map((x: number[]) => x[1]);
  check('physics chunks outrank unrelated ones', order.slice(0, 2).sort().join(',') === '0,2' && s1[1] === 0 && s1[3] === 0, JSON.stringify(s1));
  check('stop-words and punctuation are not terms', tokenize("The force, and the momentum!").join(' ') === 'force momentum');
  check('no shared term → score 0', bm25Scores('chlorophyll pigment', DOCS.slice(2)).every((s: number) => s === 0));
  check('deterministic', JSON.stringify(bm25Scores('momentum', DOCS)) === JSON.stringify(bm25Scores('momentum', DOCS)));
  check('Unicode (Devanagari) text is tokenized, not dropped', tokenize('बल और संवेग').length === 3, JSON.stringify(tokenize('बल और संवेग')));
  check('a term in every chunk still ranks a denser chunk higher', (() => {
    const s = bm25Scores('energy', ['energy energy light', 'energy of motion and heat transfer in systems']);
    return s[0] > s[1];
  })());

  const i = process.argv.indexOf('--uri');
  const uri = i >= 0 ? process.argv[i + 1] : '';
  if (!uri) {
    console.log('\n2. Store — skipped (no --uri)');
  } else {
    const name = (uri.match(/^mongodb(?:\+srv)?:\/\/[^/]+\/([^?]+)/) || [])[1] || '';
    if (!(name === 'test' || /scratch/.test(name))) throw new Error(`TEST ABORTED — UNSAFE DATABASE "${name}" (only test or *scratch*)`);
    if (uri.startsWith('mongodb+srv://')) dns.setServers(['8.8.8.8', '1.1.1.1']);
    mongoose.set('autoIndex', false);
    mongoose.set('autoCreate', false);
    require('../../src/core/tenancy').registerTenancy();
    await mongoose.connect(uri, { autoIndex: false, autoCreate: false });
    const db = mongoose.connection.db!;
    if (db.databaseName !== name) throw new Error('TEST ABORTED — connected to an unexpected database');
    const RagChunk = require('../../src/models/RagChunk').default;
    const { indexChunks, retrieveChunks, retrieveNodeIds, deleteScope } = require('../../src/services/rag');
    const coll = RagChunk.collection.collectionName;
    const existed = (await db.listCollections({ name: coll }).toArray()).length > 0;
    const run = `docsearch-${Date.now().toString(36)}`;
    const A = `${run}-a`;
    const B = `${run}-b`;
    const { withoutTenantScope } = require('../../src/core/tenancy/context');
    try {
      console.log(`\n2. Store (database "${name}")`);
      await withoutTenantScope('test:document-search', async () => {
        const chunks = DOCS.map((text, k) => ({ chunkId: `c${k}`, text, nodeIds: [`n${k}`, k % 2 ? 'shared' : `m${k}`], meta: { page: k + 1 } }));
        check('indexes a generation\'s chunks', (await indexChunks(A, chunks)) === 4 && (await RagChunk.countDocuments({ scopeId: A })) === 4);
        await indexChunks(A, chunks);
        check('re-indexing is idempotent (no duplicates)', (await RagChunk.countDocuments({ scopeId: A })) === 4);
        await indexChunks(B, [{ chunkId: 'x', text: 'Momentum and force in a different lecture', nodeIds: ['other'], meta: {} }]);
        const top = await retrieveChunks(A, 'force and change in momentum', 2);
        check('retrieves the relevant chunks, ranked', top.length === 2 && ['c0', 'c2'].includes(top[0].chunkId) && top[0].score >= top[1].score, JSON.stringify(top.map((t: any) => t.chunkId)));
        check('never returns another generation\'s chunks', top.every((t: any) => t.chunkId !== 'x'));
        const ids = await retrieveNodeIds(A, 'momentum', 6);
        check('node ids are deduplicated', new Set(ids).size === ids.length && ids.length > 0, JSON.stringify(ids));
        check('a query with no shared term returns nothing', (await retrieveChunks(A, 'Bastille revolution 1789 photosynthesis', 6)).every((t: any) => ['c1', 'c3'].includes(t.chunkId)));
        await db.collection(coll).updateOne({ scopeId: A, chunkId: 'c0' }, { $set: { embedding: [0.1, 0.2, 0.3] } });
        await indexChunks(A, chunks.slice(0, 1));
        const c0: any = await db.collection(coll).findOne({ scopeId: A, chunkId: 'c0' });
        check('a pre-2026-10-31 NVIDIA vector is removed on re-index', c0 && c0.embedding === undefined);
        await deleteScope(A);
        check('deleting a generation removes only its chunks', (await RagChunk.countDocuments({ scopeId: A })) === 0 && (await RagChunk.countDocuments({ scopeId: B })) === 1);
      });
    } finally {
      await db.collection(coll).deleteMany({ scopeId: { $in: [A, B] } }).catch(() => undefined);
      if (!existed) await db.collection(coll).drop().catch(() => undefined);
      await mongoose.disconnect();
    }
  }

  console.log(`\n${failures ? '✗ FAILED' : '✓ PASSED'} — ${checks - failures}/${checks} checks\n`);
  process.exit(failures ? 1 : 0);
}

main().catch(async (err) => {
  console.error('\nharness error:', err?.message || err);
  await mongoose.disconnect().catch(() => undefined);
  process.exit(1);
});
