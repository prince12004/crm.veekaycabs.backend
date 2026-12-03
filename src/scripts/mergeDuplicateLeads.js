// Folds repeat open leads for the same customer into one lead.
//
//   node src/scripts/mergeDuplicateLeads.js            dry run: prints what would change
//   node src/scripts/mergeDuplicateLeads.js --apply    soft-deletes the extra leads
//   node src/scripts/mergeDuplicateLeads.js --rollback restores every lead this script merged
//
// For each mobile number (last 10 digits) with more than one open lead, the
// lead that has been worked furthest is kept (a status past Assigned, then a
// logged first action, then the oldest). The others are soft-deleted with
// mergedInto pointing at the kept lead, and the kept lead's timeline gets a
// note listing them. Closed leads (Lost, Booking Confirmed, ...) are separate
// enquiries and are left alone. Nothing is removed from the database.
require('dotenv').config();
const mongoose = require('mongoose');
const { mobileKey, CLOSED_STATUSES } = require('../services/leadIntake');

const UNWORKED = ['New', 'Assigned'];
const rank = (l) => [UNWORKED.includes(l.status) ? 1 : 0, l.firstActionAt ? 0 : 1, new Date(l.createdAt).getTime()];
const better = (a, b) => {
  const ra = rank(a); const rb = rank(b);
  for (let i = 0; i < ra.length; i++) if (ra[i] !== rb[i]) return ra[i] - rb[i];
  return 0;
};

(async () => {
  const mode = process.argv.includes('--rollback') ? 'rollback' : process.argv.includes('--apply') ? 'apply' : 'dry';
  await mongoose.connect(process.env.MONGODB_URI);
  const leads = mongoose.connection.db.collection('leads');
  const activities = mongoose.connection.db.collection('leadactivities');

  if (mode === 'rollback') {
    const r = await leads.updateMany(
      { mergedInto: { $exists: true } },
      { $set: { isDeleted: false }, $unset: { mergedInto: '', mergedAt: '', deletedAt: '' } },
    );
    console.log(`Restored ${r.modifiedCount} leads.`);
    return mongoose.disconnect();
  }

  const open = await leads.find(
    { isDeleted: { $ne: true }, status: { $nin: CLOSED_STATUSES } },
    { projection: { leadCode: 1, name: 1, mobile: 1, status: 1, firstActionAt: 1, createdAt: 1 } },
  ).toArray();

  const groups = new Map();
  open.forEach((l) => {
    const key = mobileKey(l.mobile) || l.mobile;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(l);
  });

  let customers = 0; let extra = 0;
  for (const group of groups.values()) {
    if (group.length < 2) continue;
    group.sort(better);
    const [keep, ...rest] = group;
    customers++; extra += rest.length;
    if (customers <= 15) console.log(`${keep.mobile} ${keep.name}: keep ${keep.leadCode} (${keep.status}), merge ${rest.map((l) => l.leadCode).join(', ')}`);
    if (mode !== 'apply') continue;
    const now = new Date();
    await leads.updateMany(
      { _id: { $in: rest.map((l) => l._id) } },
      { $set: { isDeleted: true, deletedAt: now, mergedInto: keep._id, mergedAt: now } },
    );
    await activities.insertOne({
      leadId: keep._id,
      type: 'note',
      message: `Merged ${rest.length} repeat ${rest.length === 1 ? 'lead' : 'leads'} for this number: ${rest.map((l) => l.leadCode).join(', ')}`,
      meta: { mergedLeads: rest.map((l) => l._id) },
      createdAt: now,
      updatedAt: now,
    });
  }
  if (customers > 15) console.log(`... and ${customers - 15} more customers`);
  console.log(`${mode === 'apply' ? 'Merged' : 'Would merge'} ${extra} extra leads across ${customers} customers.`);
  await mongoose.disconnect();
})().catch((e) => { console.error(e); process.exit(1); });
