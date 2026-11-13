const jwt = require('jsonwebtoken');
const bcrypt = require('bcryptjs');
const CrmUser = require('../models/CrmUser');
const { startSession, endSession } = require('../services/presenceService');

// `sid` ties the token to the current CRM session, so a salesperson signed
// out for inactivity can't keep using an old token.
const signToken = (user, sid) =>
  jwt.sign({ id: user._id, role: user.role, sid }, process.env.JWT_SECRET, {
    expiresIn: process.env.JWT_EXPIRES_IN || '7d',
  });

// POST /api/auth/login
const login = async (req, res) => {
  try {
    const { email, password } = req.body;
    if (!email || !password) {
      return res.status(400).json({ success: false, message: 'Email and password are required' });
    }

    const user = await CrmUser.findOne({ email: email.toLowerCase().trim() }).select('+password');
    if (!user || !user.isActive) {
      return res.status(401).json({ success: false, message: 'Invalid credentials' });
    }

    const match = await bcrypt.compare(password, user.password);
    if (!match) {
      return res.status(401).json({ success: false, message: 'Invalid credentials' });
    }

    const sid = await startSession(user);
    const token = signToken(user, sid);
    return res.json({
      success: true,
      data: {
        token,
        user: { id: user._id, name: user.name, email: user.email, role: user.role },
      },
    });
  } catch (error) {
    console.error('crm login error:', error);
    return res.status(500).json({ success: false, message: 'Login failed' });
  }
};

// POST /api/auth/logout { reason } — reason is 'inactive' when the browser's
// idle timer signs the user out, otherwise a normal sign out.
const logout = async (req, res) => {
  try {
    const reason = req.body?.reason === 'inactive' ? 'inactive' : 'manual';
    const moved = await endSession(req.crmUser, reason);
    return res.json({ success: true, data: { leadsReassigned: moved } });
  } catch (error) {
    console.error('crm logout error:', error);
    return res.status(500).json({ success: false, message: 'Logout failed' });
  }
};

// GET /api/auth/me
const me = async (req, res) => {
  const { _id, name, email, mobile, role, isActive, presence } = req.crmUser;
  return res.json({
    success: true,
    data: { id: _id, name, email, mobile, role, isActive, availability: presence?.availability || 'available' },
  });
};

module.exports = { login, logout, me };
