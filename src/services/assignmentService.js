const CrmUser = require('../models/CrmUser');
const LeadActivity = require('../models/LeadActivity');

// Time a salesperson has to log a call or WhatsApp before the lead moves on.
const SLA_MINUTES = 30;

// A salesperson is logged out after this long without any interaction.
const IDLE_LOGOUT_MINUTES = 5;
// No heartbeat for this long means the CRM tab was closed.
const HEARTBEAT_STALE_MINUTES = 2;

const minutesAgo = (m, now = new Date()) => new Date(now.getTime() - m * 60 * 1000);

// Salespersons who can take a lead right now: logged in, marked available,
// with the CRM open and used within the idle limit.
const availableSalespersonFilter = (now = new Date()) => ({
  role: 'salesperson',
  isActive: true,
  'presence.online': true,
  'presence.availability': { $ne: 'busy' },
  'presence.lastActiveAt': { $gte: minutesAgo(IDLE_LOGOUT_MINUTES, now) },
  'presence.lastSeenAt': { $gte: minutesAgo(HEARTBEAT_STALE_MINUTES, now) },
});

// Round Robin: whichever available salesperson has gone longest without a new
// lead (lastAssignedAt oldest/null first) gets the next one. `excludeId`
// lets reassignment skip the salesperson the lead is moving away from.
const pickNextSalesperson = async (excludeId) => {
  const filter = availableSalespersonFilter();
  if (excludeId) filter._id = { $ne: excludeId };
  return CrmUser.findOne(filter).sort({ lastAssignedAt: 1 });
};

// Shared by every lead-creation path (manual, website form, Meta webhook,
// and any future source) so Round Robin behaves identically everywhere —
// one place to change the assignment strategy later (SRS section 16).
const autoAssignLead = async (lead) => {
  let candidate = await pickNextSalesperson();
  let fallback = false;
  if (!candidate) {
    // SRS 16 "Fallback User" — no active salesperson at all, so the lead
    // still needs an owner rather than sitting invisible to everyone.
    candidate = await CrmUser.findOne({ role: 'super_admin', isActive: true });
    fallback = true;
  }
  if (!candidate) return null; // genuinely no one to assign to

  const now = new Date();
  lead.assignedTo = candidate._id;
  lead.assignedAt = now;
  lead.slaDeadline = new Date(now.getTime() + SLA_MINUTES * 60 * 1000);
  lead.slaBreached = false;
  lead.firstActionAt = null;
  lead.awaitingSalesperson = fallback;
  if (lead.status === 'New') lead.status = 'Assigned';
  await lead.save();

  candidate.lastAssignedAt = now;
  await candidate.save();

  await LeadActivity.create({
    leadId: lead._id,
    type: 'assignment',
    message: fallback
      ? `No salesperson available — parked with ${candidate.name} until one is`
      : `Auto-assigned to ${candidate.name} (Round Robin)`,
    meta: { to: candidate._id, strategy: fallback ? 'fallback' : 'round_robin' },
  });

  return candidate;
};

module.exports = {
  autoAssignLead, pickNextSalesperson, availableSalespersonFilter, minutesAgo,
  SLA_MINUTES, IDLE_LOGOUT_MINUTES, HEARTBEAT_STALE_MINUTES,
};
