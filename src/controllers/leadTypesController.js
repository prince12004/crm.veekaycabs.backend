const LeadType = require('../models/LeadType');
const Lead = require('../models/Lead');

const DEFAULT_TYPES = ['Self Drive Car', 'Tempo Traveller', 'Corporate', 'Other'];

const keyOf = (name) => String(name || '').trim().toLowerCase().replace(/\s+/g, ' ');

// The CRM's MongoDB user is scoped to specific collections. Until it is granted
// access to crm_lead_types, the default categories (plus any already on leads)
// still work for tagging; only editing the list needs that access.
const isPermissionError = (error) => error?.code === 13 || /not (allowed|authorized)/i.test(error?.message || '');
const NO_PERMISSION_MESSAGE = 'Lead types cannot be edited yet: the CRM database user needs access to the crm_lead_types collection.';

const fallbackTypeNames = async () => {
  const used = (await Lead.distinct('leadType', { isDeleted: { $ne: true } })).filter((t) => typeof t === 'string' && t.trim());
  return [...new Set([...DEFAULT_TYPES, ...used])].sort((a, b) => a.localeCompare(b));
};

// Starts the list off on first use; after that Super Admin owns it.
const ensureDefaults = async () => {
  if (await LeadType.estimatedDocumentCount()) return;
  await LeadType.insertMany(DEFAULT_TYPES.map((name) => ({ name, nameKey: keyOf(name) })), { ordered: false }).catch(() => {});
};

// GET /api/lead-types — every CRM user, for the Lead Type dropdowns.
const getLeadTypes = async (req, res) => {
  try {
    let types;
    let editable = true;
    try {
      await ensureDefaults();
      types = await LeadType.find({ isDeleted: { $ne: true } }).sort({ name: 1 });
    } catch (error) {
      if (!isPermissionError(error)) throw error;
      types = (await fallbackTypeNames()).map((name) => ({ _id: null, name }));
      editable = false;
    }
    const counts = await Lead.aggregate([
      { $match: { isDeleted: { $ne: true }, leadType: { $in: types.map((t) => t.name) } } },
      { $group: { _id: '$leadType', count: { $sum: 1 } } },
    ]);
    const countByName = new Map(counts.map((c) => [c._id, c.count]));
    const data = types.map((t) => ({ _id: t._id, name: t.name, leadCount: countByName.get(t.name) || 0 }));
    return res.json({ success: true, data, editable });
  } catch (error) {
    console.error('crm getLeadTypes error:', error);
    return res.status(500).json({ success: false, message: 'Failed to load lead types' });
  }
};

// POST /api/lead-types — adding a removed name brings it back.
const createLeadType = async (req, res) => {
  try {
    const name = String(req.body.name || '').trim();
    if (!name) return res.status(400).json({ success: false, message: 'Name is required' });
    const existing = await LeadType.findOne({ nameKey: keyOf(name) });
    if (existing && !existing.isDeleted) return res.status(409).json({ success: false, message: `"${name}" already exists` });
    if (existing) {
      existing.isDeleted = false;
      existing.name = name;
      await existing.save();
      return res.status(201).json({ success: true, data: existing });
    }
    const type = await LeadType.create({ name });
    return res.status(201).json({ success: true, data: type });
  } catch (error) {
    if (isPermissionError(error)) return res.status(503).json({ success: false, message: NO_PERMISSION_MESSAGE });
    console.error('crm createLeadType error:', error);
    return res.status(500).json({ success: false, message: 'Failed to add lead type' });
  }
};

// PUT /api/lead-types/:id — renaming also renames it on every lead using it.
const updateLeadType = async (req, res) => {
  try {
    const name = String(req.body.name || '').trim();
    if (!name) return res.status(400).json({ success: false, message: 'Name is required' });
    const type = await LeadType.findOne({ _id: req.params.id, isDeleted: { $ne: true } });
    if (!type) return res.status(404).json({ success: false, message: 'Lead type not found' });
    const clash = await LeadType.findOne({ nameKey: keyOf(name), _id: { $ne: type._id } });
    if (clash) return res.status(409).json({ success: false, message: `"${name}" already exists` });

    const oldName = type.name;
    type.name = name;
    await type.save();
    if (oldName !== name) await Lead.updateMany({ leadType: oldName }, { $set: { leadType: name } });
    return res.json({ success: true, data: type });
  } catch (error) {
    if (isPermissionError(error)) return res.status(503).json({ success: false, message: NO_PERMISSION_MESSAGE });
    console.error('crm updateLeadType error:', error);
    return res.status(500).json({ success: false, message: 'Failed to update lead type' });
  }
};

// DELETE /api/lead-types/:id — soft delete: it leaves the dropdowns, and
// leads already tagged with it keep showing it.
const deleteLeadType = async (req, res) => {
  try {
    const type = await LeadType.findByIdAndUpdate(req.params.id, { isDeleted: true }, { new: true });
    if (!type) return res.status(404).json({ success: false, message: 'Lead type not found' });
    return res.json({ success: true, message: 'Lead type removed' });
  } catch (error) {
    if (isPermissionError(error)) return res.status(503).json({ success: false, message: NO_PERMISSION_MESSAGE });
    console.error('crm deleteLeadType error:', error);
    return res.status(500).json({ success: false, message: 'Failed to remove lead type' });
  }
};

// Used by lead create/update: a lead can be set to an active category, kept
// on the one it already has, or cleared.
const isAllowedLeadType = async (value, current) => {
  const name = String(value ?? '').trim();
  if (!name || name === current) return true;
  try {
    await ensureDefaults();
    return !!(await LeadType.exists({ name, isDeleted: { $ne: true } }));
  } catch (error) {
    if (!isPermissionError(error)) throw error;
    return (await fallbackTypeNames()).includes(name);
  }
};

module.exports = { getLeadTypes, createLeadType, updateLeadType, deleteLeadType, isAllowedLeadType };
