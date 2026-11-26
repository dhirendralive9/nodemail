const User = require("../models/User");

/**
 * Require a logged-in, still-valid session.
 * Rejects sessions for deleted users and sessions created before the user's
 * last password change (so changing a password signs out other devices).
 */
async function requireAuth(req, res, next) {
  if (!req.session || !req.session.userId) return res.redirect("/login");

  try {
    const user = await User.findById(req.session.userId).select("_id passwordChangedAt").lean();
    const loginAt = req.session.loginAt || 0;
    const changedAt = user && user.passwordChangedAt ? new Date(user.passwordChangedAt).getTime() : 0;

    if (!user || (changedAt && loginAt < changedAt)) {
      return req.session.destroy(() => res.redirect("/login"));
    }
    return next();
  } catch (err) {
    return next(err);
  }
}

module.exports = { requireAuth };
