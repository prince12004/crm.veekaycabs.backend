const cron = require('node-cron');
const Lead = require('../models/Lead');
const LeadActivity = require('../models/LeadActivity');
const { MainUser, MainBooking } = require('../models/MainSiteRefs');
const { mobileKey } = require('../services/leadIntake');

// Customers often call today and book on the website days or weeks later.
// Every few minutes this looks at main-site bookings, finds the customer's
// latest enquiry made before the booking (same mobile number, up to
// ATTRIBUTION_DAYS earlier) and marks that lead as booked, with the booking
// and the gap in days. Works for leads in any status, including Lost.
const ATTRIBUTION_DAYS = 90;
const DAY_MS = 24 * 60 * 60 * 1000;

let running = false;

const matchBookings = async () => {
  if (running) return { matched: 0 };
  running = true;
  try {
    const since = new Date(Date.now() - ATTRIBUTION_DAYS * DAY_MS);
    const bookings = await MainBooking.find({ createdAt: { $gte: since } })
      .select('bookingId userId createdAt status totalAmount')
      .sort({ createdAt: 1 })
      .lean();
    if (!bookings.length) return { matched: 0 };

    // Keep the stored booking status current (e.g. a booking cancelled later).
    const linked = await Lead.find({ 'booking.id': { $in: bookings.map((b) => b._id) } }).select('booking').lean();
    const linkedIds = new Set(linked.map((l) => String(l.booking.id)));
    const byId = new Map(bookings.map((b) => [String(b._id), b]));
    for (const l of linked) {
      const b = byId.get(String(l.booking.id));
      if (b && b.status !== l.booking.status) await Lead.updateOne({ _id: l._id }, { $set: { 'booking.status': b.status } });
    }

    // A cancelled booking isn't a conversion.
    const pending = bookings.filter((b) => !linkedIds.has(String(b._id)) && b.status !== 'cancelled');
    if (!pending.length) return { matched: 0 };

    const users = await MainUser.find({ _id: { $in: [...new Set(pending.map((b) => String(b.userId)))] } }).select('mobile').lean();
    const keyByUser = new Map(users.map((u) => [String(u._id), mobileKey(u.mobile)]));

    let matched = 0;
    for (const b of pending) {
      const key = keyByUser.get(String(b.userId));
      if (!key || key.length !== 10) continue;
      const lead = await Lead.findOne({
        mobile: { $regex: `${key}$` },
        isDeleted: { $ne: true },
        'booking.id': null,
        createdAt: { $lte: b.createdAt, $gte: new Date(b.createdAt.getTime() - ATTRIBUTION_DAYS * DAY_MS) },
      }).sort({ createdAt: -1 });
      if (!lead) continue;

      const days = Math.floor((b.createdAt - lead.createdAt) / DAY_MS);
      const result = await Lead.updateOne({ _id: lead._id, 'booking.id': null }, {
        $set: {
          booking: {
            id: b._id, bookingId: b.bookingId, bookedAt: b.createdAt, status: b.status,
            amount: b.totalAmount, daysAfterEnquiry: days, matchedAt: new Date(),
          },
          convertedAt: b.createdAt,
          bookingReference: lead.bookingReference || b.bookingId,
          status: 'Booking Confirmed',
          awaitingSalesperson: false,
        },
        $unset: { slaDeadline: '' },
      });
      if (!result.modifiedCount) continue;
      matched++;
      await LeadActivity.create({
        leadId: lead._id,
        type: 'status_change',
        message: `Customer booked on the website (${b.bookingId}) ${days === 0 ? 'the same day as the enquiry' : `${days} ${days === 1 ? 'day' : 'days'} after the enquiry`}`,
        meta: { from: lead.status, to: 'Booking Confirmed', bookingId: b.bookingId, daysAfterEnquiry: days },
      });
    }
    if (matched) console.log(`[bookingMatcher] linked ${matched} website bookings to leads`);
    return { matched };
  } finally {
    running = false;
  }
};

const startBookingMatcher = () => {
  const run = () => matchBookings().catch((err) => console.error('[bookingMatcher] failed:', err.message));
  setTimeout(run, 30 * 1000);
  cron.schedule('*/5 * * * *', run);
};

module.exports = { startBookingMatcher, matchBookings, ATTRIBUTION_DAYS };
