const CrmUser = require('../models/CrmUser');
const Lead = require('../models/Lead');
const LeadActivity = require('../models/LeadActivity');
const { claimWaitingLeads, statusOf, UNTOUCHED_OPEN_LEAD } = require('../services/presenceService');
const { pickNextSalesperson, IDLE_LOGOUT_MINUTES } = require('../services/assignmentService');
const { heartbeatUpdate, dayKey, KEEP_DAYS } = require('../services/activityLog');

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
    await CrmUser.updateOne({ _id: req.crmUser._id }, heartbeatUpdate(req.crmUser, !!req.body.active));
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

const DAY_MS = 24 * 60 * 60 * 1000;

// Every IST date from `from` to `to` inclusive, at most KEEP_DAYS of them.
const daysBetween = (from, to) => {
  const days = [];
  for (let t = Date.parse(`${from}T00:00:00Z`); t <= Date.parse(`${to}T00:00:00Z`) && days.length < KEEP_DAYS; t += DAY_MS) {
    days.push(new Date(t).toISOString().slice(0, 10));
  }
  return days;
};

const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;
const rangeFrom = (query) => {
  const today = dayKey();
  const to = DATE_ONLY.test(query.to || '') ? query.to : today;
  const from = DATE_ONLY.test(query.from || '') ? query.from : to;
  return from <= to ? { from, to } : { from: to, to: from };
};

// Pairs login/logout events into sessions; a login with no logout yet is open.
const sessionsOf = (events = []) => {
  const sessions = [];
  [...events].sort((a, b) => new Date(a.at) - new Date(b.at)).forEach((e) => {
    if (e.type === 'login') sessions.push({ loginAt: e.at, logoutAt: null, reason: null });
    else {
      const open = [...sessions].reverse().find((s) => !s.logoutAt);
      if (open) { open.logoutAt = e.at; open.reason = e.reason || null; } else sessions.push({ loginAt: null, logoutAt: e.at, reason: e.reason || null });
    }
  });
  return sessions;
};

const dayRow = (date, d = {}) => {
  const sessions = sessionsOf(d.events);
  return {
  date,
  present: !!d.firstLoginAt,
  // The day's last session never ended: still signed in (or the day it ran into).
  signedIn: !!sessions.length && !sessions[sessions.length - 1].logoutAt,
  firstLoginAt: d.firstLoginAt || null,
  lastLogoutAt: d.lastLogoutAt || null,
  activeMs: d.activeMs || 0,
  idleMs: d.idleMs || 0,
  sessions,
  idlePeriods: d.idle || [],
  };
};

// GET /api/presence/report?from=YYYY-MM-DD&to=YYYY-MM-DD — attendance and
// working time per salesperson over a range of IST days.
const getActivityReport = async (req, res) => {
  try {
    const { from, to } = rangeFrom(req.query);
    const days = daysBetween(from, to);
    const people = await CrmUser.find({ role: 'salesperson' }).select('+activity').sort({ name: 1 });
    const data = people.map((p) => {
      const rows = days.map((d) => dayRow(d, p.activity?.[d]));
      const present = rows.filter((r) => r.present);
      return {
        _id: p._id,
        name: p.name,
        email: p.email,
        isActive: p.isActive,
        daysPresent: present.length,
        daysAbsent: rows.length - present.length,
        activeMs: rows.reduce((s, r) => s + r.activeMs, 0),
        idleMs: rows.reduce((s, r) => s + r.idleMs, 0),
        logins: rows.reduce((s, r) => s + r.sessions.filter((x) => x.loginAt).length, 0),
        firstLoginAt: present[0]?.firstLoginAt || null,
        lastLogoutAt: [...present].reverse().find((r) => r.lastLogoutAt)?.lastLogoutAt || null,
        stillSignedIn: !!p.presence?.online && rows[rows.length - 1]?.signedIn,
        days: rows.map(({ sessions, idlePeriods, ...r }) => r),
      };
    });
    return res.json({ success: true, data, from, to, days });
  } catch (error) {
    console.error('crm getActivityReport error:', error);
    return res.status(500).json({ success: false, message: 'Failed to load activity report' });
  }
};

// GET /api/presence/history/:id?from=&to= — one salesperson, day by day, with
// every session and idle period.
const getActivityHistory = async (req, res) => {
  try {
    const { from, to } = rangeFrom(req.query);
    const person = await CrmUser.findOne({ _id: req.params.id, role: 'salesperson' }).select('+activity');
    if (!person) return res.status(404).json({ success: false, message: 'Salesperson not found' });
    const days = daysBetween(from, to).reverse().map((d) => dayRow(d, person.activity?.[d]));
    return res.json({ success: true, data: { _id: person._id, name: person.name, email: person.email, days }, from, to });
  } catch (error) {
    console.error('crm getActivityHistory error:', error);
    return res.status(500).json({ success: false, message: 'Failed to load activity history' });
  }
};

module.exports = { heartbeat, setAvailability, getTeamActivity, getActivityReport, getActivityHistory };
