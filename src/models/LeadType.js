const mongoose = require('mongoose');

// Categories a lead can be tagged with (Leads → Lead Type). Super Admin
// manages the list; leads store the category name as plain text.
const LeadTypeSchema = new mongoose.Schema({
  name: { type: String, required: true, trim: true, maxlength: 60 },
  nameKey: { type: String, required: true, unique: true },
  isDeleted: { type: Boolean, default: false }, // removed types stay on leads already using them
}, { timestamps: true });

LeadTypeSchema.pre('validate', function (next) {
  if (this.isModified('name')) this.nameKey = this.name.trim().toLowerCase().replace(/\s+/g, ' ');
  next();
});

module.exports = mongoose.model('LeadType', LeadTypeSchema, 'crm_lead_types');
