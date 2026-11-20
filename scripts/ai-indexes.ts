/**
 * npm run ai:indexes [-- --apply]
 *
 * Build the indexes the AI gateway work (2026-10-31 → 2026-11-03) depends on.
 *
 * ── Why this exists ─────────────────────────────────────────────────────────
 * The existing realm (the legacy /api deployment) connects with
 * `autoIndex: false, autoCreate: false` (config/db.ts): booting must never
 * create collections or build indexes on that database. So on that deployment
 * nothing builds these, and without them:
 *   - idempotency is not enforced under a race (usagerecords, aijobs,
 *     doubttutordrafts, parentsummaries, questionexplanations,
 *     questiontagsuggestions all rely on a UNIQUE index for it);
 *   - AI ledgers and job records never expire (TTL indexes).
 *
 * ── What it touches ─────────────────────────────────────────────────────────
 * NEW collections only, each built from its model's own schema — and on two
 * pre-existing collections exactly one index each:
 *   usagerecords  {orgId, meter, idempotencyKey} unique, partial on a field no
 *                 pre-existing document has (metering idempotency);
 *   usagelocks    {orgId, resource} unique — the metering LOCK only works with
 *                 it: without it concurrent requests each create their own lock
 *                 document and all "hold" it (load test 2026-11-17: 9 of 10
 *                 requests passed a limit of 5). A TTL index is NEVER
 * created on a collection that already holds documents older than its expiry
 * (that would delete them ~60 s later — the 2026-10-28 incident on `test`):
 * such a collection is reported and skipped.
 *
 * Dry run by default: prints the plan and changes nothing. `--apply` builds.
 * Uses MONGO_URI (or --uri). Run it against production ONLY as an approved
 * deploy step, after the backend is deployed.
 *
 *   npx ts-node --transpile-only scripts/ai-indexes.ts               # plan
 *   npx ts-node --transpile-only scripts/ai-indexes.ts --apply       # build
 */
/* eslint-disable @typescript-eslint/no-explicit-any, @typescript-eslint/no-var-requires */
import 'dotenv/config';
import dns from 'dns';
import mongoose from 'mongoose';

const NEW_MODELS = ['AiJob', 'AiAlert', 'AiUsageEvent', 'DoubtTutorDraft', 'ParentSummary', 'QuestionExplanation', 'QuestionTagSuggestion'];
const MODEL_FILES: Record<string, string> = {
  AiJob: '../src/models/AiJob',
  AiAlert: '../src/models/AiAlert',
  AiUsageEvent: '../src/models/AiUsageEvent',
  DoubtTutorDraft: '../src/models/DoubtTutorDraft',
  ParentSummary: '../src/models/ParentSummary',
  QuestionExplanation: '../src/models/QuestionExplanation',
  QuestionTagSuggestion: '../src/models/QuestionTagSuggestion',
  UsageRecord: '../src/models/UsageRecord',
  UsageLock: '../src/models/UsageLock',
};
/** The one index built on each pre-existing collection, matched by its keys. */
const ONLY_INDEX: Record<string, string> = {
  UsageRecord: JSON.stringify({ orgId: 1, meter: 1, idempotencyKey: 1 }),
  UsageLock: JSON.stringify({ orgId: 1, resource: 1 }),
};

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

async function main() {
  const apply = process.argv.includes('--apply');
  const uri = arg('--uri') || process.env.MONGO_URI || '';
  if (!uri) throw new Error('MONGO_URI (or --uri) is required');
  if (uri.startsWith('mongodb+srv://')) dns.setServers(['8.8.8.8', '1.1.1.1']);

  mongoose.set('autoIndex', false);
  mongoose.set('autoCreate', false);
  // The tenancy plugin adds orgId (and its indexes) to every schema, exactly
  // as the server does — so the indexes built here are the server's.
  require('../src/core/tenancy').registerTenancy();
  for (const file of Object.values(MODEL_FILES)) require(file);

  await mongoose.connect(uri, { autoIndex: false, autoCreate: false });
  const db = mongoose.connection.db!;
  console.log(`\nAI indexes — database "${db.databaseName}" — ${apply ? 'APPLY' : 'dry run (no changes)'}\n`);
  const existing = new Set((await db.listCollections({}, { nameOnly: true }).toArray()).map((c) => c.name));

  let planned = 0;
  let built = 0;
  let skipped = 0;
  for (const name of [...NEW_MODELS, ...Object.keys(ONLY_INDEX)]) {
    const model = mongoose.model(name);
    const coll = model.collection.collectionName;
    const exists = existing.has(coll);
    const have = exists ? new Set((await db.collection(coll).indexes()).map((ix: any) => JSON.stringify(ix.key))) : new Set<string>();
    let specs = (model.schema as any).indexes() as Array<[Record<string, unknown>, Record<string, any>]>;
    if (ONLY_INDEX[name]) specs = specs.filter(([keys]) => JSON.stringify(keys) === ONLY_INDEX[name]);

    for (const [keys, options] of specs) {
      const key = JSON.stringify(keys);
      if (have.has(key)) {
        console.log(`  = ${coll.padEnd(24)} ${key} (present)`);
        continue;
      }
      // TTL: never on documents that are already older than the expiry.
      if (exists && typeof options?.expireAfterSeconds === 'number') {
        const field = Object.keys(keys)[0];
        const cutoff = new Date(Date.now() - options.expireAfterSeconds * 1000);
        const wouldDelete = await db.collection(coll).countDocuments({ [field]: { $lt: cutoff } });
        if (wouldDelete > 0) {
          console.log(`  ! ${coll.padEnd(24)} ${key} TTL SKIPPED: ${wouldDelete} existing document(s) are older than the expiry and would be deleted`);
          skipped += 1;
          continue;
        }
      }
      planned += 1;
      console.log(`  + ${coll.padEnd(24)} ${key} ${JSON.stringify(options || {})}${exists ? '' : ' (new collection)'}`);
      if (!apply) continue;
      if (!existing.has(coll)) {
        await db.createCollection(coll).catch((err: any) => {
          if (err?.codeName !== 'NamespaceExists') throw err;
        });
        existing.add(coll);
      }
      await db.collection(coll).createIndex(keys as any, { ...(options || {}), background: true });
      built += 1;
    }
  }
  console.log(`\n${apply ? `built ${built}` : `${planned} index(es) to build`}, ${skipped} skipped${apply ? '' : ' — re-run with --apply to build'}\n`);
  await mongoose.disconnect();
}

main().catch(async (err) => {
  console.error('ai:indexes failed:', err?.message || err);
  await mongoose.disconnect().catch(() => undefined);
  process.exit(1);
});
