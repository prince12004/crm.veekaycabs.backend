const mongoose = require('mongoose');

const LEAD_STATUSES = [
  'New', 'Assigned', 'Contacted', 'Interested', 'Follow-up', 'Quotation Sent',
  'Booking Pending', 'Booking Confirmed',
  'No Response', 'Not Interested', 'Wrong Number', 'Duplicate', 'Invalid Lead',
  'Customer Issue', 'Price Issue', 'Payment Issue', 'Service Issue', 'Service Unavailable', 'Other Issue',
  'Lost', 'Cancelled',
];

// Statuses still offered when changing a lead. The others stay valid so leads
// already in them keep working, but nothing new can be moved into them.
const ACTIVE_STATUSES = [
  'New', 'Assigned', 'Contacted', 'Interested', 'Follow-up', 'Quotation Sent',
  'Booking Confirmed', 'No Response', 'Not Interested', 'Price Issue', 'Lost',
];

const LEAD_SOURCES = ['Meta Ads', 'Google Ads', 'SEO/Organic', 'Website', 'WhatsApp', 'Phone Call', 'JustDial', 'Referral', 'Manual'];

// A salesperson marking a lead with one of these hands it to Super Admin
// for review (see leadsController.updateLead) — the salesperson can't fix
// a pricing/payment/service problem alone.
const ESCALATION_STATUSES = [
  'Not Interested', 'Customer Issue', 'Price Issue', 'Payment Issue',
  'Service Issue', 'Service Unavailable', 'Other Issue',
];

const SUPER_ADMIN_REVIEW_STATUSES = [...ESCALATION_STATUSES, 'Interested'];

// Statuses that require a reason before they can be saved (SRS 4.1).
const REASON_REQUIRED_STATUSES = [...ESCALATION_STATUSES, 'Lost'];

// Reasons Super Admin / salespersons can tick when a lead is Lost. A lead can have
// several. Keep in sync with client/lib/leadOptions.ts (LOST_REASONS). 'Other' needs a note.
const LOST_REASONS = [
  'Price too high',
  'Security deposit too high',
  'Car not available',
  'Wanted a different car',
  'Booked with a competitor',
  'Not responding',
  'Just enquiring, not planning to book',
  'Travel plan changed or cancelled',
  'Documents or licence issue',
  'Pickup / delivery location not served',
  'Other',
];

const LeadSchema = new mongoose.Schema({
  leadCode: { type: String, unique: true }, // e.g. VK-10001, human-facing ID
  name: { type: String, required: true, trim: true },
  mobile: { type: String, required: true, trim: true, index: true }, // primary dedup key
  alternateMobile: { type: String, trim: true },
  email: { type: String, trim: true, lowercase: true },

  source: { type: String, enum: LEAD_SOURCES, default: 'Manual' },
  campaign: { type: String, trim: true },
  utm: {
    source: String, medium: String, campaign: String, term: String, content: String,
    gclid: String, fbclid: String, landingPage: String, referrer: String,
  },

  pickupLocation: { type: String, trim: true },
  dropLocation: { type: String, trim: true },
  travelDate: { type: Date },
  travelTime: { type: String, trim: true },
  vehicleRequirement: { type: String, trim: true },
  passengers: { type: Number },

  status: { type: String, enum: LEAD_STATUSES, default: 'New' },
  // A category name from crm_lead_types, set by the lead's salesperson or Super Admin.
  leadType: { type: String, trim: true, maxlength: 60 },
  priority: { type: String, enum: ['Low', 'Normal', 'High'], default: 'Normal' },
  reason: { type: String, trim: true }, // required when status is Not Interested/Lost. For Lost: the ticked reasons + note, as readable text
  lostReasons: [{ type: String, trim: true, maxlength: 80 }], // the ticked LOST_REASONS (several allowed)
  notes: { type: String, trim: true },

  assignedTo: { type: mongoose.Schema.Types.ObjectId, ref: 'CrmUser' },
  assignedAt: { type: Date },
  slaDeadline: { type: Date }, // assignedAt + SLA_MINUTES, cleared once first valid action is logged
  slaBreached: { type: Boolean, default: false }, // true for the CURRENT owner only — reset on reassignment
  slaBreachCount: { type: Number, default: 0 }, // lifetime count, never reset — what reports/escalation key off
  firstActionAt: { type: Date },

  nextFollowUpAt: { type: Date },

  // When the customer last got in touch again; lists put the latest first.
  lastEnquiryAt: { type: Date },

  // Parked with Super Admin because no salesperson was available; handed out
  // automatically as soon as one is (services/presenceService.claimWaitingLeads).
  awaitingSalesperson: { type: Boolean, default: false },
  // Came back after an earlier lead; stays with that salesperson.
  returningCustomer: { type: Boolean, default: false },

  isDuplicate: { type: Boolean, default: false },
  duplicateOfLead: { type: mongoose.Schema.Types.ObjectId, ref: 'Lead' },

  // Loose reference only — Phase 1 does not write into the main site's
  // Booking collection yet; this is filled in manually once a booking is
  // created in the main admin, or automatically once conversion is wired up.
  bookingReference: { type: String, trim: true },

  // Filled in automatically when the customer books on the main site, even
  // days or weeks after the enquiry (jobs/bookingMatcher).
  booking: {
    id: { type: mongoose.Schema.Types.ObjectId },
    bookingId: String,
    bookedAt: Date,
    status: String,
    amount: Number,
    daysAfterEnquiry: Number,
    matchedAt: Date,
  },
  convertedAt: { type: Date },

  createdBy: { type: mongoose.Schema.Types.ObjectId, ref: 'CrmUser' }, // who manually created it, if applicable
  // Soft delete: the lead leaves every list and count but stays in the database
  // with its activity history.
  isDeleted: { type: Boolean, default: false },
  deletedAt: { type: Date },
  deletedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'CrmUser' },

  externalRef: { type: String, index: true, sparse: true, unique: true },
}, { timestamps: true });

LeadSchema.index({ status: 1, createdAt: -1 });
LeadSchema.index({ assignedTo: 1, status: 1 });
LeadSchema.index({ nextFollowUpAt: 1 });
LeadSchema.index({ slaDeadline: 1, slaBreached: 1 });

LeadSchema.statics.STATUSES = LEAD_STATUSES;
LeadSchema.statics.ACTIVE_STATUSES = ACTIVE_STATUSES;
LeadSchema.statics.SOURCES = LEAD_SOURCES;
LeadSchema.statics.REASON_REQUIRED_STATUSES = REASON_REQUIRED_STATUSES;
LeadSchema.statics.LOST_REASONS = LOST_REASONS;
LeadSchema.statics.ESCALATION_STATUSES = ESCALATION_STATUSES;
LeadSchema.statics.SUPER_ADMIN_REVIEW_STATUSES = SUPER_ADMIN_REVIEW_STATUSES;

module.exports = mongoose.model('Lead', LeadSchema);
