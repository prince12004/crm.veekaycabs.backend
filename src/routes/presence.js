const express = require('express');
const router = express.Router();
const { heartbeat, setAvailability, getTeamActivity } = require('../controllers/presenceController');
const { protect, superAdminOnly } = require('../middleware/auth');

router.use(protect);

router.post('/heartbeat', heartbeat);
router.patch('/availability', setAvailability);
router.get('/team', superAdminOnly, getTeamActivity);

module.exports = router;
