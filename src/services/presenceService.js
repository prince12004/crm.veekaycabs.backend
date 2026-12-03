const crypto = require('crypto');
const CrmUser = require('../models/CrmUser');
const Lead = require('../models/Lead');
const LeadActivity = require('../models/LeadActivity');
const {
  pickNextSalesperson, minutesAgo, SLA_MINUTES, IDLE_LOGOUT_MINUTES, HEARTBEAT_STALE_MINUTES,
} = require('./assignmentService');
const { recordLogin, recordLogout } = require('./activityLog');

// Shown as Inactive on the admin's Team Activity page before the idle logout.
const INACTIVE_AFTER_MINUTES = 1;

// Leads nobody has called or messaged yet. These move when their owner leaves;
// leads already in conversation stay with the person who started it.
const UNTOUCHED_OPEN_LEAD = {
  isDeleted: { $ne: true },
  firstActionAt: null,
  status: { $in: ['New', 'Assigned'] },
  returningCustomer: { $ne: true },
};

const giveLeadTo = async (lead, owner, { message, reason, by }) => {
  const now = new Date();
  const previousOwner = lead.assignedTo;
  lead.assignedTo = owner._id;
  lead.assignedAt = now;
  lead.slaDeadline = new Date(now.getTime() + SLA_MINUTES * 60 * 1000);
  lead.slaBreached = false;
  lead.awaitingSalesperson = false;
  if (lead.status === 'New') lead.status = 'Assigned';
  await lead.save();
  owner.lastAssignedAt = now;
  await owner.save();
  await LeadActivity.create({
    leadId: lead._id, type: 'reassignment', message,
    meta: { from: previousOwner, to: owner._id, reason }, by,
  });
};

const parkWithSuperAdmin = async (lead, fromName) => {
  const superAdmin = await CrmUser.findOne({ role: 'super_admin', isActive: true }).sort({ lastAssignedAt: 1 });
  if (!superAdmin) return;
  const previousOwner = lead.assignedTo;
  lead.assignedTo = superAdmin._id;
  lead.assignedAt = new Date();
  lead.slaDeadline = null;
  lead.awaitingSalesperson = true;
  await lead.save();
  await LeadActivity.create({
    leadId: lead._id, type: 'reassignment',
    message: `${fromName} went offline and no salesperson is available — parked with ${superAdmin.name} until one is`,
    meta: { from: previousOwner, to: superAdmin._id, reason: 'Salesperson offline' },
  });
};

// Hands a departing salesperson's untouched leads to whoever is available,
// round robin; if nobody is, they wait with Super Admin.
const releaseLeads = async (user, why) => {
  const leads = await Lead.find({ ...UNTOUCHED_OPEN_LEAD, assignedTo: user._id });
  for (const lead of leads) {
    const next = await pickNextSalesperson(user._id);
    if (next) {
      await giveLeadTo(lead, next, {
        message: `Reassigned from ${user.name} to ${next.name} — ${user.name} ${why}`,
        reason: 'Salesperson offline',
      });
    } else {
      await parkWithSuperAdmin(lead, user.name);
    }
  }
  return leads.length;
};

// Gives leads waiting with Super Admin to available salespersons, round robin.
const claimWaitingLeads = async () => {
  const waiting = await Lead.find({ ...UNTOUCHED_OPEN_LEAD, awaitingSalesperson: true }).sort({ createdAt: 1 });
  let given = 0;
  for (const lead of waiting) {
    const next = await pickNextSalesperson();
    if (!next) break;
    await giveLeadTo(lead, next, { message: `Assigned to ${next.name} (was waiting for an available salesperson)`, reason: 'Waiting lead' });
    given += 1;
  }
  return given;
};

const startSession = async (user) => {
  const now = new Date();
  user.presence = user.presence || {};
  const wasOnline = !!(user.presence.online && user.presence.sessionId);
  // A second device joins the open session rather than ending the first.
  if (!wasOnline) user.presence.sessionId = crypto.randomBytes(16).toString('hex');
  user.presence.online = true;
  user.presence.availability = user.presence.availability || 'available';
  user.presence.lastActiveAt = now;
  user.presence.lastSeenAt = now;
  user.lastLoginAt = now;
  await user.save();
  if (!wasOnline) await recordLogin(user._id, now);
  if (user.role === 'salesperson') await claimWaitingLeads();
  return user.presence.sessionId;
};

const WHY = {
  manual: 'signed out',
  inactive: `was inactive for ${IDLE_LOGOUT_MINUTES} minutes`,
  closed: 'closed the CRM',
  deactivated: 'was deactivated',
  password_reset: 'had their password reset',
};

const endSession = async (user, reason) => {
  if (!user.presence?.online) return 0;
  // An idle sign-out really happened when activity stopped, not when it was noticed.
  const at = reason === 'inactive' && user.presence.lastActiveAt ? user.presence.lastActiveAt : new Date();
  await recordLogout(user, reason, at);
  user.presence.online = false;
  user.presence.idleSince = undefined;
  user.presence.sessionId = undefined;
  user.presence.loggedOutAt = new Date();
  user.presence.logoutReason = reason;
  await user.save();
  // Logging out or going idle keeps the leads; only the 30-minute SLA moves them
  // (jobs/slaWatcher). A deactivated salesperson is gone, so theirs move now.
  return user.role === 'salesperson' && reason === 'deactivated' ? releaseLeads(user, WHY[reason]) : 0;
};

// Every minute: sign out salespersons idle past the limit or whose CRM tab is
// gone, then hand out anything still waiting for a salesperson.
const sweepPresence = async () => {
  const now = new Date();
  const gone = await CrmUser.find({
    role: 'salesperson',
    'presence.online': true,
    $or: [
      { 'presence.lastActiveAt': { $lt: minutesAgo(IDLE_LOGOUT_MINUTES, now) } },
      { 'presence.lastSeenAt': { $lt: minutesAgo(HEARTBEAT_STALE_MINUTES, now) } },
      { 'presence.lastActiveAt': null },
    ],
  });
  for (const user of gone) {
    const closed = user.presence.lastSeenAt && user.presence.lastSeenAt < minutesAgo(HEARTBEAT_STALE_MINUTES, now)
      && user.presence.lastActiveAt >= minutesAgo(IDLE_LOGOUT_MINUTES, now);
    await endSession(user, closed ? 'closed' : 'inactive');
  }
  const claimed = await claimWaitingLeads();
  return { signedOut: gone.length, claimed };
};

const statusOf = (user, now = new Date()) => {
  if (!user.isActive) return 'disabled';
  const p = user.presence || {};
  if (!p.online) return 'logged_out';
  if (p.availability === 'busy') return 'busy';
  if (!p.lastActiveAt || p.lastActiveAt < minutesAgo(INACTIVE_AFTER_MINUTES, now)) return 'inactive';
  return 'active';
};

module.exports = {
  startSession, endSession, sweepPresence, claimWaitingLeads, releaseLeads, statusOf,
  INACTIVE_AFTER_MINUTES, UNTOUCHED_OPEN_LEAD,
};
