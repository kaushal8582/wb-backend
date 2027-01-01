import cron from 'node-cron';
import Tenant from '../models/Tenant.js';
import Contact from '../models/Contact.js';
import MessageLog from '../models/MessageLog.js';
import CreditTransaction from '../models/CreditTransaction.js';
import { decrypt } from '../utils/crypto.js';
import { resolveTenantSender } from '../utils/sender.js';
import {
  fetchTemplates,
  sendTemplateMessage,
  uploadMediaFromUrl,
} from '../services/whatsapp.service.js';

const TEMPLATE_NAME = 'hindi_template_name';
const LANGUAGE_CODE = 'en';
const CATEGORY = 'UTILITY';
const UTILITY_RATE_INR = 0.115;
const IST_TIMEZONE = 'Asia/Kolkata';

let isRunning = false;

function roundInr(value) {
  return Number(Number(value).toFixed(4));
}

function getIstDateString(date = new Date(), daysAhead = 0) {
  const istParts = new Intl.DateTimeFormat('en-CA', {
    timeZone: IST_TIMEZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(date);

  const year = Number(istParts.find((p) => p.type === 'year').value);
  const month = Number(istParts.find((p) => p.type === 'month').value);
  const day = Number(istParts.find((p) => p.type === 'day').value);

  const target = new Date(Date.UTC(year, month - 1, day + daysAhead));
  const y = target.getUTCFullYear();
  const m = String(target.getUTCMonth() + 1).padStart(2, '0');
  const d = String(target.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function getIstDayRange(daysAhead = 0) {
  const dateStr = getIstDateString(new Date(), daysAhead);
  return {
    start: new Date(`${dateStr}T00:00:00.000+05:30`),
    end: new Date(`${dateStr}T23:59:59.999+05:30`),
  };
}

function formatExpiryDate(date) {
  return new Date(date).toLocaleDateString('en-IN', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    timeZone: IST_TIMEZONE,
  });
}

async function processTenantReminders(tenant, todayRange) {
  const tenantSummary = {
    tenantId: String(tenant._id),
    tenantName: tenant.name,
    sent: 0,
    failed: 0,
    totalEligible: 0,
    skippedReason: null,
  };

  let sender;
  try {
    sender = resolveTenantSender(tenant);
  } catch (err) {
    tenantSummary.skippedReason = err.message;
    return tenantSummary;
  }

  const accessTokenEnc = tenant.whatsapp?.accessTokenEnc;
  if (!accessTokenEnc) {
    tenantSummary.skippedReason = 'Missing encrypted accessToken';
    return tenantSummary;
  }

  let accessToken;
  try {
    accessToken = decrypt(accessTokenEnc);
  } catch (err) {
    tenantSummary.skippedReason = `Failed to decrypt token: ${err.message}`;
    return tenantSummary;
  }

  const rules = tenant.reminderRules || { '30d': true, '7d': true, '1d': true };
  const dailyLimit = tenant.dailyLimit ?? 250;

  const targetDays = [];
  if (rules['30d']) targetDays.push(30);
  if (rules['7d']) targetDays.push(7);
  if (rules['1d']) targetDays.push(1);

  if (targetDays.length === 0) {
    tenantSummary.skippedReason = 'All reminder rules disabled';
    return tenantSummary;
  }

  const sentTodayCount = await MessageLog.countDocuments({
    tenantId: tenant._id,
    status: { $in: ['sent', 'delivered', 'read'] },
    sentAt: { $gte: todayRange.start, $lte: todayRange.end },
  });

  const remainingQuota = Math.max(0, dailyLimit - sentTodayCount);
  if (dailyLimit > 0 && remainingQuota === 0) {
    tenantSummary.skippedReason = `Daily limit (${dailyLimit}) reached`;
    return tenantSummary;
  }

  const expiryRanges = targetDays.map((days) => {
    const { start, end } = getIstDayRange(days);
    return { expiryDate: { $gte: start, $lte: end } };
  });

  const query = Contact.find({
    tenantId: tenant._id,
    renewalStatus: { $ne: 'RENEWED' },
    optedOut: { $ne: true },
    $and: [
      { $or: expiryRanges },
      {
        $or: [
          { lastRemindedAt: null },
          { lastRemindedAt: { $exists: false } },
          { lastRemindedAt: { $lt: todayRange.start } },
        ],
      },
    ],
  }).sort({ expiryDate: 1 });

  if (dailyLimit > 0) {
    query.limit(remainingQuota);
  }

  const contacts = await query;
  tenantSummary.totalEligible = contacts.length;

  // Resolve default header image once per tenant (upload sample image via Media API to avoid 131053)
  let headerImageUrl =
    tenant.whatsapp?.defaultHeaderImageUrl ||
    process.env.WA_DEFAULT_HEADER_IMAGE_URL ||
    undefined;
  let headerMediaId;

  if (!headerImageUrl && tenant.whatsapp?.wabaId) {
    try {
      const tplRes = await fetchTemplates({
        wabaId: tenant.whatsapp.wabaId,
        accessToken,
      });
      const tpl = (tplRes?.data || []).find((t) => t.name === TEMPLATE_NAME);
      const headerComp = (tpl?.components || []).find(
        (c) => String(c.type).toUpperCase() === 'HEADER'
      );
      if (
        headerComp &&
        String(headerComp.format).toUpperCase() === 'IMAGE' &&
        headerComp.example?.header_handle?.[0]
      ) {
        const sampleUrl = headerComp.example.header_handle[0];
        try {
          headerMediaId = await uploadMediaFromUrl({
            phoneNumberId: sender.phoneNumberId,
            accessToken,
            imageUrl: sampleUrl,
          });
        } catch (uploadErr) {
          console.warn(`[Cron][${tenant.slug}] Media upload failed, using URL:`, uploadErr.message);
          headerImageUrl = sampleUrl;
        }
      }
    } catch (err) {
      console.warn(`[Cron][${tenant.slug}] Could not resolve header image:`, err.message);
    }
  }

  for (const contact of contacts) {
    try {
      const response = await sendTemplateMessage({
        phoneNumberId: sender.phoneNumberId,
        accessToken,
        to: contact.phone,
        templateName: TEMPLATE_NAME,
        languageCode: LANGUAGE_CODE,
        parameters: [
          contact.name,
          contact.licenceNo,
          formatExpiryDate(contact.expiryDate),
        ],
        headerImageUrl: headerMediaId ? undefined : headerImageUrl,
        headerMediaId,
      });

      const wamid = response?.messages?.[0]?.id;
      const now = new Date();

      const logData = {
        tenantId: tenant._id,
        contactId: contact._id,
        phone: contact.phone,
        fromPhoneNumberId: sender.phoneNumberId,
        fromDisplayNumber: sender.displayPhoneNumber || sender.phoneNumberId,
        templateName: TEMPLATE_NAME,
        category: CATEGORY,
        status: 'sent',
        statusRank: 1,
        costInr: UTILITY_RATE_INR,
        sentAt: now,
      };

      if (wamid) {
        logData.wamid = wamid;
      }

      const log = await MessageLog.create(logData);

      const updatedTenant = await Tenant.findByIdAndUpdate(
        tenant._id,
        { $inc: { creditBalanceInr: -UTILITY_RATE_INR } },
        { new: true }
      );
      const balanceAfter = roundInr(updatedTenant?.creditBalanceInr ?? 0);

      await CreditTransaction.create({
        tenantId: tenant._id,
        type: 'MESSAGE_DEBIT',
        amountInr: UTILITY_RATE_INR,
        balanceAfter,
        referenceId: wamid || String(log._id),
        note: `Auto reminder (${TEMPLATE_NAME}) to ${contact.name} (${contact.phone})`,
        createdAt: now,
      });

      contact.lastRemindedAt = now;
      await contact.save();

      tenantSummary.sent += 1;
    } catch (err) {
      await MessageLog.create({
        tenantId: tenant._id,
        contactId: contact._id,
        phone: contact.phone,
        fromPhoneNumberId: sender.phoneNumberId,
        fromDisplayNumber: sender.displayPhoneNumber || sender.phoneNumberId,
        templateName: TEMPLATE_NAME,
        category: CATEGORY,
        status: 'failed',
        statusRank: 0,
        errorCode: err.code || null,
        errorReason: err.reason || err.message || 'Cron send failed',
        costInr: 0,
        sentAt: null,
      });

      tenantSummary.failed += 1;
      console.error(
        `[Cron][${tenant.slug}] Failed to send reminder to ${contact.phone}:`,
        err.message
      );
    }
  }

  return tenantSummary;
}

export async function runReminderJob() {
  if (isRunning) {
    console.log('[Cron] Reminder job already running, skipping overlap.');
    return null;
  }

  isRunning = true;
  const results = [];

  try {
    const tenants = await Tenant.find({
      isActive: true,
      'whatsapp.isConnected': true,
    });

    if (tenants.length === 0) {
      console.log('[Cron] No active connected tenants found; skipping run.');
      return { tenantsProcessed: 0, results };
    }

    const todayRange = getIstDayRange(0);

    for (const tenant of tenants) {
      try {
        const tenantSummary = await processTenantReminders(tenant, todayRange);
        results.push(tenantSummary);
      } catch (err) {
        console.error(`[Cron][${tenant.slug}] Tenant run error:`, err.message);
        results.push({
          tenantId: String(tenant._id),
          tenantName: tenant.name,
          sent: 0,
          failed: 0,
          error: err.message,
        });
      }
    }

    console.log('[Cron] Multi-tenant reminder job finished:', results);
    return { tenantsProcessed: tenants.length, results };
  } catch (err) {
    console.error('[Cron] Reminder job error:', err);
    throw err;
  } finally {
    isRunning = false;
  }
}

export function startReminderCron() {
  const task = cron.schedule(
    '0 10 * * *',
    () => {
      runReminderJob().catch(() => {});
    },
    { timezone: IST_TIMEZONE }
  );

  console.log('[Cron] Scheduled daily multi-tenant reminder job at 10:00 AM IST');
  return task;
}
