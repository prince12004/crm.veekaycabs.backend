// One-off: sets lastEnquiryAt on leads from the "Repeat enquiry" notes already
// on their timelines, so earlier repeat calls also sort to the top.
//   node src/scripts/backfillLastEnquiry.js
require('dotenv').config();
const mongoose = require('mongoose');

(async () => {
  await mongoose.connect(process.env.MONGODB_URI);
  const db = mongoose.connection.db;
  const latest = await db.collection('leadactivities').aggregate([
    { $match: { type: 'note', message: /^Repeat enquiry/ } },
    { $group: { _id: '$leadId', at: { $max: '$createdAt' } } },
  ]).toArray();
  let updated = 0;
  for (const row of latest) {
    const r = await db.collection('leads').updateOne({ _id: row._id }, { $max: { lastEnquiryAt: row.at } });
    updated += r.modifiedCount;
  }
  console.log(`Updated ${updated} of ${latest.length} leads with repeat enquiries.`);
  await mongoose.disconnect();
})().catch((e) => { console.error(e); process.exit(1); });
