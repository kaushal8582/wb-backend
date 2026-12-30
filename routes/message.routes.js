import express from 'express';
import mongoose from 'mongoose';
import Contact from '../models/Contact.js';
import MessageLog from '../models/MessageLog.js';
import CreditTransaction from '../models/CreditTransaction.js';
import Tenant from '../models/Tenant.js';
import { requireAuth } from '../middleware/auth.js';
import { decrypt } from '../utils/crypto.js';
import { resolveTenantSender } from '../utils/sender.js';
import {
  fetchTemplates,
  sendTemplateMessage,
} from '../services/whatsapp.service.js';

const router = express.Router();

router.use(requireAuth);

const DEFAULT_TEMPLATE_NAME = 'hindi_template_name';
const DEFAULT_LANGUAGE_CODE = 'en';
const DEFAULT_CATEGORY = 'UTILITY';
const UTILITY_RATE_INR = 0.115;

function roundInr(value) {
  return Number(Number(value).toFixed(4));
}

function escapeRegex(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function formatExpiryDate(date) {
  if (!date) return '';
  return new Date(date).toLocaleDateString('en-IN', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    timeZone: 'Asia/Kolkata',
  });
}

function getTenantWhatsAppCreds(
  tenant,
  { requireWaba = false, senderPhoneNumberId } = {}
) {
  const wabaId = tenant?.whatsapp?.wabaId;
  const accessTokenEnc = tenant?.whatsapp?.accessTokenEnc;

  if (!accessTokenEnc) {
    const err = new Error('WhatsApp access token is not configured for this workspace');
    err.status = 400;
    throw err;
  }

  if (requireWaba) {
    if (!wabaId) {
      const err = new Error('WhatsApp WABA ID is not configured for this workspace');
      err.status = 400;
      throw err;
    }
    return { wabaId, accessToken: decrypt(accessTokenEnc) };
  }

  const sender = resolveTenantSender(tenant, senderPhoneNumberId);
  return {
    phoneNumberId: sender.phoneNumberId,
    displayPhoneNumber: sender.displayPhoneNumber,
    wabaId,
    accessToken: decrypt(accessTokenEnc),
  };
}

async function resolveHeaderImageUrl({
  explicitUrl,
  explicitMediaId,
  tenant,
  creds,
  templateName,
}) {
  if (explicitMediaId) return { headerMediaId: explicitMediaId, headerImageUrl: undefined };

  const configured =
    (explicitUrl && String(explicitUrl).trim()) ||
    tenant.whatsapp?.defaultHeaderImageUrl ||
    process.env.WA_DEFAULT_HEADER_IMAGE_URL ||
    '';

  if (configured) {
    return { headerImageUrl: configured, headerMediaId: undefined };
  }

  // Auto-fallback: if the template on Meta requires an IMAGE header, use its sample header_handle URL
  if (creds.wabaId) {
    try {
      const tplRes = await fetchTemplates({
        wabaId: creds.wabaId,
        accessToken: creds.accessToken,
      });
      const tpl = (tplRes?.data || []).find((t) => t.name === templateName);
      const headerComp = (tpl?.components || []).find(
        (c) => String(c.type).toUpperCase() === 'HEADER'
      );
      if (
        headerComp &&
        String(headerComp.format).toUpperCase() === 'IMAGE' &&
        headerComp.example?.header_handle?.[0]
      ) {
        return {
          headerImageUrl: headerComp.example.header_handle[0],
          headerMediaId: undefined,
        };
      }
    } catch (err) {
      console.warn('[Messages] Could not auto-resolve template header image:', err.message);
    }
  }

  return { headerImageUrl: undefined, headerMediaId: undefined };
}

async function sendReminderToContact(
  tenant,
  creds,
  contact,
  {
    templateName = DEFAULT_TEMPLATE_NAME,
    languageCode = DEFAULT_LANGUAGE_CODE,
    category = DEFAULT_CATEGORY,
    headerImageUrl,
    headerMediaId,
  } = {}
) {
  const tenantId = tenant._id;
  const parameters = [
    contact.name,
    contact.licenceNo,
    formatExpiryDate(contact.expiryDate),
  ];

  const resolved =
    headerImageUrl || headerMediaId
      ? { headerImageUrl, headerMediaId }
      : await resolveHeaderImageUrl({
          explicitUrl: headerImageUrl,
          explicitMediaId: headerMediaId,
          tenant,
          creds,
          templateName,
        });

  try {
    const response = await sendTemplateMessage({
      phoneNumberId: creds.phoneNumberId,
      accessToken: creds.accessToken,
      to: contact.phone,
      templateName,
      languageCode,
      parameters,
      headerImageUrl: resolved.headerMediaId ? undefined : resolved.headerImageUrl,
      headerMediaId: resolved.headerMediaId,
    });

    const wamid = response?.messages?.[0]?.id;
    const now = new Date();
    const costInr = category === 'UTILITY' ? UTILITY_RATE_INR : 0;

    const logData = {
      tenantId,
      contactId: contact._id,
      phone: contact.phone,
      fromPhoneNumberId: creds.phoneNumberId,
      fromDisplayNumber: creds.displayPhoneNumber || creds.phoneNumberId,
      templateName,
      category,
      status: 'sent',
      statusRank: 1,
      costInr,
      sentAt: now,
    };

    if (wamid) {
      logData.wamid = wamid;
    }

    const log = await MessageLog.create(logData);

    if (costInr > 0) {
      const updatedTenant = await Tenant.findByIdAndUpdate(
        tenantId,
        { $inc: { creditBalanceInr: -costInr } },
        { new: true }
      );
      const balanceAfter = roundInr(updatedTenant?.creditBalanceInr ?? 0);
      await CreditTransaction.create({
        tenantId,
        type: 'MESSAGE_DEBIT',
        amountInr: costInr,
        balanceAfter,
        referenceId: wamid || String(log._id),
        note: `Reminder (${templateName}) to ${contact.name} (${contact.phone})`,
        createdAt: now,
      });
    }

    contact.lastRemindedAt = now;
    await contact.save();

    return { ok: true, log, response };
  } catch (err) {
    const log = await MessageLog.create({
      tenantId,
      contactId: contact._id,
      phone: contact.phone,
      fromPhoneNumberId: creds.phoneNumberId,
      fromDisplayNumber: creds.displayPhoneNumber || creds.phoneNumberId,
      templateName,
      category,
      status: 'failed',
      statusRank: 0,
      errorCode: err.code || null,
      errorReason: err.reason || err.message || 'Failed to send message',
      costInr: 0,
      sentAt: null,
    });

    return { ok: false, log, error: err.message };
  }
}

// POST /api/messages/send-reminder — send single reminder scoped to tenant
router.post('/send-reminder', async (req, res) => {
  try {
    const {
      contactId,
      templateName,
      languageCode,
      category,
      headerImageUrl,
      headerMediaId,
      senderPhoneNumberId,
    } = req.body;

    if (!contactId || !mongoose.Types.ObjectId.isValid(contactId)) {
      return res.status(400).json({ error: 'Valid contactId is required' });
    }

    const [tenant, contact] = await Promise.all([
      Tenant.findById(req.user.tenantId),
      Contact.findOne({ _id: contactId, tenantId: req.user.tenantId }),
    ]);

    if (!contact) {
      return res.status(404).json({ error: 'Contact not found' });
    }

    if (contact.optedOut) {
      return res.status(400).json({ error: 'Contact has opted out of messages' });
    }

    const creds = getTenantWhatsAppCreds(tenant, { senderPhoneNumberId });
    const result = await sendReminderToContact(tenant, creds, contact, {
      templateName,
      languageCode,
      category,
      headerImageUrl,
      headerMediaId,
    });

    if (!result.ok) {
      return res.status(502).json({
        error: result.error,
        log: result.log,
      });
    }

    res.json({
      message: 'Reminder sent',
      log: result.log,
    });
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});

// POST /api/messages/bulk-send — send reminders to multiple contacts scoped to tenant
router.post('/bulk-send', async (req, res) => {
  try {
    const {
      contactIds,
      templateName,
      languageCode,
      category,
      headerImageUrl,
      headerMediaId,
      senderPhoneNumberId,
    } = req.body;

    if (!Array.isArray(contactIds) || contactIds.length === 0) {
      return res.status(400).json({ error: 'contactIds must be a non-empty array' });
    }

    const tenant = await Tenant.findById(req.user.tenantId);
    const creds = getTenantWhatsAppCreds(tenant, { senderPhoneNumberId });

    // Resolve header image once for the whole bulk batch
    const resolvedHeader = await resolveHeaderImageUrl({
      explicitUrl: headerImageUrl,
      explicitMediaId: headerMediaId,
      tenant,
      creds,
      templateName: templateName || DEFAULT_TEMPLATE_NAME,
    });

    const validIds = contactIds.filter((id) => mongoose.Types.ObjectId.isValid(id));
    const contacts = await Contact.find({
      _id: { $in: validIds },
      tenantId: req.user.tenantId,
    });
    const contactMap = new Map(contacts.map((c) => [String(c._id), c]));

    const results = [];
    let sent = 0;
    let failed = 0;
    let skipped = 0;

    for (const id of contactIds) {
      const contact = contactMap.get(String(id));

      if (!contact) {
        skipped += 1;
        results.push({ contactId: id, status: 'skipped', reason: 'Contact not found or invalid ID' });
        continue;
      }

      if (contact.optedOut) {
        skipped += 1;
        results.push({ contactId: id, phone: contact.phone, status: 'skipped', reason: 'Opted out' });
        continue;
      }

      const outcome = await sendReminderToContact(tenant, creds, contact, {
        templateName,
        languageCode,
        category,
        headerImageUrl: resolvedHeader.headerImageUrl,
        headerMediaId: resolvedHeader.headerMediaId,
      });

      if (outcome.ok) {
        sent += 1;
        results.push({
          contactId: id,
          phone: contact.phone,
          status: 'sent',
          wamid: outcome.log.wamid,
          logId: outcome.log._id,
        });
      } else {
        failed += 1;
        results.push({
          contactId: id,
          phone: contact.phone,
          status: 'failed',
          error: outcome.error,
          logId: outcome.log._id,
        });
      }
    }

    res.json({
      total: contactIds.length,
      sent,
      failed,
      skipped,
      results,
    });
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});

// GET /api/messages/logs — paginated & filterable tenant-scoped logs
router.get('/logs', async (req, res) => {
  try {
    const {
      status,
      contactId,
      phone,
      templateName,
      category,
      fromDate,
      toDate,
      search,
      page = '1',
      limit = '25',
    } = req.query;

    const filter = { tenantId: req.user.tenantId };

    if (status && ['queued', 'sent', 'delivered', 'read', 'failed'].includes(status)) {
      filter.status = status;
    }

    if (contactId && mongoose.Types.ObjectId.isValid(contactId)) {
      filter.contactId = contactId;
    }

    if (phone) {
      filter.phone = new RegExp(escapeRegex(String(phone).trim()), 'i');
    }

    if (templateName) {
      filter.templateName = String(templateName).trim();
    }

    if (category) {
      filter.category = String(category).trim();
    }

    if (search) {
      const regex = new RegExp(escapeRegex(String(search).trim()), 'i');
      filter.$or = [{ phone: regex }, { wamid: regex }, { errorReason: regex }];
    }

    if (fromDate || toDate) {
      filter.createdAt = {};
      if (fromDate) filter.createdAt.$gte = new Date(fromDate);
      if (toDate) {
        const end = new Date(toDate);
        end.setHours(23, 59, 59, 999);
        filter.createdAt.$lte = end;
      }
    }

    const pageNum = Math.max(1, parseInt(page, 10) || 1);
    const limitNum = Math.min(100, Math.max(1, parseInt(limit, 10) || 25));
    const skip = (pageNum - 1) * limitNum;

    const [logs, total] = await Promise.all([
      MessageLog.find(filter)
        .populate('contactId', 'name phone licenceNo expiryDate renewalStatus')
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limitNum),
      MessageLog.countDocuments(filter),
    ]);

    res.json({
      data: logs,
      pagination: {
        total,
        page: pageNum,
        limit: limitNum,
        totalPages: Math.ceil(total / limitNum),
      },
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// GET /api/messages/templates — sync/fetch templates from Meta for current tenant
router.get('/templates', async (req, res) => {
  try {
    const tenant = await Tenant.findById(req.user.tenantId);
    const creds = getTenantWhatsAppCreds(tenant, { requireWaba: true });
    const result = await fetchTemplates({
      wabaId: creds.wabaId,
      accessToken: creds.accessToken,
    });
    const templates = result?.data || [];

    res.json({
      count: templates.length,
      templates,
    });
  } catch (err) {
    res.status(err.status || 502).json({
      error: err.message,
      code: err.code || null,
    });
  }
});

export default router;
