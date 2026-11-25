const express = require('express');
const router = express.Router();
const {
  heartbeat, setAvailability, getTeamActivity, getActivityReport, getActivityHistory,
} = require('../controllers/presenceController');
const { protect, superAdminOnly } = require('../middleware/auth');

router.use(protect);

router.post('/heartbeat', heartbeat);
router.patch('/availability', setAvailability);
router.get('/team', superAdminOnly, getTeamActivity);
router.get('/report', superAdminOnly, getActivityReport);
router.get('/history/:id', superAdminOnly, getActivityHistory);

module.exports = router;
