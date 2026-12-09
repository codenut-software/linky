// Stateless session: a signed JWT in an HttpOnly cookie. Replaces
// express-session + connect-sqlite3, which cannot work on Lambda's ephemeral,
// per-execution-environment filesystem.
//
// The payload carries only { sub: <google profile id> }. Keeping it minimal
// means the cookie holds no PII, and requireAuth needs zero DynamoDB reads --
// strictly better than the old deserializeUser, which did a SELECT per request.
//
// The session slides: it lasts SESSION_TTL_DAYS, and requireAuth and /auth/me
// re-issue it (at most once per REFRESH_AFTER_SEC) whenever it is used, so a user
// only has to sign in again after SESSION_TTL_DAYS without a visit.

const jwt = require('jsonwebtoken');
const { getConfig } = require('./config');

const COOKIE_NAME = 'linky_session';
const SESSION_TTL_DAYS = 90;
const MAX_AGE_MS = SESSION_TTL_DAYS * 24 * 60 * 60 * 1000;
const REFRESH_AFTER_SEC = 24 * 60 * 60; // re-issue at most once a day

function baseCookieOptions() {
  return {
    httpOnly: true,
    secure: process.env.NODE_ENV === 'production',
    sameSite: 'lax',
    path: '/',
  };
}

async function signSession(googleId) {
  const { jwtSecret } = await getConfig();
  if (!jwtSecret) throw new Error('jwtSecret is not configured');
  return jwt.sign({ sub: String(googleId) }, jwtSecret, {
    algorithm: 'HS256',
    expiresIn: `${SESSION_TTL_DAYS}d`,
  });
}

function setSessionCookie(res, token) {
  res.cookie(COOKIE_NAME, token, {
    ...baseCookieOptions(),
    maxAge: MAX_AGE_MS,
  });
}

// No maxAge here: clearCookie sets an expiry in the past, and a conflicting
// maxAge confuses some browsers.
function clearSessionCookie(res) {
  res.clearCookie(COOKIE_NAME, baseCookieOptions());
}

// Returns { id, iat } or null. Never throws for a bad token.
async function readSession(req) {
  const token = req.cookies && req.cookies[COOKIE_NAME];
  if (!token) return null;

  const { jwtSecret } = await getConfig();
  if (!jwtSecret) throw new Error('jwtSecret is not configured');

  try {
    const claims = jwt.verify(token, jwtSecret, { algorithms: ['HS256'] });
    if (!claims || !claims.sub) return null;
    return { id: claims.sub, iat: claims.iat };
  } catch (err) {
    return null;
  }
}

// Slides the session window: re-issues the cookie once the token is older than
// REFRESH_AFTER_SEC. A failed refresh must not fail the request it rides on.
async function refreshSessionIfStale(res, session) {
  const ageSec = Math.floor(Date.now() / 1000) - (session.iat || 0);
  if (ageSec <= REFRESH_AFTER_SEC) return;

  try {
    setSessionCookie(res, await signSession(session.id));
  } catch (err) {
    console.error('Session refresh failed', err);
  }
}

// Same 401 body as the original requireAuth in routes/links.js.
async function requireAuth(req, res, next) {
  try {
    const session = await readSession(req);
    if (!session) {
      clearSessionCookie(res); // stop the browser resending a dead cookie
      return res.status(401).json({ error: 'Not authenticated' });
    }
    await refreshSessionIfStale(res, session);
    req.user = { id: session.id };
    next();
  } catch (err) {
    next(err);
  }
}

module.exports = {
  COOKIE_NAME,
  signSession,
  setSessionCookie,
  clearSessionCookie,
  readSession,
  refreshSessionIfStale,
  requireAuth,
};
