const Lead = require('../models/Lead');
const LeadActivity = require('../models/LeadActivity');

// One open lead per customer. Every intake (webhooks, website form, manual
// add) goes through intakeLead: if the customer's number already has a lead
// that is still being worked, the new enquiry is added to that lead's timeline
// instead of creating another lead. NeoDove alone sends a separate event per
// agent call attempt, which used to create up to 8 leads for one caller.

// A customer whose last lead ended in one of these is a fresh enquiry.
const CLOSED_STATUSES = ['Lost', 'Cancelled', 'Booking Confirmed', 'Not Interested', 'Wrong Number', 'Invalid Lead', 'Duplicate'];

// Names the intakes make up when the customer gave none.
const PLACEHOLDER_NAME = /^(neodove lead|justdial lead|meta lead|google lead|caller)\b/i;

// Last 10 digits, so +91 98100 00000, 919810000000 and 9810000000 are one customer.
const mobileKey = (mobile) => String(mobile || '').replace(/\D/g, '').slice(-10);

const mobileFilter = (mobile) => {
  const key = mobileKey(mobile);
  return key.length === 10 ? { mobile: { $regex: `${key}$` } } : { mobile: String(mobile).trim() };
};

// Webhooks for the same caller arrive within milliseconds of each other; run
// them one after another per number so the second one sees the first's lead.
// (Per process: the CRM API runs as a single pm2 process.)
const locks = new Map();
const withMobileLock = async (mobile, fn) => {
  const key = mobileKey(mobile) || String(mobile);
  const previous = locks.get(key) || Promise.resolve();
  let release;
  const mine = new Promise((resolve) => { release = resolve; });
  const tail = previous.then(() => mine);
  locks.set(key, tail);
  await previous;
  try {
    return await fn();
  } finally {
    release();
    if (locks.get(key) === tail) locks.delete(key);
  }
};

const findOpenLead = (mobile) => Lead.findOne({ ...mobileFilter(mobile), isDeleted: { $ne: true }, status: { $nin: CLOSED_STATUSES } })
  .sort({ createdAt: 1 });

const findLatestLead = (mobile) => Lead.findOne({ ...mobileFilter(mobile), isDeleted: { $ne: true } }).sort({ createdAt: -1 });

// Records a repeat enquiry on the open lead and fills in anything it was missing.
const addRepeatEnquiry = async (lead, { name, email, via, details, by }) => {
  const set = {};
  if (name && PLACEHOLDER_NAME.test(lead.name) && !PLACEHOLDER_NAME.test(name)) set.name = name;
  if (email && !lead.email) set.email = email;
  if (Object.keys(set).length) await Lead.updateOne({ _id: lead._id }, { $set: set });
  await LeadActivity.create({
    leadId: lead._id,
    type: 'note',
    message: `Repeat enquiry via ${via}${details ? ` · ${details}` : ''}`,
    by,
  });
};

// create(duplicateOf) builds and saves the new lead; it runs only when the
// customer has no open lead. Returns { lead, merged }.
const intakeLead = (mobile, { name, email, via, details, by }, create) => withMobileLock(mobile, async () => {
  const open = await findOpenLead(mobile);
  if (open) {
    await addRepeatEnquiry(open, { name, email, via, details, by });
    return { lead: open, merged: true };
  }
  const duplicateOf = await findLatestLead(mobile);
  return { lead: await create(duplicateOf), merged: false };
});

module.exports = { intakeLead, mobileKey, CLOSED_STATUSES, PLACEHOLDER_NAME };
