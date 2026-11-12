const express = require('express');
const router = express.Router();
const { getLeadTypes, createLeadType, updateLeadType, deleteLeadType } = require('../controllers/leadTypesController');
const { protect, superAdminOnly } = require('../middleware/auth');

router.use(protect);

router.get('/', getLeadTypes);
router.post('/', superAdminOnly, createLeadType);
router.put('/:id', superAdminOnly, updateLeadType);
router.delete('/:id', superAdminOnly, deleteLeadType);

module.exports = router;
