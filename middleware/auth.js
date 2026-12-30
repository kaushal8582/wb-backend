import jwt from 'jsonwebtoken';
import User from '../models/User.js';
import Tenant from '../models/Tenant.js';

export async function requireAuth(req, res, next) {
  const jwtSecret = process.env.JWT_SECRET;
  if (!jwtSecret) {
    console.error('[Auth] Missing JWT_SECRET environment variable');
    return res.status(500).json({ error: 'Authentication is not configured on server' });
  }

  const header = req.get('Authorization') || '';
  if (!header.startsWith('Bearer ')) {
    return res.status(401).json({ error: 'Authorization Bearer token required' });
  }

  const token = header.slice('Bearer '.length).trim();
  if (!token) {
    return res.status(401).json({ error: 'Authentication token is missing' });
  }

  try {
    const decoded = jwt.verify(token, jwtSecret);
    const user = await User.findById(decoded.sub);

    if (!user) {
      return res.status(401).json({ error: 'User account not found' });
    }

    const tenant = await Tenant.findById(user.tenantId).select('isActive name slug plan');
    if (!tenant || !tenant.isActive) {
      return res.status(403).json({ error: 'Workspace is inactive or disabled' });
    }

    req.user = {
      _id: user._id,
      userId: user._id,
      tenantId: user.tenantId,
      name: user.name,
      email: user.email,
      role: user.role,
    };
    req.tenantSummary = tenant;

    return next();
  } catch (err) {
    if (err.name === 'TokenExpiredError') {
      return res.status(401).json({ error: 'Token expired, please sign in again' });
    }
    return res.status(401).json({ error: 'Invalid authentication token' });
  }
}

export function requireRole(...allowedRoles) {
  return (req, res, next) => {
    if (!req.user) {
      return res.status(401).json({ error: 'Authentication required' });
    }
    if (!allowedRoles.includes(req.user.role)) {
      return res.status(403).json({
        error: `Forbidden: requires role ${allowedRoles.join(' or ')}`,
      });
    }
    return next();
  };
}
