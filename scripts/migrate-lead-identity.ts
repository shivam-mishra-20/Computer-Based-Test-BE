/**
 * One lead per CHILD — the one-time database update (2026-12-02).
 *
 * ── Why ─────────────────────────────────────────────────────────────────────
 * Admissions leads used to be unique on the parent's phone number alone
 * (index `orgId_1_phoneNormalized_1`, unique). A brother or sister enquiring
 * on the same number therefore landed on the first child's lead and
 * overwrote their name and class. Leads are now one per child: phone +
 * `studentKey` (services/agts/childIdentity). The code already behaves safely
 * on an un-migrated database — a sibling is written as a NOTE on the family's
 * lead instead of overwriting it — but siblings only become separate
 * enquiries once this has run.
 *
 * ── What it does (in this order) ────────────────────────────────────────────
 *   1. Fills `studentKey` on every lead that has none, from its student name.
 *      (Leads that already merged two children keep the child they show now;
 *      the other child's next enquiry becomes their own lead.)
 *   2. Builds `family_by_phone`      { orgId, phoneNormalized }
 *   3. Builds `one_lead_per_child`   { orgId, phoneNormalized, studentKey } UNIQUE,
 *      partial on studentKey being a string.
 *   4. Drops the old UNIQUE index on the phone alone — only after 2 and 3 exist,
 *      so lookups by phone stay indexed throughout.
 * Raw driver operations only: no Mongoose models, no autoIndex, nothing else
 * touched. Idempotent — a second run finds nothing to do.
 *
 * ── Safety ──────────────────────────────────────────────────────────────────
 * READ-ONLY BY DEFAULT: connects, reports what it would change, writes
 * nothing. Applying needs `--apply` AND `--db <name>` equal to the database
 * the URI points at, so it cannot run against the wrong database by accident.
 * The URI is LEAD_MIGRATION_URI, else MONGO_URI. Run it once per database that
 * holds leads (the existing system's, and the platform's if it has leads).
 *
 *   npm run migrate:lead-identity:dry
 *   npm run migrate:lead-identity:apply -- --db <database name>
 */

import 'dotenv/config';
import mongoose from 'mongoose';
import { configureDnsForSrv, redactUri } from './safety/lib';
import { studentKeyOf } from '../src/services/agts/childIdentity';

const APPLY = process.argv.includes('--apply');
const dbIndex = process.argv.indexOf('--db');
const CONFIRM_DB = dbIndex > -1 ? String(process.argv[dbIndex + 1] || '') : '';

const FAMILY_INDEX = { name: 'family_by_phone', key: { orgId: 1, phoneNormalized: 1 } };
const CHILD_INDEX = {
  name: 'one_lead_per_child',
  key: { orgId: 1, phoneNormalized: 1, studentKey: 1 },
  options: { unique: true, partialFilterExpression: { studentKey: { $type: 'string' } } },
};

type IndexInfo = { name: string; key: Record<string, number>; unique?: boolean };

/** A unique index on the phone without the child — the one being replaced. */
const isLegacyUnique = (index: IndexInfo) => Boolean(index.unique) && 'phoneNormalized' in index.key && !('studentKey' in index.key);

async function main() {
  const uri = process.env.LEAD_MIGRATION_URI || process.env.MONGO_URI || '';
  if (!uri) throw new Error('Set LEAD_MIGRATION_URI (or MONGO_URI) to the database that holds the leads.');
  configureDnsForSrv();
  await mongoose.connect(uri, { autoIndex: false, autoCreate: false, serverSelectionTimeoutMS: 20000 });
  const db = mongoose.connection.db!;
  const dbName = db.databaseName;
  console.log(`\nLead identity migration — ${APPLY ? 'APPLY' : 'DRY RUN (read-only)'}`);
  console.log(`  database: ${dbName}  (${redactUri(uri)})`);

  if (APPLY && CONFIRM_DB !== dbName) {
    throw new Error(`Refusing to apply: pass --db ${dbName} to confirm this is the database you mean.`);
  }

  const exists = (await db.listCollections({ name: 'leads' }, { nameOnly: true }).toArray()).length > 0;
  if (!exists) {
    console.log('  no `leads` collection — nothing to do.');
    return;
  }
  const leads = db.collection('leads');

  // ── Plan ──
  const indexes = (await leads.indexes()) as IndexInfo[];
  const legacy = indexes.filter(isLegacyUnique);
  const hasFamily = indexes.some((i) => i.name === FAMILY_INDEX.name);
  const hasChild = indexes.some((i) => i.name === CHILD_INDEX.name);

  const missing = await leads
    .find({ studentKey: { $not: { $type: 'string' } } }, { projection: { _id: 1, orgId: 1, phoneNormalized: 1, 'student.name': 1 } })
    .toArray();
  const fills = missing
    .map((lead: any) => ({ _id: lead._id, orgId: lead.orgId ?? null, phone: lead.phoneNormalized, key: studentKeyOf(lead.student?.name) }))
    .filter((f) => f.key);
  const nameless = missing.length - fills.length;

  // Two leads that would claim the same child key on one number would break
  // the unique index. Count them against keys already stored, too.
  const seen = new Map<string, number>();
  const keyed = await leads.find({ studentKey: { $type: 'string' } }, { projection: { orgId: 1, phoneNormalized: 1, studentKey: 1 } }).toArray();
  for (const lead of keyed as any[]) {
    const id = `${lead.orgId ?? ''}|${lead.phoneNormalized}|${lead.studentKey}`;
    seen.set(id, (seen.get(id) || 0) + 1);
  }
  for (const f of fills) {
    const id = `${f.orgId ?? ''}|${f.phone}|${f.key}`;
    seen.set(id, (seen.get(id) || 0) + 1);
  }
  const clashes = [...seen.entries()].filter(([, n]) => n > 1);

  const total = await leads.countDocuments();
  console.log(`  leads: ${total}; without a child key: ${missing.length} (${fills.length} to fill, ${nameless} without a student name — left out of the unique index)`);
  console.log(`  index ${FAMILY_INDEX.name}: ${hasFamily ? 'present' : 'to build'}`);
  console.log(`  index ${CHILD_INDEX.name}: ${hasChild ? 'present' : 'to build'}`);
  console.log(`  old one-per-phone unique index: ${legacy.length ? legacy.map((i) => i.name).join(', ') + ' — to drop' : 'none'}`);
  if (clashes.length) {
    console.log(`  ✗ ${clashes.length} child key(s) would appear twice on one number:`);
    for (const [id, n] of clashes.slice(0, 20)) console.log(`      ${id} ×${n}`);
    throw new Error('Resolve the duplicates above (merge or delete the extra lead) before applying.');
  }

  if (!APPLY) {
    console.log('\n  Dry run only. Nothing was written.');
    return;
  }

  // ── Apply ──
  for (let i = 0; i < fills.length; i += 500) {
    const batch = fills.slice(i, i + 500);
    await leads.bulkWrite(
      batch.map((f) => ({ updateOne: { filter: { _id: f._id, studentKey: { $not: { $type: 'string' } } }, update: { $set: { studentKey: f.key } } } })),
      { ordered: false },
    );
  }
  console.log(`  ✓ child keys filled: ${fills.length}`);
  if (!hasFamily) await leads.createIndex(FAMILY_INDEX.key, { name: FAMILY_INDEX.name, background: true });
  console.log(`  ✓ ${FAMILY_INDEX.name}`);
  if (!hasChild) await leads.createIndex(CHILD_INDEX.key, { name: CHILD_INDEX.name, background: true, ...CHILD_INDEX.options });
  console.log(`  ✓ ${CHILD_INDEX.name}`);
  for (const index of legacy) {
    await leads.dropIndex(index.name);
    console.log(`  ✓ dropped ${index.name}`);
  }
  const after = (await leads.indexes()) as IndexInfo[];
  console.log(`  indexes now: ${after.map((i) => `${i.name}${i.unique ? ' (unique)' : ''}`).join(', ')}`);
  console.log('\n  Done. Brothers and sisters on one number are now separate enquiries.');
}

main()
  .catch((err) => {
    console.error(`\n  ✗ ${(err as Error).message}`);
    process.exitCode = 1;
  })
  .finally(() => mongoose.disconnect());
