const CrmUser = require('../models/CrmUser');
const Lead = require('../models/Lead');
const LeadActivity = require('../models/LeadActivity');
const { claimWaitingLeads, statusOf, UNTOUCHED_OPEN_LEAD } = require('../services/presenceService');
const { pickNextSalesperson, IDLE_LOGOUT_MINUTES } = require('../services/assignmentService');

const MISSED_WINDOW_DAYS = 7;
const MISSED_CACHE_MS = 60 * 1000;
let missedCache = { at: 0, byPerson: new Map() };

// Distinct leads whose SLA ran out while with each salesperson in the window.
// The activity log holds one entry per SLA hand-off (hundreds of thousands from
// the old rotation), so this is counted per lead and reused for a minute
// rather than recomputed on every 10-second poll.
const missedByPerson = async () => {
  if (Date.now() - missedCache.at < MISSED_CACHE_MS) return missedCache.byPerson;
  const since = new Date(Date.now() - MISSED_WINDOW_DAYS * 24 * 60 * 60 * 1000);
  const rows = await LeadActivity.aggregate([
    { $match: { type: 'reassignment', 'meta.reason': 'SLA Breach', createdAt: { $gte: since } } },
    { $group: { _id: { from: '$meta.from', lead: '$leadId' } } },
    { $group: { _id: '$_id.from', missed: { $sum: 1 } } },
  ]);
  missedCache = { at: Date.now(), byPerson: new Map(rows.map((r) => [String(r._id), r.missed])) };
  return missedCache.byPerson;
};

// POST /api/presence/heartbeat { active } — sent by the open CRM every 30s.
// `active` is whether the user touched mouse/keyboard since the last one.
const heartbeat = async (req, res) => {
  try {
    const now = new Date();
    const update = { 'presence.lastSeenAt': now };
    if (req.body.active) update['presence.lastActiveAt'] = now;
    await CrmUser.updateOne({ _id: req.crmUser._id }, { $set: update });
    return res.json({ success: true, data: { availability: req.crmUser.presence?.availability || 'available' } });
  } catch (error) {
    console.error('crm heartbeat error:', error);
    return res.status(500).json({ success: false, message: 'Heartbeat failed' });
  }
};

// PATCH /api/presence/availability { availability: 'available' | 'busy' }
const setAvailability = async (req, res) => {
  try {
    const { availability } = req.body;
    if (!['available', 'busy'].includes(availability)) {
      return res.status(400).json({ success: false, message: 'Availability must be available or busy' });
    }
    const now = new Date();
    await CrmUser.updateOne({ _id: req.crmUser._id }, {
      $set: { 'presence.availability': availability, 'presence.lastActiveAt': now, 'presence.lastSeenAt': now },
    });
    if (availability === 'available') await claimWaitingLeads();
    return res.json({ success: true, data: { availability } });
  } catch (error) {
    console.error('crm setAvailability error:', error);
    return res.status(500).json({ success: false, message: 'Failed to update availability' });
  }
};

// GET /api/presence/team — Super Admin's Team Activity page, polled every few seconds.
const getTeamActivity = async (req, res) => {
  try {
    const now = new Date();
    const [people, next, waiting] = await Promise.all([
      CrmUser.find({ role: 'salesperson' }).sort({ name: 1 }),
      pickNextSalesperson(),
      Lead.countDocuments({ ...UNTOUCHED_OPEN_LEAD, awaitingSalesperson: true }),
    ]);
    const ids = people.map((p) => p._id);

    const [leadCounts, missedBy] = await Promise.all([
      Lead.aggregate([
        { $match: { isDeleted: { $ne: true }, assignedTo: { $in: ids }, status: { $ne: 'Lost' } } },
        {
          $group: {
            _id: '$assignedTo',
            assigned: { $sum: 1 },
            pending: { $sum: { $cond: [{ $and: [{ $eq: ['$firstActionAt', null] }, { $in: ['$status', ['New', 'Assigned']] }] }, 1, 0] } },
            contacted: { $sum: { $cond: [{ $ne: ['$firstActionAt', null] }, 1, 0] } },
            converted: { $sum: { $cond: [{ $eq: ['$status', 'Booking Confirmed'] }, 1, 0] } },
          },
        },
      ]),
      missedByPerson(),
    ]);
    const countsBy = new Map(leadCounts.map((c) => [String(c._id), c]));

    const data = people.map((p) => {
      const c = countsBy.get(String(p._id)) || {};
      return {
        _id: p._id,
        name: p.name,
        email: p.email,
        status: statusOf(p, now),
        lastActiveAt: p.presence?.lastActiveAt || null,
        loggedOutAt: p.presence?.loggedOutAt || null,
        logoutReason: p.presence?.logoutReason || null,
        receivingNext: next ? String(next._id) === String(p._id) : false,
        assigned: c.assigned || 0,
        pending: c.pending || 0,
        contacted: c.contacted || 0,
        converted: c.converted || 0,
        missed: missedBy.get(String(p._id)) || 0,
      };
    });

    return res.json({
      success: true,
      data,
      nextSalesperson: next ? { _id: next._id, name: next.name } : null,
      waitingLeads: waiting,
      idleLogoutMinutes: IDLE_LOGOUT_MINUTES,
      missedWindowDays: MISSED_WINDOW_DAYS,
      serverTime: now,
    });
  } catch (error) {
    console.error('crm getTeamActivity error:', error);
    return res.status(500).json({ success: false, message: 'Failed to load team activity' });
  }
};

module.exports = { heartbeat, setAvailability, getTeamActivity };
