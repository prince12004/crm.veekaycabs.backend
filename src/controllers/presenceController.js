const CrmUser = require('../models/CrmUser');
const Lead = require('../models/Lead');
const LeadActivity = require('../models/LeadActivity');
const { claimWaitingLeads, statusOf, UNTOUCHED_OPEN_LEAD } = require('../services/presenceService');
const { pickNextSalesperson, IDLE_LOGOUT_MINUTES } = require('../services/assignmentService');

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

    const [leadCounts, missed] = await Promise.all([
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
      // Leads taken off this person because the SLA ran out on them.
      LeadActivity.aggregate([
        { $match: { type: 'reassignment', 'meta.reason': 'SLA Breach', 'meta.from': { $in: ids } } },
        { $group: { _id: '$meta.from', missed: { $sum: 1 } } },
      ]),
    ]);
    const countsBy = new Map(leadCounts.map((c) => [String(c._id), c]));
    const missedBy = new Map(missed.map((m) => [String(m._id), m.missed]));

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
      serverTime: now,
    });
  } catch (error) {
    console.error('crm getTeamActivity error:', error);
    return res.status(500).json({ success: false, message: 'Failed to load team activity' });
  }
};

module.exports = { heartbeat, setAvailability, getTeamActivity };
