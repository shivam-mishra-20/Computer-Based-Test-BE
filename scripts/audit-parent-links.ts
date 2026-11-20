/**
 * READ-ONLY audit: what parent↔student relationships does a database hold?
 *
 * Answers, before weekly parent summaries are switched on
 * (PARENT_SUMMARIES_ENABLED), whether there is anything for them to reach:
 *   - parent accounts: by organization (none = legacy deployment) and status
 *   - GuardianLinks: by organization and status (pending / verified / revoked)
 *   - verified links whose parent or student account is missing or not
 *     approved (a summary must never go to, or be about, such an account)
 *   - students with more than 5 verified parents (worth a human look)
 *
 * Reads only: count/aggregate, no writes, no documents printed — ids and
 * counts. Uses MONGO_URI or --uri. Against a production database it needs
 * the owner's explicit approval first.
 *
 *   npx ts-node --transpile-only scripts/audit-parent-links.ts [--uri <mongodb uri>]
 */
/* eslint-disable @typescript-eslint/no-explicit-any */
import 'dotenv/config';
import dns from 'dns';
import mongoose from 'mongoose';

async function main() {
  const i = process.argv.indexOf('--uri');
  const uri = (i >= 0 ? process.argv[i + 1] : '') || process.env.MONGO_URI || '';
  if (!uri) throw new Error('MONGO_URI (or --uri) is required');
  if (uri.startsWith('mongodb+srv://')) dns.setServers(['8.8.8.8', '1.1.1.1']);
  await mongoose.connect(uri, { autoIndex: false, autoCreate: false, readPreference: 'secondaryPreferred' });
  const db = mongoose.connection.db!;
  const names = new Set((await db.listCollections({}, { nameOnly: true }).toArray()).map((c) => c.name));
  console.log(`\nParent-link audit — database "${db.databaseName}" (read-only)\n`);

  const parents = names.has('users')
    ? await db
        .collection('users')
        .aggregate([{ $match: { role: 'parent' } }, { $group: { _id: { org: { $ifNull: ['$orgId', 'NO ORGANIZATION'] }, status: '$status' }, n: { $sum: 1 } } }])
        .toArray()
    : [];
  console.log('Parent accounts (organization · status · count):');
  if (!parents.length) console.log('  none');
  for (const p of parents) console.log(`  ${String(p._id.org)} · ${p._id.status || '-'} · ${p.n}`);

  if (!names.has('guardianlinks')) {
    console.log('\nGuardianLinks: collection does not exist — no parent↔student relationships in this database.\n');
    await mongoose.disconnect();
    return;
  }
  const links = await db
    .collection('guardianlinks')
    .aggregate([{ $group: { _id: { org: '$orgId', status: '$status' }, n: { $sum: 1 } } }])
    .toArray();
  console.log('\nGuardianLinks (organization · status · count):');
  if (!links.length) console.log('  none');
  for (const l of links) console.log(`  ${String(l._id.org)} · ${l._id.status} · ${l.n}`);

  const broken = await db
    .collection('guardianlinks')
    .aggregate([
      { $match: { status: 'verified' } },
      { $lookup: { from: 'users', localField: 'parentId', foreignField: '_id', as: 'p' } },
      { $lookup: { from: 'users', localField: 'studentId', foreignField: '_id', as: 's' } },
      {
        $match: {
          $or: [
            { p: { $size: 0 } },
            { s: { $size: 0 } },
            { 'p.0.status': { $ne: 'approved' } },
            { 's.0.status': { $ne: 'approved' } },
            { 'p.0.role': { $ne: 'parent' } },
            { 's.0.role': { $ne: 'student' } },
          ],
        },
      },
      { $project: { _id: 1, orgId: 1 } },
      { $limit: 50 },
    ])
    .toArray();
  console.log(`\nVerified links pointing at a missing / unapproved / wrong-role account: ${broken.length}${broken.length ? ' (ids: ' + broken.map((b) => String(b._id)).join(', ') + ')' : ''}`);

  const crowded = await db
    .collection('guardianlinks')
    .aggregate([{ $match: { status: 'verified' } }, { $group: { _id: '$studentId', n: { $sum: 1 } } }, { $match: { n: { $gt: 5 } } }, { $limit: 50 }])
    .toArray();
  console.log(`Students with more than 5 verified parents: ${crowded.length}\n`);
  await mongoose.disconnect();
}

main().catch(async (err) => {
  console.error('audit failed:', err?.message || err);
  await mongoose.disconnect().catch(() => undefined);
  process.exit(1);
});
