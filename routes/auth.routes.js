import crypto from 'crypto';
import express from 'express';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import Tenant from '../models/Tenant.js';
import User from '../models/User.js';
import { requireAuth, requireRole } from '../middleware/auth.js';

const router = express.Router();

function slugify(value) {
  return String(value || '')
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
}

async function generateUniqueSlug(baseName) {
  const base = slugify(baseName) || 'workspace';
  let candidate = base;
  let exists = await Tenant.exists({ slug: candidate });
  if (!exists) return candidate;

  candidate = `${base}-${crypto.randomBytes(3).toString('hex')}`;
  exists = await Tenant.exists({ slug: candidate });
  return exists ? `${base}-${Date.now()}` : candidate;
}

function sanitizeTenant(tenant) {
  return {
    _id: tenant._id,
    name: tenant.name,
    slug: tenant.slug,
    plan: tenant.plan,
    creditBalanceInr: tenant.creditBalanceInr,
    dailyLimit: tenant.dailyLimit,
    sendTime: tenant.sendTime,
    reminderRules: tenant.reminderRules,
    isActive: tenant.isActive,
    whatsapp: {
      phoneNumberId: tenant.whatsapp?.phoneNumberId || '',
      wabaId: tenant.whatsapp?.wabaId || '',
      webhookVerifyToken: tenant.whatsapp?.webhookVerifyToken || '',
      isConnected: Boolean(tenant.whatsapp?.isConnected),
      hasAccessToken: Boolean(tenant.whatsapp?.accessTokenEnc),
    },
    createdAt: tenant.createdAt,
    updatedAt: tenant.updatedAt,
  };
}

function sanitizeUser(user) {
  return {
    _id: user._id,
    tenantId: user.tenantId,
    name: user.name,
    email: user.email,
    role: user.role,
    createdAt: user.createdAt,
  };
}

function signToken(user) {
  const secret = process.env.JWT_SECRET;
  if (!secret) {
    throw new Error('Missing JWT_SECRET environment variable');
  }
  return jwt.sign(
    {
      sub: String(user._id),
      tenantId: String(user.tenantId),
      role: user.role,
    },
    secret,
    { expiresIn: process.env.JWT_EXPIRES_IN || '7d' }
  );
}

// POST /api/auth/register — create a new tenant workspace + OWNER user
router.post('/register', async (req, res) => {
  let createdTenant = null;
  try {
    const {
      name,
      email,
      password,
      tenantName,
      companyName,
      organizationName,
      plan,
    } = req.body;

    const cleanName = String(name || '').trim();
    const cleanEmail = String(email || '').trim().toLowerCase();
    const cleanPassword = String(password || '');
    const workspaceName = String(
      tenantName || companyName || organizationName || (cleanName ? `${cleanName}'s Workspace` : '')
    ).trim();

    if (!cleanName || !cleanEmail || !cleanPassword || !workspaceName) {
      return res.status(400).json({
        error: 'name, email, password, and tenantName are required',
      });
    }

    if (cleanPassword.length < 8) {
      return res.status(400).json({
        error: 'Password must be at least 8 characters',
      });
    }

    const existing = await User.exists({ email: cleanEmail });
    if (existing) {
      return res.status(409).json({ error: 'An account with this email already exists' });
    }

    const allowedPlans = ['FREE', 'STARTER', 'PRO', 'ENTERPRISE'];
    const selectedPlan = plan && allowedPlans.includes(plan) ? plan : 'FREE';
    const slug = await generateUniqueSlug(workspaceName);
    const webhookVerifyToken = crypto.randomBytes(16).toString('hex');

    createdTenant = await Tenant.create({
      name: workspaceName,
      slug,
      plan: selectedPlan,
      creditBalanceInr: 0,
      whatsapp: {
        webhookVerifyToken,
        isConnected: false,
      },
      reminderRules: { '30d': true, '7d': true, '1d': true },
      dailyLimit: 250,
      sendTime: '10:00',
      isActive: true,
    });

    const passwordHash = await bcrypt.hash(cleanPassword, 10);

    const user = await User.create({
      tenantId: createdTenant._id,
      name: cleanName,
      email: cleanEmail,
      passwordHash,
      role: 'OWNER',
    });

    const token = signToken(user);

    return res.status(201).json({
      token,
      user: sanitizeUser(user),
      tenant: sanitizeTenant(createdTenant),
    });
  } catch (err) {
    if (createdTenant?._id) {
      await Tenant.findByIdAndDelete(createdTenant._id).catch(() => {});
    }
    if (err.code === 11000) {
      return res.status(409).json({ error: 'Email or workspace slug already exists' });
    }
    return res.status(500).json({ error: err.message });
  }
});

// POST /api/auth/login — authenticate and issue JWT
router.post('/login', async (req, res) => {
  try {
    const cleanEmail = String(req.body.email || '').trim().toLowerCase();
    const password = String(req.body.password || '');

    if (!cleanEmail || !password) {
      return res.status(400).json({ error: 'email and password are required' });
    }

    const user = await User.findOne({ email: cleanEmail }).select('+passwordHash');
    if (!user) {
      return res.status(401).json({ error: 'Invalid email or password' });
    }

    const matches = await bcrypt.compare(password, user.passwordHash);
    if (!matches) {
      return res.status(401).json({ error: 'Invalid email or password' });
    }

    const tenant = await Tenant.findById(user.tenantId);
    if (!tenant || !tenant.isActive) {
      return res.status(403).json({ error: 'Workspace is inactive or disabled' });
    }

    const token = signToken(user);

    return res.json({
      token,
      user: sanitizeUser(user),
      tenant: sanitizeTenant(tenant),
    });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

// GET /api/auth/me — return authenticated user + sanitized tenant
router.get('/me', requireAuth, async (req, res) => {
  try {
    const [user, tenant] = await Promise.all([
      User.findById(req.user._id),
      Tenant.findById(req.user.tenantId),
    ]);

    if (!user || !tenant) {
      return res.status(404).json({ error: 'Account or workspace not found' });
    }

    return res.json({
      user: sanitizeUser(user),
      tenant: sanitizeTenant(tenant),
    });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

// POST /api/auth/invite — add a team member under current tenant (OWNER/ADMIN only)
router.post('/invite', requireAuth, requireRole('OWNER', 'ADMIN'), async (req, res) => {
  try {
    const cleanName = String(req.body.name || '').trim();
    const cleanEmail = String(req.body.email || '').trim().toLowerCase();
    const password = String(req.body.password || '');
    const requestedRole = String(req.body.role || 'STAFF').toUpperCase();

    if (!cleanName || !cleanEmail || !password) {
      return res.status(400).json({ error: 'name, email, and password are required' });
    }

    if (password.length < 8) {
      return res.status(400).json({ error: 'Password must be at least 8 characters' });
    }

    if (!['ADMIN', 'STAFF'].includes(requestedRole)) {
      return res.status(400).json({ error: 'Invited role must be ADMIN or STAFF' });
    }

    if (requestedRole === 'ADMIN' && req.user.role !== 'OWNER') {
      return res.status(403).json({ error: 'Only an OWNER can invite ADMIN users' });
    }

    const existing = await User.exists({ email: cleanEmail });
    if (existing) {
      return res.status(409).json({ error: 'A user with this email already exists' });
    }

    const passwordHash = await bcrypt.hash(password, 10);

    const invitedUser = await User.create({
      tenantId: req.user.tenantId,
      name: cleanName,
      email: cleanEmail,
      passwordHash,
      role: requestedRole,
    });

    return res.status(201).json({
      message: 'Team member added',
      user: sanitizeUser(invitedUser),
    });
  } catch (err) {
    if (err.code === 11000) {
      return res.status(409).json({ error: 'A user with this email already exists' });
    }
    return res.status(500).json({ error: err.message });
  }
});

export default router;
