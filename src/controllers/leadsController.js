const mongoose = require('mongoose');
const Lead = require('../models/Lead');
const LeadActivity = require('../models/LeadActivity');
const CrmUser = require('../models/CrmUser');
const { MainUser, MainBooking } = require('../models/MainSiteRefs');
const { autoAssignLead, SLA_MINUTES } = require('../services/assignmentService');
const { notifyAdminLeadInterested } = require('../services/whatsapp');
const { isAllowedLeadType } = require('./leadTypesController');
const { intakeLead } = require('../services/leadIntake');

const generateLeadCode = async () => {
  const count = await Lead.countDocuments();
  return `VK-${10000 + count + 1}`;
};

const log = (leadId, type, { message, meta, by } = {}) =>
  LeadActivity.create({ leadId, type, message, meta, by }).catch((e) => console.error('leadActivity log failed:', e));

const escapeRegex = (value) => value.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// Lost leads live in their own Super Admin-only section, so every other
// list and count leaves them out.
const ACTIVE_LEAD = { isDeleted: { $ne: true }, status: { $ne: 'Lost' } };

// One customer = one mobile number, compared on its last 10 digits so
// "+91 98765 43210" and "9876543210" are the same person.
const mobileKey = (value) => String(value || '').replace(/\D/g, '').slice(-10);
const MOBILE_KEY_EXPR = {
  $let: {
    vars: {
      d: {
        $reduce: {
          input: { $regexFindAll: { input: { $toString: { $ifNull: ['$mobile', ''] } }, regex: /\d/ } },
          initialValue: '',
          in: { $concat: ['$$value', '$$this.match'] },
        },
      },
    },
    in: {
      $cond: [
        { $gt: [{ $strLenCP: '$$d' }, 10] },
        { $substrCP: ['$$d', { $subtract: [{ $strLenCP: '$$d' }, 10] }, 10] },
        '$$d',
      ],
    },
  },
};

// createdAt range for a calendar day in India: 0 = today, 1 = yesterday.
const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const istDay = (daysAgo) => {
  const start = Math.floor((Date.now() + IST_OFFSET_MS) / DAY_MS - daysAgo) * DAY_MS - IST_OFFSET_MS;
  return { $gte: new Date(start), $lt: new Date(start + DAY_MS) };
};
const DAYS = { today: 0, yesterday: 1 };
// A lead belongs to a day if it was created then or the customer got in touch again then.
const onDay = (filter, daysAgo) => ({
  ...filter,
  $and: [{ $or: [{ createdAt: istDay(daysAgo) }, { lastEnquiryAt: istDay(daysAgo) }] }],
});
// Newest contact first: a repeat call brings an older lead back to the top.
const LATEST_CONTACT = { $addFields: { latestAt: { $ifNull: ['$lastEnquiryAt', '$createdAt'] } } };

// Leads a user may see for one customer: Super Admin sees all (Lost too); a
// salesperson only their own leads that aren't Lost.
const customerScope = (user) => (user.role === 'super_admin'
  ? { isDeleted: { $ne: true } }
  : { isDeleted: { $ne: true }, status: { $ne: 'Lost' }, assignedTo: user._id });

// GET /api/leads — Super Admin sees everything (with filters); a
// salesperson only ever sees their own assigned leads, regardless of any
// assignedTo filter they try to pass — enforced server-side, not just hidden in the UI.
const getAllLeads = async (req, res) => {
  try {
    const {
      status, source, search, page = 1, limit = 20, assignedTo, followUpDue, contacted, slaBreached, leadType,
      groupByCustomer, day,
    } = req.query;
    const filter = { ...ACTIVE_LEAD };

    if (req.crmUser.role === 'salesperson') {
      filter.assignedTo = req.crmUser._id;
    } else if (assignedTo) {
      // Cast here: the grouped view runs an aggregation, which doesn't cast for us.
      if (assignedTo === 'unassigned') filter.assignedTo = null;
      else if (mongoose.isValidObjectId(assignedTo)) filter.assignedTo = new mongoose.Types.ObjectId(String(assignedTo));
      else return res.status(400).json({ success: false, message: 'Invalid assignedTo' });
    }

    if (status && status !== 'Lost') filter.status = status;
    if (source) filter.source = source;
    if (leadType) filter.leadType = leadType === 'none' ? { $in: [null, ''] } : leadType;
    if (followUpDue === 'true') filter.nextFollowUpAt = { $lte: new Date() };
    if (contacted === 'true') filter.firstActionAt = { $ne: null };
    if (slaBreached === 'true') filter.slaBreachCount = { $gt: 0 };
    if (search) {
      const regex = new RegExp(escapeRegex(search), 'i');
      filter.$or = [{ name: regex }, { mobile: regex }, { leadCode: regex }, { email: regex }, { leadType: regex }];
    }

    const parsedLimit = Math.max(parseInt(limit) || 20, 1);
    const parsedPage = Math.max(parseInt(page) || 1, 1);

    // Totals for the day tabs, under the same filters but without the day itself.
    const [all, today, yesterday] = await Promise.all([
      Lead.countDocuments(filter),
      Lead.countDocuments(onDay(filter, 0)),
      Lead.countDocuments(onDay(filter, 1)),
    ]);
    const dayCounts = { all, today, yesterday };
    if (Object.prototype.hasOwnProperty.call(DAYS, day)) Object.assign(filter, onDay(filter, DAYS[day]));

    if (groupByCustomer === 'true') {
      return res.json({ ...(await customerGroupedPage(req.crmUser, filter, parsedPage, parsedLimit)), dayCounts });
    }

    const [total, leads] = await Promise.all([
      Lead.countDocuments(filter),
      Lead.aggregate([
        { $match: filter },
        LATEST_CONTACT,
        { $sort: { latestAt: -1, _id: -1 } },
        { $skip: (parsedPage - 1) * parsedLimit },
        { $limit: parsedLimit },
        { $project: { latestAt: 0 } },
      ]).then((rows) => Lead.populate(rows, { path: 'assignedTo', select: 'name email', model: CrmUser })),
    ]);

    return res.json({
      success: true,
      data: leads,
      total,
      dayCounts,
      page: parsedPage,
      pages: Math.max(Math.ceil(total / parsedLimit), 1),
    });
  } catch (error) {
    console.error('crm getAllLeads error:', error);
    return res.status(500).json({ success: false, message: 'Failed to load leads' });
  }
};

// One row per customer: their newest lead matching the filters, with how many
// leads they have in total (within what this user may see).
const customerGroupedPage = async (user, filter, page, limit) => {
  const [result] = await Lead.aggregate([
    { $match: filter },
    { $addFields: { mobileKey: MOBILE_KEY_EXPR } },
    LATEST_CONTACT,
    { $sort: { latestAt: -1, _id: -1 } },
    { $group: { _id: '$mobileKey', lead: { $first: '$$ROOT' }, matched: { $sum: 1 } } },
    { $sort: { 'lead.latestAt': -1, 'lead._id': -1 } },
    {
      $facet: {
        customers: [{ $count: 'n' }],
        leads: [{ $group: { _id: null, n: { $sum: '$matched' } } }],
        rows: [{ $skip: (page - 1) * limit }, { $limit: limit }],
      },
    },
  ]);
  const rows = result.rows || [];
  const keys = rows.map((r) => r._id);

  const [owners, totals] = await Promise.all([
    CrmUser.find({ _id: { $in: rows.map((r) => r.lead.assignedTo).filter(Boolean) } }).select('name email'),
    Lead.aggregate([
      { $match: customerScope(user) },
      { $addFields: { mobileKey: MOBILE_KEY_EXPR } },
      { $match: { mobileKey: { $in: keys } } },
      { $group: { _id: '$mobileKey', n: { $sum: 1 } } },
    ]),
  ]);
  const ownerById = new Map(owners.map((o) => [String(o._id), o]));
  const totalByKey = new Map(totals.map((t) => [t._id, t.n]));

  const customers = result.customers[0]?.n || 0;
  return {
    success: true,
    data: rows.map((r) => ({
      ...r.lead,
      assignedTo: r.lead.assignedTo ? ownerById.get(String(r.lead.assignedTo)) || null : null,
      customerKey: r._id,
      customerLeadCount: totalByKey.get(r._id) || r.matched,
    })),
    total: customers,
    totalLeads: result.leads[0]?.n || 0,
    page,
    pages: Math.max(Math.ceil(customers / limit), 1),
  };
};

// GET /api/leads/customer/:mobile — every lead for one customer, newest first.
const getCustomerLeads = async (req, res) => {
  try {
    const key = mobileKey(req.params.mobile);
    if (key.length < 6) return res.status(400).json({ success: false, message: 'Invalid mobile number' });
    const leads = await Lead.aggregate([
      { $match: customerScope(req.crmUser) },
      { $addFields: { mobileKey: MOBILE_KEY_EXPR } },
      { $match: { mobileKey: key } },
      { $sort: { createdAt: -1 } },
      { $project: { mobileKey: 0, utm: 0 } },
    ]);
    const owners = await CrmUser.find({ _id: { $in: leads.map((l) => l.assignedTo).filter(Boolean) } }).select('name');
    const ownerById = new Map(owners.map((o) => [String(o._id), o]));
    return res.json({
      success: true,
      data: {
        mobile: key,
        name: leads[0]?.name || null,
        leads: leads.map((l) => ({ ...l, assignedTo: l.assignedTo ? ownerById.get(String(l.assignedTo)) || null : null })),
      },
    });
  } catch (error) {
    console.error('crm getCustomerLeads error:', error);
    return res.status(500).json({ success: false, message: 'Failed to load customer leads' });
  }
};

// GET /api/leads/stats — dashboard KPI cards (SRS section 8), scoped the
// same way as the list (salesperson sees only their own numbers). Each card
// counts exactly what its Leads link shows; Lost is Super Admin only.
const getStats = async (req, res) => {
  try {
    const base = { ...ACTIVE_LEAD };
    const isSuperAdmin = req.crmUser.role === 'super_admin';
    if (!isSuperAdmin) base.assignedTo = req.crmUser._id;

    const [total, newLeads, contacted, interested, followUpsDue, slaBreaches, booked, lost] = await Promise.all([
      Lead.countDocuments(base),
      Lead.countDocuments({ ...base, status: 'New' }),
      Lead.countDocuments({ ...base, firstActionAt: { $ne: null } }),
      Lead.countDocuments({ ...base, status: 'Interested' }),
      Lead.countDocuments({ ...base, nextFollowUpAt: { $lte: new Date() } }),
      Lead.countDocuments({ ...base, slaBreachCount: { $gt: 0 } }),
      Lead.countDocuments({ ...base, status: 'Booking Confirmed' }),
      isSuperAdmin ? Lead.countDocuments({ isDeleted: { $ne: true }, status: 'Lost' }) : null,
    ]);

    return res.json({
      success: true,
      data: { total, newLeads, contacted, interested, followUpsDue, slaBreaches, booked, lost },
    });
  } catch (error) {
    console.error('crm getStats error:', error);
    return res.status(500).json({ success: false, message: 'Failed to load stats' });
  }
};

// GET /api/leads/:id
const getLeadById = async (req, res) => {
  try {
    const lead = await Lead.findOne({ _id: req.params.id, isDeleted: { $ne: true } })
      .populate('assignedTo', 'name email')
      .populate('duplicateOfLead', 'leadCode name mobile');
    if (!lead) return res.status(404).json({ success: false, message: 'Lead not found' });

    if (req.crmUser.role === 'salesperson' && String(lead.assignedTo?._id) !== String(req.crmUser._id)) {
      return res.status(403).json({ success: false, message: 'This lead is not assigned to you' });
    }
    if (req.crmUser.role !== 'super_admin' && lead.status === 'Lost') {
      return res.status(403).json({ success: false, message: 'Lost leads are managed by Super Admin' });
    }

    // Same customer whatever the format: +91 98100 00000 and 9810000000 match.
    const key = mobileKey(lead.mobile);
    const sameMobile = key.length === 10 ? { mobile: { $regex: `${key}$` } } : { mobile: lead.mobile };
    const [activities, otherLeads, mainUser] = await Promise.all([
      LeadActivity.find({ leadId: lead._id }).populate('by', 'name').sort({ createdAt: -1 }),
      Lead.find({ ...sameMobile, _id: { $ne: lead._id }, isDeleted: { $ne: true } })
        .select('leadCode status source createdAt').sort({ createdAt: -1 }),
      MainUser.findOne(sameMobile).select('name mobile email'),
    ]);

    let pastBookings = [];
    if (mainUser) {
      pastBookings = await MainBooking.find({ userId: mainUser._id })
        .select('bookingId startTime endTime totalAmount status')
        .sort({ createdAt: -1 })
        .limit(10);
    }

    return res.json({
      success: true,
      data: { lead, activities, otherLeadsForMobile: otherLeads, mainSiteCustomer: mainUser || null, pastBookings },
    });
  } catch (error) {
    console.error('crm getLeadById error:', error);
    return res.status(500).json({ success: false, message: 'Failed to load lead' });
  }
};

// POST /api/leads — manual creation (SRS 3 "Manual" source) or the future
// webhook endpoints can call the same logic directly.
const createLead = async (req, res) => {
  try {
    const {
      name, mobile, alternateMobile, email, source, campaign, utm,
      pickupLocation, dropLocation, travelDate, travelTime, vehicleRequirement,
      passengers, priority, notes, leadType,
    } = req.body;

    if (!name || !mobile) {
      return res.status(400).json({ success: false, message: 'Name and mobile are required' });
    }
    if (!(await isAllowedLeadType(leadType))) {
      return res.status(400).json({ success: false, message: 'Pick a lead type from the list' });
    }

    // A customer with an open lead gets this enquiry added to it, not a second lead.
    const { lead, merged } = await intakeLead(mobile, { name, email, via: 'manual entry', details: notes, by: req.crmUser._id }, async (duplicateOf) => {
      const created = await Lead.create({
        leadCode: await generateLeadCode(),
        name, mobile, alternateMobile, email,
        source: source || 'Manual',
        campaign, utm,
        pickupLocation, dropLocation,
        travelDate: travelDate || undefined,
        travelTime, vehicleRequirement, passengers,
        priority: priority || 'Normal',
        notes,
        leadType,
        isDuplicate: !!duplicateOf,
        duplicateOfLead: duplicateOf?._id,
        createdBy: req.crmUser._id,
      });

      await log(created._id, 'note', { message: 'Lead created', by: req.crmUser._id });
      if (duplicateOf) {
        await log(created._id, 'note', {
          message: `Earlier lead for this number: ${duplicateOf.leadCode}`,
          meta: { duplicateOfLead: duplicateOf._id },
        });
      }

      await autoAssignLead(created);
      return created;
    });

    return res.status(merged ? 200 : 201).json({ success: true, data: lead, merged });
  } catch (error) {
    console.error('crm createLead error:', error);
    return res.status(500).json({ success: false, message: 'Failed to create lead' });
  }
};

// Reads the "why was this lead lost" answer from a request body. New clients send
// `reasons` (several, from Lead.LOST_REASONS) and an optional `note`; an older client
// that still sends one free-text `reason` keeps working. Returns
// { reasons, note, text } or { error }. `text` is the readable one-liner that every
// list, search and banner already shows as lead.reason.
const NOTE_MAX = 300;
const readLostReasons = (body = {}) => {
  const rawReasons = Array.isArray(body.reasons) ? body.reasons : [];
  const reasons = [...new Set(rawReasons.map((r) => String(r).trim()).filter(Boolean))];
  const note = String(body.note || '').trim().slice(0, NOTE_MAX);
  const legacy = String(body.reason || '').trim().slice(0, NOTE_MAX);

  if (reasons.length > Lead.LOST_REASONS.length) return { error: 'Too many reasons selected' };
  const unknown = reasons.find((r) => !Lead.LOST_REASONS.includes(r));
  if (unknown) return { error: `"${unknown}" is not a valid lost reason` };
  if (!reasons.length && !note && !legacy) return { error: 'Select at least one reason to mark this lead "Lost"' };
  if (reasons.includes('Other') && !note) return { error: 'Please describe the "Other" reason' };

  const extra = note || (!reasons.length ? legacy : '');
  const text = [reasons.join(', '), extra].filter(Boolean).join(reasons.length && extra ? ' - ' : '');
  return { reasons, note: extra, text };
};

// PUT /api/leads/:id — field edits + status transitions. Status changes to
// Not Interested/Lost require a reason (SRS 4.1); any status change is
// logged to the timeline.
const updateLead = async (req, res) => {
  try {
    const lead = await Lead.findOne({ _id: req.params.id, isDeleted: { $ne: true } });
    if (!lead) return res.status(404).json({ success: false, message: 'Lead not found' });
    if (req.crmUser.role === 'salesperson' && String(lead.assignedTo) !== String(req.crmUser._id)) {
      return res.status(403).json({ success: false, message: 'This lead is not assigned to you' });
    }
    if (req.crmUser.role !== 'super_admin' && lead.status === 'Lost') {
      return res.status(403).json({ success: false, message: 'Lost leads are managed by Super Admin' });
    }
    if (req.body.status && req.body.status !== lead.status && !Lead.ACTIVE_STATUSES.includes(req.body.status)) {
      return res.status(400).json({ success: false, message: `"${req.body.status}" is no longer used. Please pick another status.` });
    }
    if (req.body.leadType !== undefined && !(await isAllowedLeadType(req.body.leadType, lead.leadType))) {
      return res.status(400).json({ success: false, message: 'Pick a lead type from the list' });
    }

    const editable = [
      'name', 'mobile', 'alternateMobile', 'email', 'pickupLocation', 'dropLocation',
      'travelDate', 'travelTime', 'vehicleRequirement', 'passengers', 'priority',
      'notes', 'nextFollowUpAt', 'bookingReference', 'reason', 'leadType',
    ];
    const movingToLost = req.body.status === 'Lost' && lead.status !== 'Lost';
    // Going to Lost: the reason comes from the (multi-select) lost reasons, handled below.
    editable.filter((f) => !(movingToLost && f === 'reason'))
      .forEach((f) => { if (req.body[f] !== undefined) lead[f] = req.body[f]; });

    const prevStatus = lead.status;
    let lostAnswer = null;
    if (req.body.status && req.body.status !== prevStatus) {
      const newStatus = req.body.status;
      if (newStatus === 'Lost') {
        lostAnswer = readLostReasons(req.body);
        if (lostAnswer.error) return res.status(400).json({ success: false, message: lostAnswer.error });
        lead.lostReasons = lostAnswer.reasons;
        lead.reason = lostAnswer.text;
      } else if (Lead.REASON_REQUIRED_STATUSES.includes(newStatus) && !req.body.reason && !lead.reason) {
        return res.status(400).json({ success: false, message: `A reason is required to mark this lead "${newStatus}"` });
      }

      const shouldTransferToSuperAdmin =
        req.crmUser.role !== 'super_admin' && Lead.SUPER_ADMIN_REVIEW_STATUSES.includes(newStatus);
      const superAdmin = shouldTransferToSuperAdmin
        ? await CrmUser.findOne({ role: 'super_admin', isActive: true }).sort({ lastAssignedAt: 1 })
        : null;
      if (shouldTransferToSuperAdmin && !superAdmin) {
        return res.status(409).json({ success: false, message: 'No active Super Admin is available to receive this lead' });
      }

      lead.status = newStatus;
      await log(lead._id, 'status_change', {
        message: `Status changed from "${prevStatus}" to "${newStatus}"${lostAnswer ? ` (${lostAnswer.text})` : ''}`,
        meta: { from: prevStatus, to: newStatus, reason: lostAnswer ? lostAnswer.text : req.body.reason, ...(lostAnswer ? { reasons: lostAnswer.reasons } : {}) },
        by: req.crmUser._id,
      });

      // Interested leads and escalations are moved to Super Admin for review.
      // Clearing the SLA deadline prevents them re-entering salesperson rotation.
      if (shouldTransferToSuperAdmin) {
        const previousOwner = lead.assignedTo;
        if (String(superAdmin._id) !== String(previousOwner)) {
          lead.assignedTo = superAdmin._id;
          lead.assignedAt = new Date();
          await log(lead._id, 'reassignment', {
            message: `Marked "${newStatus}" by ${req.crmUser.name}${req.body.reason || lead.reason ? ` (reason: ${req.body.reason || lead.reason})` : ''} — moved to ${superAdmin.name} for review`,
            meta: { from: previousOwner, to: superAdmin._id, reason: newStatus },
            by: req.crmUser._id,
          });
        }
        lead.slaDeadline = null;
        lead.slaBreached = false;
      }
    }

    await lead.save();

    let notification = null;
    if (req.body.status === 'Interested' && prevStatus !== 'Interested' && req.crmUser.role !== 'super_admin') {
      notification = await notifyAdminLeadInterested(lead, req.crmUser.name);
    }

    if (req.body.nextFollowUpAt) {
      await log(lead._id, 'follow_up_scheduled', {
        message: `Follow-up scheduled for ${new Date(req.body.nextFollowUpAt).toLocaleString('en-IN')}`,
        by: req.crmUser._id,
      });
    }

    const populated = await Lead.findById(lead._id).populate('assignedTo', 'name email');
    return res.json({
      success: true,
      data: populated,
      ...(notification ? { notification: { sent: notification.success, reason: notification.reason } } : {}),
    });
  } catch (error) {
    console.error('crm updateLead error:', error);
    return res.status(500).json({ success: false, message: 'Failed to update lead' });
  }
};

// PATCH /api/leads/:id/assign — Super Admin manual assignment/reassignment.
// Starts (or restarts) the SLA clock, which jobs/slaWatcher.js enforces.
const assignLead = async (req, res) => {
  try {
    const { assignedTo } = req.body;
    if (!assignedTo) return res.status(400).json({ success: false, message: 'assignedTo is required' });

    const [lead, newOwner] = await Promise.all([
      Lead.findOne({ _id: req.params.id, isDeleted: { $ne: true } }),
      CrmUser.findOne({ _id: assignedTo, role: 'salesperson', isActive: true }),
    ]);
    if (!lead) return res.status(404).json({ success: false, message: 'Lead not found' });
    if (!newOwner) return res.status(404).json({ success: false, message: 'Salesperson not found or inactive' });

    const previousOwner = lead.assignedTo;
    const now = new Date();
    lead.assignedTo = newOwner._id;
    lead.assignedAt = now;
    lead.slaDeadline = new Date(now.getTime() + SLA_MINUTES * 60 * 1000);
    lead.slaBreached = false;
    lead.firstActionAt = null;
    if (lead.status === 'New') lead.status = 'Assigned';
    await lead.save();

    // Keep manual picks counted in Round Robin's rotation too, so a
    // manually-assigned salesperson doesn't then get skipped past by
    // auto-assignment for the next several leads.
    newOwner.lastAssignedAt = now;
    await newOwner.save();

    await log(lead._id, previousOwner ? 'reassignment' : 'assignment', {
      message: previousOwner ? `Reassigned to ${newOwner.name}` : `Assigned to ${newOwner.name}`,
      meta: { from: previousOwner, to: newOwner._id },
      by: req.crmUser._id,
    });

    const populated = await Lead.findById(lead._id).populate('assignedTo', 'name email');
    return res.json({ success: true, data: populated });
  } catch (error) {
    console.error('crm assignLead error:', error);
    return res.status(500).json({ success: false, message: 'Failed to assign lead' });
  }
};

// POST /api/leads/:id/activity — log a call/WhatsApp/note. A call or
// WhatsApp entry counts as the SRS 5.3 "valid first action" and stops the
// SLA clock the first time it happens after assignment.
const addActivity = async (req, res) => {
  try {
    const { type, message } = req.body;
    if (!['call', 'whatsapp', 'note'].includes(type)) {
      return res.status(400).json({ success: false, message: 'Invalid activity type' });
    }
    const lead = await Lead.findOne({ _id: req.params.id, isDeleted: { $ne: true } });
    if (!lead) return res.status(404).json({ success: false, message: 'Lead not found' });
    if (req.crmUser.role === 'salesperson' && String(lead.assignedTo) !== String(req.crmUser._id)) {
      return res.status(403).json({ success: false, message: 'This lead is not assigned to you' });
    }
    if (req.crmUser.role !== 'super_admin' && lead.status === 'Lost') {
      return res.status(403).json({ success: false, message: 'Lost leads are managed by Super Admin' });
    }

    if ((type === 'call' || type === 'whatsapp') && !lead.firstActionAt) {
      lead.firstActionAt = new Date();
      lead.slaBreached = false;
      if (lead.status === 'Assigned') lead.status = 'Contacted';
      await lead.save();
    }

    const activity = await LeadActivity.create({ leadId: lead._id, type, message, by: req.crmUser._id });
    return res.status(201).json({ success: true, data: activity });
  } catch (error) {
    console.error('crm addActivity error:', error);
    return res.status(500).json({ success: false, message: 'Failed to log activity' });
  }
};

// GET /api/leads/lost — Super Admin's Lost Leads section. Moving a lead in or
// out is an ordinary status change (PUT /api/leads/:id); when and by whom it
// was lost come from that status change in the activity log.
const getLostLeads = async (req, res) => {
  try {
    const { search, source, leadType, page = 1, limit = 20 } = req.query;
    const filter = { isDeleted: { $ne: true }, status: 'Lost' };
    if (source) filter.source = source;
    if (leadType) filter.leadType = leadType === 'none' ? { $in: [null, ''] } : leadType;
    if (search) {
      const regex = new RegExp(escapeRegex(search), 'i');
      filter.$or = [{ name: regex }, { mobile: regex }, { leadCode: regex }, { reason: regex }, { leadType: regex }];
    }

    const parsedLimit = Math.max(parseInt(limit) || 20, 1);
    const parsedPage = Math.max(parseInt(page) || 1, 1);
    const monthStart = new Date();
    monthStart.setDate(1);
    monthStart.setHours(0, 0, 0, 0);

    const [total, leads, allLost, lostThisMonth, restoredThisMonth] = await Promise.all([
      Lead.countDocuments(filter),
      Lead.find(filter)
        .populate('assignedTo', 'name')
        .sort({ updatedAt: -1 })
        .skip((parsedPage - 1) * parsedLimit)
        .limit(parsedLimit),
      Lead.countDocuments({ isDeleted: { $ne: true }, status: 'Lost' }),
      LeadActivity.countDocuments({ type: 'status_change', 'meta.to': 'Lost', createdAt: { $gte: monthStart } }),
      LeadActivity.countDocuments({ type: 'status_change', 'meta.from': 'Lost', createdAt: { $gte: monthStart } }),
    ]);

    const lostEvents = await LeadActivity.find({
      leadId: { $in: leads.map((l) => l._id) }, type: 'status_change', 'meta.to': 'Lost',
    }).populate('by', 'name').sort({ createdAt: -1 });
    const latestByLead = new Map();
    lostEvents.forEach((a) => { if (!latestByLead.has(String(a.leadId))) latestByLead.set(String(a.leadId), a); });

    const data = leads.map((l) => {
      const event = latestByLead.get(String(l._id));
      return { ...l.toObject(), lostAt: event?.createdAt || l.updatedAt, lostBy: event?.by?.name || null };
    });

    return res.json({
      success: true,
      data,
      total,
      page: parsedPage,
      pages: Math.max(Math.ceil(total / parsedLimit), 1),
      summary: { total: allLost, lostThisMonth, restoredThisMonth },
    });
  } catch (error) {
    console.error('crm getLostLeads error:', error);
    return res.status(500).json({ success: false, message: 'Failed to load lost leads' });
  }
};

// DELETE /api/leads/:id — Super Admin only. Soft delete: hidden from every
// list, count and assignment, while the record and its timeline are kept.
const deleteLead = async (req, res) => {
  try {
    const lead = await Lead.findOneAndUpdate(
      { _id: req.params.id, isDeleted: { $ne: true } },
      {
        $set: { isDeleted: true, deletedAt: new Date(), deletedBy: req.crmUser._id, awaitingSalesperson: false, slaDeadline: null },
      },
      { new: true }
    );
    if (!lead) return res.status(404).json({ success: false, message: 'Lead not found' });
    await log(lead._id, 'note', { message: `Lead deleted by ${req.crmUser.name}`, by: req.crmUser._id });
    return res.json({ success: true, message: 'Lead deleted' });
  } catch (error) {
    console.error('crm deleteLead error:', error);
    return res.status(500).json({ success: false, message: 'Failed to delete lead' });
  }
};

// POST /api/leads/bulk-delete { ids } — Super Admin only. Soft-deletes several Lost
// leads in one go, the same way deleteLead does for one: hidden everywhere, record and
// timeline kept. Only leads that are currently Lost are touched, so a stray id for an
// open lead is skipped rather than deleted.
const MAX_BULK_DELETE = 200;
const bulkDeleteLostLeads = async (req, res) => {
  try {
    const ids = Array.isArray(req.body?.ids) ? [...new Set(req.body.ids.map(String))] : [];
    if (!ids.length) return res.status(400).json({ success: false, message: 'Select at least one lead' });
    if (ids.length > MAX_BULK_DELETE) {
      return res.status(400).json({ success: false, message: `Select up to ${MAX_BULK_DELETE} leads at a time` });
    }
    if (ids.some((id) => !mongoose.Types.ObjectId.isValid(id))) {
      return res.status(400).json({ success: false, message: 'Invalid lead selection' });
    }
    const found = (await Lead.find({ _id: { $in: ids }, status: 'Lost', isDeleted: { $ne: true } }).select('_id').lean()).map((l) => l._id);
    if (!found.length) {
      return res.status(404).json({ success: false, message: 'None of the selected leads are in Lost Leads any more' });
    }
    await Lead.updateMany(
      { _id: { $in: found } },
      { $set: { isDeleted: true, deletedAt: new Date(), deletedBy: req.crmUser._id, awaitingSalesperson: false, slaDeadline: null } }
    );
    await LeadActivity.insertMany(found.map((leadId) => ({
      leadId, type: 'note', message: `Lead deleted by ${req.crmUser.name} (bulk delete)`, by: req.crmUser._id,
    }))).catch((e) => console.error('bulk delete activity log failed:', e));
    const skipped = ids.length - found.length;
    return res.json({
      success: true,
      deleted: found.length,
      skipped,
      message: `${found.length} lead${found.length === 1 ? '' : 's'} deleted${skipped ? `, ${skipped} skipped (no longer Lost)` : ''}`,
    });
  } catch (error) {
    console.error('crm bulkDeleteLostLeads error:', error);
    return res.status(500).json({ success: false, message: 'Failed to delete leads' });
  }
};

// POST /api/leads/bulk-lost { ids, reasons, note } — Super Admin only. Marks several
// leads Lost in one go, the same way markLeadLost does for one (same reasons, same
// timeline entry per lead). Leads that are already Lost or that turned into a confirmed
// booking are skipped rather than changed.
const MAX_BULK_LOST = 200;
const bulkMarkLost = async (req, res) => {
  try {
    const answer = readLostReasons(req.body || {});
    if (answer.error) return res.status(400).json({ success: false, message: answer.error });
    const ids = Array.isArray(req.body?.ids) ? [...new Set(req.body.ids.map(String))] : [];
    if (!ids.length) return res.status(400).json({ success: false, message: 'Select at least one lead' });
    if (ids.length > MAX_BULK_LOST) {
      return res.status(400).json({ success: false, message: `Select up to ${MAX_BULK_LOST} leads at a time` });
    }
    if (ids.some((id) => !mongoose.Types.ObjectId.isValid(id))) {
      return res.status(400).json({ success: false, message: 'Invalid lead selection' });
    }
    const leads = await Lead.find({
      _id: { $in: ids }, isDeleted: { $ne: true }, status: { $nin: ['Lost', 'Booking Confirmed'] },
    });
    if (!leads.length) {
      return res.status(404).json({ success: false, message: 'None of the selected leads can be marked Lost (already Lost or booked)' });
    }
    const events = [];
    for (const lead of leads) {
      const prevStatus = lead.status;
      lead.status = 'Lost';
      lead.reason = answer.text;
      lead.lostReasons = answer.reasons;
      // A lost lead must not keep counting down an SLA or wait for a salesperson.
      lead.slaDeadline = null;
      lead.slaBreached = false;
      lead.awaitingSalesperson = false;
      await lead.save();
      events.push({
        leadId: lead._id, type: 'status_change', by: req.crmUser._id,
        message: `Status changed from "${prevStatus}" to "Lost" (${answer.text})`,
        meta: { from: prevStatus, to: 'Lost', reason: answer.text, reasons: answer.reasons, bulk: true },
      });
    }
    await LeadActivity.insertMany(events).catch((e) => console.error('bulk lost activity log failed:', e));
    const skipped = ids.length - leads.length;
    return res.json({
      success: true,
      marked: leads.length,
      skipped,
      message: `${leads.length} lead${leads.length === 1 ? '' : 's'} marked Lost${skipped ? `, ${skipped} skipped (already Lost or booked)` : ''}`,
    });
  } catch (error) {
    console.error('crm bulkMarkLost error:', error);
    return res.status(500).json({ success: false, message: 'Failed to mark leads as lost' });
  }
};

// PATCH /api/leads/:id/lost — Super Admin only. Moves a lead straight to Lost
// from wherever it is listed. A reason is required, as for any Lost status.
const markLeadLost = async (req, res) => {
  try {
    const answer = readLostReasons(req.body || {});
    if (answer.error) return res.status(400).json({ success: false, message: answer.error });
    const lead = await Lead.findOne({ _id: req.params.id, isDeleted: { $ne: true } });
    if (!lead) return res.status(404).json({ success: false, message: 'Lead not found' });
    if (lead.status === 'Lost') return res.status(409).json({ success: false, message: 'This lead is already Lost' });

    const prevStatus = lead.status;
    lead.status = 'Lost';
    lead.reason = answer.text;
    lead.lostReasons = answer.reasons;
    // A lost lead must not keep counting down an SLA or wait for a salesperson.
    lead.slaDeadline = null;
    lead.slaBreached = false;
    lead.awaitingSalesperson = false;
    await lead.save();
    await log(lead._id, 'status_change', {
      message: `Status changed from "${prevStatus}" to "Lost" (${answer.text})`,
      meta: { from: prevStatus, to: 'Lost', reason: answer.text, reasons: answer.reasons },
      by: req.crmUser._id,
    });
    const populated = await Lead.findById(lead._id).populate('assignedTo', 'name email');
    return res.json({ success: true, data: populated });
  } catch (error) {
    console.error('crm markLeadLost error:', error);
    return res.status(500).json({ success: false, message: 'Failed to mark lead as lost' });
  }
};

module.exports = {
  getAllLeads, getStats, getLeadById, createLead, updateLead, assignLead, addActivity, getLostLeads, deleteLead,
  getCustomerLeads, markLeadLost, bulkDeleteLostLeads, bulkMarkLost,
};
