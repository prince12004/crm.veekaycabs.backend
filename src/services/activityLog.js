const CrmUser = require('../models/CrmUser');

// Per-day attendance kept on the CRM user (crm_users is the collection the CRM's
// database user may write). Shape of user.activity["YYYY-MM-DD"]:
//   { firstLoginAt, lastLogoutAt, activeMs, idleMs,
//     events: [{ type: 'login' | 'logout', at, reason? }],
//     idle:   [{ from, to }] }
const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;
const KEEP_DAYS = 92;
// A heartbeat arrives every 30s; anything longer than this is a gap (laptop
// asleep, network down) and isn't counted as time spent.
const MAX_HEARTBEAT_GAP_MS = 90 * 1000;
// Shorter pauses are normal reading time, not an idle period worth listing.
const MIN_IDLE_PERIOD_MS = 2 * 60 * 1000;

const dayKey = (date = new Date()) => new Date(date.getTime() + IST_OFFSET_MS).toISOString().slice(0, 10);

const recordLogin = async (userId, at = new Date()) => {
  const key = dayKey(at);
  await CrmUser.updateOne({ _id: userId }, {
    $min: { [`activity.${key}.firstLoginAt`]: at },
    $push: { [`activity.${key}.events`]: { type: 'login', at } },
    $unset: { 'presence.idleSince': '' },
  });
  // Drop days past the retention window.
  const user = await CrmUser.findById(userId).select('+activity');
  const cutoff = dayKey(new Date(at.getTime() - KEEP_DAYS * 24 * 60 * 60 * 1000));
  const old = Object.keys(user?.activity || {}).filter((k) => k < cutoff);
  if (old.length) await CrmUser.updateOne({ _id: userId }, { $unset: Object.fromEntries(old.map((k) => [`activity.${k}`, ''])) });
};

const idlePeriodUpdate = (key, idleSince, at) => (
  idleSince && at - idleSince >= MIN_IDLE_PERIOD_MS
    ? { [`activity.${key}.idle`]: { from: idleSince, to: at } }
    : null
);

const recordLogout = async (user, reason, at = new Date()) => {
  const key = dayKey(at);
  const push = { [`activity.${key}.events`]: { type: 'logout', at, reason } };
  const idle = idlePeriodUpdate(key, user.presence?.idleSince, at);
  if (idle) Object.assign(push, idle);
  await CrmUser.updateOne({ _id: user._id }, {
    $max: { [`activity.${key}.lastLogoutAt`]: at },
    $push: push,
    $unset: { 'presence.idleSince': '' },
  });
};

// Builds the heartbeat's update: time since the last heartbeat counts as active
// if the user interacted, otherwise as idle; idle stretches are recorded once
// they end.
const heartbeatUpdate = (user, active, at = new Date()) => {
  const key = dayKey(at);
  const p = user.presence || {};
  const update = { $set: { 'presence.lastSeenAt': at } };
  const gap = p.lastSeenAt ? at - p.lastSeenAt : 0;
  if (gap > 0 && gap <= MAX_HEARTBEAT_GAP_MS) {
    update.$inc = { [`activity.${key}.${active ? 'activeMs' : 'idleMs'}`]: gap };
  }
  if (active) {
    update.$set['presence.lastActiveAt'] = at;
    if (p.idleSince) {
      update.$unset = { 'presence.idleSince': '' };
      const idle = idlePeriodUpdate(key, p.idleSince, at);
      if (idle) update.$push = idle;
    }
  } else if (!p.idleSince) {
    update.$set['presence.idleSince'] = p.lastActiveAt || at;
  }
  return update;
};

module.exports = { dayKey, recordLogin, recordLogout, heartbeatUpdate, KEEP_DAYS };
