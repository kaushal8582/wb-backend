import express from 'express';
import mongoose from 'mongoose';
import multer from 'multer';
import Tenant from '../models/Tenant.js';
import { requireAuth, requireRole } from '../middleware/auth.js';
import { encrypt, decrypt } from '../utils/crypto.js';
import { resolveTenantSender } from '../utils/sender.js';
import {
  fetchAppId,
  fetchPhoneNumberInfo,
  fetchTemplates,
  getBusinessProfile,
  updateBusinessProfile,
  uploadProfilePicture,
} from '../services/whatsapp.service.js';

const router = express.Router();

router.use(requireAuth);

const photoUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => {
    const allowed = ['image/jpeg', 'image/png'];
    if (allowed.includes(file.mimetype)) {
      return cb(null, true);
    }
    return cb(new Error('Only JPG and PNG images are allowed'));
  },
});

function getTenantProfileCreds(tenant, requestedPhoneNumberId) {
  const accessTokenEnc = tenant?.whatsapp?.accessTokenEnc;
  if (!accessTokenEnc) {
    const err = new Error('Configure phoneNumberId and accessToken in Settings first');
    err.status = 400;
    throw err;
  }

  const sender = resolveTenantSender(tenant, requestedPhoneNumberId);
  const accessToken = decrypt(accessTokenEnc);
  return { phoneNumberId: sender.phoneNumberId, accessToken };
}

const SEND_TIME_REGEX = /^([01]\d|2[0-3]):([0-5]\d)$/;

function formatSettingsResponse(tenant) {
  return {
    tenantId: tenant._id,
    name: tenant.name,
    slug: tenant.slug,
    plan: tenant.plan,
    creditBalanceInr: tenant.creditBalanceInr,
    phoneNumberId: tenant.whatsapp?.phoneNumberId || '',
    phoneNumbers: tenant.whatsapp?.phoneNumbers || [],
    wabaId: tenant.whatsapp?.wabaId || '',
    webhookVerifyToken: tenant.whatsapp?.webhookVerifyToken || '',
    defaultHeaderImageUrl: tenant.whatsapp?.defaultHeaderImageUrl || '',
    isConnected: Boolean(tenant.whatsapp?.isConnected),
    hasAccessToken: Boolean(tenant.whatsapp?.accessTokenEnc),
    pricingPlans: tenant.pricingPlans || [],
    autoReplies: tenant.autoReplies || {},
    dailyLimit: tenant.dailyLimit ?? 250,
    reminderRules: tenant.reminderRules || { '30d': true, '7d': true, '1d': true },
    sendTime: tenant.sendTime || '10:00',
    isActive: tenant.isActive,
    updatedAt: tenant.updatedAt,
  };
}

// GET /api/settings — read current tenant's WhatsApp & reminder settings
router.get('/', async (req, res) => {
  try {
    const tenant = await Tenant.findById(req.user.tenantId);
    if (!tenant) {
      return res.status(404).json({ error: 'Workspace not found' });
    }
    res.json(formatSettingsResponse(tenant));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// PUT /api/settings — update tenant reminder rules & WhatsApp config (OWNER/ADMIN only)
router.put('/', requireRole('OWNER', 'ADMIN'), async (req, res) => {
  try {
    const {
      phoneNumberId,
      wabaId,
      accessToken,
      webhookVerifyToken,
      defaultHeaderImageUrl,
      dailyLimit,
      reminderRules,
      sendTime,
    } = req.body;

    const tenant = await Tenant.findById(req.user.tenantId);
    if (!tenant) {
      return res.status(404).json({ error: 'Workspace not found' });
    }

    if (!tenant.whatsapp) {
      tenant.whatsapp = {};
    }

    if (phoneNumberId !== undefined) {
      const cleaned = String(phoneNumberId).trim();
      if (cleaned) {
        tenant.whatsapp.phoneNumberId = cleaned;
      } else {
        tenant.whatsapp.phoneNumberId = undefined;
      }
    }

    if (wabaId !== undefined) {
      tenant.whatsapp.wabaId = String(wabaId).trim();
    }

    if (webhookVerifyToken !== undefined) {
      tenant.whatsapp.webhookVerifyToken = String(webhookVerifyToken).trim();
    }

    if (defaultHeaderImageUrl !== undefined) {
      tenant.whatsapp.defaultHeaderImageUrl = String(defaultHeaderImageUrl).trim();
    }

    if (typeof accessToken === 'string' && accessToken.trim().length > 0) {
      tenant.whatsapp.accessTokenEnc = encrypt(accessToken.trim());
    }

    if (dailyLimit !== undefined) {
      const limitNum = Number(dailyLimit);
      if (!Number.isInteger(limitNum) || limitNum < 1) {
        return res.status(400).json({ error: 'dailyLimit must be a positive integer' });
      }
      tenant.dailyLimit = limitNum;
    }

    if (reminderRules && typeof reminderRules === 'object') {
      if (!tenant.reminderRules) {
        tenant.reminderRules = { '30d': true, '7d': true, '1d': true };
      }
      for (const key of ['30d', '7d', '1d']) {
        if (reminderRules[key] !== undefined) {
          tenant.reminderRules[key] = Boolean(reminderRules[key]);
        }
      }
      tenant.markModified('reminderRules');
    }

    if (sendTime !== undefined) {
      const timeStr = String(sendTime).trim();
      if (!SEND_TIME_REGEX.test(timeStr)) {
        return res.status(400).json({ error: 'sendTime must be in HH:mm (24-hour) format' });
      }
      tenant.sendTime = timeStr;
    }

    tenant.markModified('whatsapp');
    await tenant.save();
    res.json(formatSettingsResponse(tenant));
  } catch (err) {
    if (err.code === 11000) {
      return res.status(409).json({
        error: 'This phoneNumberId is already connected to another workspace',
      });
    }
    res.status(500).json({ error: err.message });
  }
});

// PUT /api/settings/auto-replies — customize pricing message & interactive button replies
router.put('/auto-replies', requireRole('OWNER', 'ADMIN'), async (req, res) => {
  try {
    const tenant = await Tenant.findById(req.user.tenantId);
    if (!tenant) {
      return res.status(404).json({ error: 'Workspace not found' });
    }

    const {
      pricingHeader,
      pricingFooter,
      pricingEmptyText,
      docsButtonTitle,
      docsReplyText,
      renewButtonTitle,
      renewReplyText,
      buttons,
    } = req.body;

    if (buttons !== undefined) {
      if (!Array.isArray(buttons)) {
        return res.status(400).json({ error: 'buttons must be an array' });
      }
      if (buttons.length > 3) {
        return res.status(400).json({
          error: 'Meta WhatsApp supports a maximum of 3 reply buttons',
        });
      }

      const usedIds = new Set();
      const sanitizedButtons = [];
      for (let i = 0; i < buttons.length; i += 1) {
        const btn = buttons[i] || {};
        const title = String(btn.title || '').trim();
        const replyText = String(btn.replyText || '').trim();

        if (!title || title.length > 20) {
          return res.status(400).json({
            error: `Button ${i + 1} title must be between 1 and 20 characters`,
          });
        }
        if (!replyText) {
          return res.status(400).json({
            error: `Button ${i + 1} replyText cannot be empty`,
          });
        }

        let id = String(btn.id || '')
          .trim()
          .toUpperCase()
          .replace(/[^A-Z0-9_]+/g, '_')
          .slice(0, 64);
        if (!id || usedIds.has(id)) {
          id = `BTN_${i + 1}_${Date.now().toString(36).toUpperCase()}`;
        }
        usedIds.add(id);

        sanitizedButtons.push({
          id,
          title,
          replyText,
          isActive: btn.isActive !== false,
        });
      }

      tenant.autoReplies.buttons = sanitizedButtons;
      tenant.autoReplies.buttonsCustomized = true;
    }

    if (docsButtonTitle !== undefined) {
      const title = String(docsButtonTitle).trim();
      if (!title || title.length > 20) {
        return res.status(400).json({
          error: 'docsButtonTitle must be between 1 and 20 characters',
        });
      }
      tenant.autoReplies.docsButtonTitle = title;
    }

    if (renewButtonTitle !== undefined) {
      const title = String(renewButtonTitle).trim();
      if (!title || title.length > 20) {
        return res.status(400).json({
          error: 'renewButtonTitle must be between 1 and 20 characters',
        });
      }
      tenant.autoReplies.renewButtonTitle = title;
    }

    if (pricingHeader !== undefined) {
      tenant.autoReplies.pricingHeader = String(pricingHeader).trim();
    }
    if (pricingFooter !== undefined) {
      tenant.autoReplies.pricingFooter = String(pricingFooter).trim();
    }
    if (pricingEmptyText !== undefined) {
      tenant.autoReplies.pricingEmptyText = String(pricingEmptyText).trim();
    }
    if (docsReplyText !== undefined) {
      const text = String(docsReplyText).trim();
      if (!text) {
        return res.status(400).json({ error: 'docsReplyText cannot be empty' });
      }
      tenant.autoReplies.docsReplyText = text;
    }
    if (renewReplyText !== undefined) {
      const text = String(renewReplyText).trim();
      if (!text) {
        return res.status(400).json({ error: 'renewReplyText cannot be empty' });
      }
      tenant.autoReplies.renewReplyText = text;
    }

    tenant.markModified('autoReplies');
    await tenant.save();

    return res.json({
      message: 'Auto-reply messages saved',
      autoReplies: tenant.autoReplies,
    });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

// GET /api/settings/phone-numbers — return tenant's connected sender phone numbers
router.get('/phone-numbers', async (req, res) => {
  try {
    const tenant = await Tenant.findById(req.user.tenantId).select(
      'whatsapp.phoneNumbers whatsapp.phoneNumberId'
    );
    if (!tenant) {
      return res.status(404).json({ error: 'Workspace not found' });
    }
    res.json({
      phoneNumbers: tenant.whatsapp?.phoneNumbers || [],
      legacyPhoneNumberId: tenant.whatsapp?.phoneNumberId || '',
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/settings/phone-numbers — add a new sender phone number (OWNER/ADMIN only)
router.post('/phone-numbers', requireRole('OWNER', 'ADMIN'), async (req, res) => {
  try {
    const phoneNumberId = String(req.body.phoneNumberId || '').trim();
    const displayPhoneNumber = String(req.body.displayPhoneNumber || '').trim();
    const label = String(req.body.label || 'Primary').trim() || 'Primary';
    const requestedDefault = Boolean(req.body.isDefault);

    if (!phoneNumberId || !displayPhoneNumber) {
      return res.status(400).json({
        error: 'phoneNumberId and displayPhoneNumber are required',
      });
    }

    const tenant = await Tenant.findById(req.user.tenantId);
    if (!tenant) {
      return res.status(404).json({ error: 'Workspace not found' });
    }

    if (!tenant.whatsapp) tenant.whatsapp = {};
    if (!Array.isArray(tenant.whatsapp.phoneNumbers)) {
      tenant.whatsapp.phoneNumbers = [];
    }

    const existsInTenant = tenant.whatsapp.phoneNumbers.some(
      (n) => n.phoneNumberId === phoneNumberId
    );
    if (existsInTenant) {
      return res.status(409).json({
        error: 'This phoneNumberId is already added to your workspace',
      });
    }

    // Ensure globally unique across tenants
    const existsOther = await Tenant.exists({
      _id: { $ne: tenant._id },
      $or: [
        { 'whatsapp.phoneNumbers.phoneNumberId': phoneNumberId },
        { 'whatsapp.phoneNumberId': phoneNumberId },
      ],
    });
    if (existsOther) {
      return res.status(409).json({
        error: 'This phoneNumberId is already connected to another workspace',
      });
    }

    const shouldBeDefault =
      requestedDefault || tenant.whatsapp.phoneNumbers.length === 0;

    if (shouldBeDefault) {
      tenant.whatsapp.phoneNumbers.forEach((n) => {
        n.isDefault = false;
      });
      tenant.whatsapp.phoneNumberId = phoneNumberId;
    }

    tenant.whatsapp.phoneNumbers.push({
      phoneNumberId,
      displayPhoneNumber,
      label,
      isDefault: shouldBeDefault,
    });

    tenant.markModified('whatsapp');
    await tenant.save();

    const created =
      tenant.whatsapp.phoneNumbers[tenant.whatsapp.phoneNumbers.length - 1];

    return res.status(201).json({
      phoneNumber: created,
      phoneNumbers: tenant.whatsapp.phoneNumbers,
    });
  } catch (err) {
    if (err.code === 11000) {
      return res.status(409).json({
        error: 'This phoneNumberId is already connected to another workspace',
      });
    }
    return res.status(500).json({ error: err.message });
  }
});

// PUT /api/settings/phone-numbers/:phoneNumberId/default — mark as default sender
router.put(
  '/phone-numbers/:phoneNumberId/default',
  requireRole('OWNER', 'ADMIN'),
  async (req, res) => {
    try {
      const targetId = String(req.params.phoneNumberId).trim();
      const tenant = await Tenant.findById(req.user.tenantId);
      if (!tenant) {
        return res.status(404).json({ error: 'Workspace not found' });
      }

      const list = tenant.whatsapp?.phoneNumbers || [];
      const found = list.find((n) => n.phoneNumberId === targetId);
      if (!found) {
        return res.status(404).json({ error: 'Sender phone number not found' });
      }

      list.forEach((n) => {
        n.isDefault = n.phoneNumberId === targetId;
      });
      tenant.whatsapp.phoneNumberId = targetId;

      tenant.markModified('whatsapp');
      await tenant.save();

      return res.json({
        message: 'Default sender updated',
        phoneNumbers: tenant.whatsapp.phoneNumbers,
      });
    } catch (err) {
      return res.status(500).json({ error: err.message });
    }
  }
);

// DELETE /api/settings/phone-numbers/:phoneNumberId — remove a sender number
router.delete(
  '/phone-numbers/:phoneNumberId',
  requireRole('OWNER', 'ADMIN'),
  async (req, res) => {
    try {
      const targetId = String(req.params.phoneNumberId).trim();
      const tenant = await Tenant.findById(req.user.tenantId);
      if (!tenant) {
        return res.status(404).json({ error: 'Workspace not found' });
      }

      const list = tenant.whatsapp?.phoneNumbers || [];
      const idx = list.findIndex((n) => n.phoneNumberId === targetId);
      if (idx === -1) {
        return res.status(404).json({ error: 'Sender phone number not found' });
      }

      if (list.length <= 1) {
        return res.status(400).json({
          error: 'Cannot delete the last remaining sender phone number',
        });
      }

      const wasDefault = list[idx].isDefault;
      list.splice(idx, 1);

      if (wasDefault && list.length > 0) {
        list[0].isDefault = true;
        tenant.whatsapp.phoneNumberId = list[0].phoneNumberId;
      }

      tenant.markModified('whatsapp');
      await tenant.save();

      return res.json({
        message: 'Phone number removed',
        phoneNumbers: tenant.whatsapp.phoneNumbers,
      });
    } catch (err) {
      return res.status(500).json({ error: err.message });
    }
  }
);

// GET /api/settings/pricing — return current tenant's pricing plans
router.get('/pricing', async (req, res) => {
  try {
    const tenant = await Tenant.findById(req.user.tenantId).select('pricingPlans');
    if (!tenant) {
      return res.status(404).json({ error: 'Workspace not found' });
    }
    res.json({ pricingPlans: tenant.pricingPlans || [] });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/settings/pricing — add a new pricing plan (OWNER/ADMIN only)
router.post('/pricing', requireRole('OWNER', 'ADMIN'), async (req, res) => {
  try {
    const { label, durationYears, priceInr, note, isActive } = req.body;
    const cleanLabel = String(label || '').trim();
    const price = Number(priceInr);

    if (!cleanLabel) {
      return res.status(400).json({ error: 'label is required' });
    }
    if (!Number.isFinite(price) || price < 0) {
      return res.status(400).json({ error: 'priceInr must be a non-negative number' });
    }

    const duration =
      durationYears !== undefined && durationYears !== '' && durationYears !== null
        ? Number(durationYears)
        : null;

    if (duration !== null && (!Number.isFinite(duration) || duration <= 0)) {
      return res.status(400).json({ error: 'durationYears must be a positive number' });
    }

    const tenant = await Tenant.findById(req.user.tenantId);
    if (!tenant) {
      return res.status(404).json({ error: 'Workspace not found' });
    }

    tenant.pricingPlans.push({
      label: cleanLabel,
      durationYears: duration,
      priceInr: price,
      note: note ? String(note).trim() : '',
      isActive: isActive !== undefined ? Boolean(isActive) : true,
    });

    await tenant.save();
    const createdPlan = tenant.pricingPlans[tenant.pricingPlans.length - 1];

    res.status(201).json({
      plan: createdPlan,
      pricingPlans: tenant.pricingPlans,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// PUT /api/settings/pricing/:planId — update an existing plan or toggle isActive
router.put('/pricing/:planId', requireRole('OWNER', 'ADMIN'), async (req, res) => {
  if (!mongoose.Types.ObjectId.isValid(req.params.planId)) {
    return res.status(400).json({ error: 'Invalid planId' });
  }

  try {
    const tenant = await Tenant.findById(req.user.tenantId);
    if (!tenant) {
      return res.status(404).json({ error: 'Workspace not found' });
    }

    const plan = tenant.pricingPlans.id(req.params.planId);
    if (!plan) {
      return res.status(404).json({ error: 'Pricing plan not found' });
    }

    const { label, durationYears, priceInr, note, isActive } = req.body;

    if (label !== undefined) {
      const cleanLabel = String(label).trim();
      if (!cleanLabel) {
        return res.status(400).json({ error: 'label cannot be empty' });
      }
      plan.label = cleanLabel;
    }

    if (durationYears !== undefined) {
      if (durationYears === '' || durationYears === null) {
        plan.durationYears = null;
      } else {
        const duration = Number(durationYears);
        if (!Number.isFinite(duration) || duration <= 0) {
          return res.status(400).json({ error: 'durationYears must be a positive number' });
        }
        plan.durationYears = duration;
      }
    }

    if (priceInr !== undefined) {
      const price = Number(priceInr);
      if (!Number.isFinite(price) || price < 0) {
        return res.status(400).json({ error: 'priceInr must be a non-negative number' });
      }
      plan.priceInr = price;
    }

    if (note !== undefined) {
      plan.note = String(note).trim();
    }

    if (isActive !== undefined) {
      plan.isActive = Boolean(isActive);
    }

    await tenant.save();
    res.json({
      plan,
      pricingPlans: tenant.pricingPlans,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// DELETE /api/settings/pricing/:planId — delete a pricing plan
router.delete('/pricing/:planId', requireRole('OWNER', 'ADMIN'), async (req, res) => {
  if (!mongoose.Types.ObjectId.isValid(req.params.planId)) {
    return res.status(400).json({ error: 'Invalid planId' });
  }

  try {
    const tenant = await Tenant.findById(req.user.tenantId);
    if (!tenant) {
      return res.status(404).json({ error: 'Workspace not found' });
    }

    const plan = tenant.pricingPlans.id(req.params.planId);
    if (!plan) {
      return res.status(404).json({ error: 'Pricing plan not found' });
    }

    plan.deleteOne();
    await tenant.save();

    res.json({
      message: 'Pricing plan deleted',
      pricingPlans: tenant.pricingPlans,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// GET /api/settings/whatsapp-profile — fetch live Meta Business Profile for tenant
router.get('/whatsapp-profile', async (req, res) => {
  try {
    const tenant = await Tenant.findById(req.user.tenantId);
    if (!tenant) {
      return res.status(404).json({ error: 'Workspace not found' });
    }

    const { phoneNumberId, accessToken } = getTenantProfileCreds(
      tenant,
      req.query.phoneNumberId
    );
    const [profileRes, phoneRes] = await Promise.allSettled([
      getBusinessProfile({ phoneNumberId, accessToken }),
      fetchPhoneNumberInfo({ phoneNumberId, accessToken }),
    ]);

    if (profileRes.status === 'rejected') {
      const err = profileRes.reason;
      return res.status(err.status || 502).json({
        error: err.message,
        code: err.code || null,
      });
    }

    const phoneData = phoneRes.status === 'fulfilled' ? phoneRes.value : {};

    return res.json({
      profile: profileRes.value,
      phoneInfo: {
        id: phoneData.id || phoneNumberId,
        displayPhoneNumber: phoneData.display_phone_number || null,
        verifiedName: phoneData.verified_name || null,
        qualityRating: phoneData.quality_rating || null,
        status: phoneData.status || null,
      },
    });
  } catch (err) {
    return res.status(err.status || 500).json({ error: err.message });
  }
});

// POST /api/settings/whatsapp-profile — update Business Profile on Meta (OWNER/ADMIN only)
router.post('/whatsapp-profile', requireRole('OWNER', 'ADMIN'), async (req, res) => {
  try {
    const tenant = await Tenant.findById(req.user.tenantId);
    if (!tenant) {
      return res.status(404).json({ error: 'Workspace not found' });
    }

    const { about, address, description, email, vertical, websites } = req.body;

    if (about !== undefined && String(about).length > 139) {
      return res.status(400).json({ error: 'about must be 139 characters or fewer' });
    }
    if (description !== undefined && String(description).length > 512) {
      return res.status(400).json({ error: 'description must be 512 characters or fewer' });
    }
    if (websites !== undefined) {
      if (!Array.isArray(websites)) {
        return res.status(400).json({ error: 'websites must be an array of URLs' });
      }
      const nonEmpty = websites.map((w) => String(w || '').trim()).filter(Boolean);
      if (nonEmpty.length > 2) {
        return res.status(400).json({ error: 'Maximum of 2 websites allowed' });
      }
    }

    const { phoneNumberId, accessToken } = getTenantProfileCreds(
      tenant,
      req.body.phoneNumberId
    );
    await updateBusinessProfile({
      phoneNumberId,
      accessToken,
      profile: { about, address, description, email, vertical, websites },
    });

    const updatedProfile = await getBusinessProfile({ phoneNumberId, accessToken });

    return res.json({
      message: 'WhatsApp Business Profile updated',
      profile: updatedProfile,
    });
  } catch (err) {
    return res.status(err.status || 502).json({
      error: err.message,
      code: err.code || null,
    });
  }
});

// POST /api/settings/whatsapp-profile/photo — upload new profile picture via Resumable Upload API
router.post(
  '/whatsapp-profile/photo',
  requireRole('OWNER', 'ADMIN'),
  photoUpload.single('photo'),
  async (req, res) => {
    if (!req.file) {
      return res.status(400).json({ error: 'Image file is required (field name: photo)' });
    }

    try {
      const tenant = await Tenant.findById(req.user.tenantId);
      if (!tenant) {
        return res.status(404).json({ error: 'Workspace not found' });
      }

      const { phoneNumberId, accessToken } = getTenantProfileCreds(
        tenant,
        req.body?.phoneNumberId || req.query?.phoneNumberId
      );
      const appId = process.env.WA_APP_ID || (await fetchAppId({ accessToken }));

      const handle = await uploadProfilePicture({
        appId,
        accessToken,
        fileBuffer: req.file.buffer,
        mimeType: req.file.mimetype,
        fileSize: req.file.size,
        fileName: req.file.originalname || 'profile.jpg',
      });

      await updateBusinessProfile({
        phoneNumberId,
        accessToken,
        profile: { profile_picture_handle: handle },
      });

      const updatedProfile = await getBusinessProfile({ phoneNumberId, accessToken });

      return res.json({
        message: 'WhatsApp profile picture updated',
        profile: updatedProfile,
      });
    } catch (err) {
      return res.status(err.status || 502).json({
        error: err.message,
        code: err.code || null,
      });
    }
  }
);

// POST /api/settings/test-connection — live Meta Graph API check for current tenant
router.post('/test-connection', async (req, res) => {
  try {
    const tenant = await Tenant.findById(req.user.tenantId);
    if (!tenant) {
      return res.status(404).json({ ok: false, error: 'Workspace not found' });
    }

    const phoneNumberId = tenant.whatsapp?.phoneNumberId;
    const wabaId = tenant.whatsapp?.wabaId;
    const accessTokenEnc = tenant.whatsapp?.accessTokenEnc;

    if (!phoneNumberId || !accessTokenEnc) {
      return res.status(400).json({
        ok: false,
        error: 'Configure phoneNumberId and accessToken in workspace settings first',
      });
    }

    let accessToken;
    try {
      accessToken = decrypt(accessTokenEnc);
    } catch (err) {
      return res.status(500).json({
        ok: false,
        error: `Failed to decrypt accessToken: ${err.message}`,
      });
    }

    try {
      const phoneData = await fetchPhoneNumberInfo({
        phoneNumberId,
        accessToken,
      });

      let templateCount = null;
      if (wabaId) {
        const templateData = await fetchTemplates({
          wabaId,
          accessToken,
        });
        templateCount = Array.isArray(templateData?.data) ? templateData.data.length : 0;
      }

      tenant.whatsapp.isConnected = true;
      tenant.markModified('whatsapp');
      await tenant.save();

      return res.json({
        ok: true,
        message: 'Successfully connected to Meta WhatsApp Cloud API',
        graphVersion: process.env.WA_GRAPH_VERSION || 'v25.0',
        phone: {
          id: phoneData.id,
          displayPhoneNumber: phoneData.display_phone_number || null,
          verifiedName: phoneData.verified_name || null,
          qualityRating: phoneData.quality_rating || null,
          status: phoneData.status || null,
        },
        templateCount,
        checkedAt: new Date().toISOString(),
      });
    } catch (err) {
      tenant.whatsapp.isConnected = false;
      tenant.markModified('whatsapp');
      await tenant.save();

      return res.status(err.status || 502).json({
        ok: false,
        error: err.message,
        code: err.code || null,
      });
    }
  } catch (err) {
    return res.status(500).json({
      ok: false,
      error: err.message,
    });
  }
});

// Handle multer photo upload errors cleanly as JSON
router.use((err, _req, res, _next) => {
  if (
    err instanceof multer.MulterError ||
    err.message === 'Only JPG and PNG images are allowed'
  ) {
    return res.status(400).json({ error: err.message });
  }
  return res.status(500).json({ error: err.message || 'Internal server error' });
});

export default router;
