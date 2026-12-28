const express = require('express');
const router = express.Router();
const {
  getAllLeads, getStats, getLeadById, createLead, updateLead, assignLead, addActivity, getLostLeads, deleteLead, getCustomerLeads, markLeadLost, bulkDeleteLostLeads, bulkMarkLost,
} = require('../controllers/leadsController');
const { protect, superAdminOnly } = require('../middleware/auth');

router.use(protect);

router.get('/stats', getStats);
router.get('/lost', superAdminOnly, getLostLeads);
router.get('/customer/:mobile', getCustomerLeads);
router.get('/', getAllLeads);
router.post('/', createLead);
router.post('/bulk-delete', superAdminOnly, bulkDeleteLostLeads);
router.post('/bulk-lost', superAdminOnly, bulkMarkLost);
router.get('/:id', getLeadById);
router.put('/:id', updateLead);
router.patch('/:id/assign', superAdminOnly, assignLead);
router.patch('/:id/lost', superAdminOnly, markLeadLost);
router.delete('/:id', superAdminOnly, deleteLead);
router.post('/:id/activity', addActivity);

module.exports = router;
