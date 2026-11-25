const mongoose = require('mongoose');

// Super Admin and Salesperson share one collection — `role` controls access.
// Kept in its own `crm_users` collection (separate from the main site's
// `admins`/`users` collections) since CRM logins are independent of the
// main Veekay Cabs website/admin panel.
const CrmUserSchema = new mongoose.Schema({
  name: { type: String, required: true, trim: true },
  email: { type: String, required: true, unique: true, lowercase: true, trim: true },
  mobile: { type: String, trim: true },
  password: { type: String, required: true, select: false },
  role: { type: String, enum: ['super_admin', 'salesperson'], default: 'salesperson' },
  isActive: { type: Boolean, default: true },
  // Used by the "Working Hours" assignment rule (Phase 3) to exclude
  // off-shift salespersons from round-robin assignment.
  workingHours: {
    start: { type: String, default: '09:00' },
    end: { type: String, default: '19:00' },
  },
  lastLoginAt: { type: Date },
  // Round Robin picks whoever has gone longest without a new lead — this
  // is what "longest" is measured against. Bumped every time a lead lands
  // on them, whether by auto-assignment or a manual/reassignment pick.
  lastAssignedAt: { type: Date },
  // Live availability, kept up to date by the browser's heartbeat and
  // services/presenceService.js. Only online, available salespersons who were
  // recently active receive new leads.
  presence: {
    online: { type: Boolean, default: false },
    sessionId: { type: String }, // every token issued while online carries it; cleared on logout
    availability: { type: String, enum: ['available', 'busy'], default: 'available' },
    lastActiveAt: { type: Date }, // last mouse, keyboard, click or touch
    lastSeenAt: { type: Date }, // last heartbeat, active or not
    loggedOutAt: { type: Date },
    idleSince: { type: Date }, // set while heartbeats report no interaction
    logoutReason: { type: String, enum: ['manual', 'inactive', 'closed', 'deactivated', 'password_reset'] },
  },
  // Daily attendance and activity, keyed by IST date ("2026-11-25"), filled by
  // services/activityLog.js. Not loaded unless asked for (.select('+activity')).
  activity: { type: mongoose.Schema.Types.Mixed, default: {}, select: false },
}, { timestamps: true });

module.exports = mongoose.model('CrmUser', CrmUserSchema, 'crm_users');
