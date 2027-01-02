import crypto from 'crypto';
import express from 'express';
import Contact from '../models/Contact.js';
import MessageLog from '../models/MessageLog.js';
import Tenant from '../models/Tenant.js';
import { decrypt } from '../utils/crypto.js';
import {
  normalizePhone,
  sendInteractiveButtons,
  sendTextMessage,
} from '../services/whatsapp.service.js';

const router = express.Router();

const STATUS_RANK = {
  queued: 0,
  sent: 1,
  delivered: 2,
  read: 3,
};

function verifySignature(rawBody, signatureHeader, appSecret) {
  if (!appSecret || !signatureHeader || !signatureHeader.startsWith('sha256=')) {
    return false;
  }

  const expectedHex = crypto
    .createHmac('sha256', appSecret)
    .update(rawBody)
    .digest('hex');
  const receivedHex = signatureHeader.slice('sha256='.length);

  const expectedBuf = Buffer.from(expectedHex, 'utf8');
  const receivedBuf = Buffer.from(receivedHex, 'utf8');

  if (expectedBuf.length !== receivedBuf.length) {
    return false;
  }

  return crypto.timingSafeEqual(expectedBuf, receivedBuf);
}

const DEFAULT_AUTO_REPLIES = {
  pricingHeader: 'Here are our FSSAI License Renewal Plans:',
  pricingFooter: 'How would you like to proceed?',
  pricingEmptyText: 'Please contact our team for the latest FSSAI renewal pricing.',
  docsButtonTitle: 'Required Documents',
  docsReplyText: [
    'Please share the following documents for your FSSAI License Renewal:',
    '1. Existing FSSAI License copy',
    '2. Aadhaar & PAN card',
    '3. Passport-size photo',
    '4. Address proof (electricity bill / rent agreement)',
    '',
    'You can reply directly here with the documents or photos.',
  ].join('\n'),
  renewButtonTitle: 'Start Renewal',
  renewReplyText:
    'Thank you! Our FSSAI compliance team has received your renewal request and will contact you shortly to complete the process.',
};

export function resolveAutoReplyButtons(autoReplies = {}) {
  if (
    autoReplies.buttonsCustomized ||
    (Array.isArray(autoReplies.buttons) && autoReplies.buttons.length > 0)
  ) {
    return (autoReplies.buttons || []).map((b) => ({
      id: String(b.id || '').trim(),
      title: String(b.title || '').trim().slice(0, 20),
      replyText: String(b.replyText || '').trim(),
      isActive: b.isActive !== false,
    }));
  }

  return [
    {
      id: 'DOCS_REQUIRED',
      title: String(autoReplies.docsButtonTitle || DEFAULT_AUTO_REPLIES.docsButtonTitle)
        .trim()
        .slice(0, 20),
      replyText: autoReplies.docsReplyText || DEFAULT_AUTO_REPLIES.docsReplyText,
      isActive: true,
    },
    {
      id: 'PROCEED_RENEW',
      title: String(autoReplies.renewButtonTitle || DEFAULT_AUTO_REPLIES.renewButtonTitle)
        .trim()
        .slice(0, 20),
      replyText: autoReplies.renewReplyText || DEFAULT_AUTO_REPLIES.renewReplyText,
      isActive: true,
    },
  ];
}

export function formatPricingMessage(pricingPlans = [], autoReplies = {}) {
  const activePlans = pricingPlans.filter((p) => p && p.isActive !== false);

  if (activePlans.length === 0) {
    return autoReplies.pricingEmptyText || DEFAULT_AUTO_REPLIES.pricingEmptyText;
  }

  const header =
    autoReplies.pricingHeader !== undefined && autoReplies.pricingHeader !== ''
      ? autoReplies.pricingHeader
      : DEFAULT_AUTO_REPLIES.pricingHeader;
  const footer =
    autoReplies.pricingFooter !== undefined
      ? autoReplies.pricingFooter
      : DEFAULT_AUTO_REPLIES.pricingFooter;

  const lines = activePlans.map((plan) => {
    const price = Number(plan.priceInr || 0).toLocaleString('en-IN');
    const note = plan.note && String(plan.note).trim() ? ` (${String(plan.note).trim()})` : '';
    return `• ${plan.label}: ₹${price}${note}`;
  });

  const parts = [];
  if (header) parts.push(header);
  parts.push(...lines);
  if (footer) {
    parts.push('');
    parts.push(footer);
  }
  return parts.join('\n');
}

async function logServiceReply({
  tenant,
  phoneNumberId,
  fromPhone,
  replyTag,
  response,
  error,
}) {
  const tenantId = tenant._id;
  const cleanPhone = normalizePhone(fromPhone);
  const contact = await Contact.findOne({ tenantId, phone: cleanPhone }).select('_id');
  const senderEntry = (tenant.whatsapp?.phoneNumbers || []).find(
    (n) => n.phoneNumberId === String(phoneNumberId)
  );
  const fromDisplayNumber = senderEntry?.displayPhoneNumber || String(phoneNumberId);
  const now = new Date();

  if (error) {
    await MessageLog.create({
      tenantId,
      ...(contact?._id ? { contactId: contact._id } : {}),
      phone: cleanPhone,
      fromPhoneNumberId: String(phoneNumberId),
      fromDisplayNumber,
      templateName: replyTag,
      category: 'SERVICE',
      status: 'failed',
      statusRank: 0,
      errorCode: error.code || null,
      errorReason: error.reason || error.message || 'Auto-reply failed',
      costInr: 0,
      sentAt: null,
    });
    return;
  }

  const wamid = response?.messages?.[0]?.id;
  const logData = {
    tenantId,
    ...(contact?._id ? { contactId: contact._id } : {}),
    phone: cleanPhone,
    fromPhoneNumberId: String(phoneNumberId),
    fromDisplayNumber,
    templateName: replyTag,
    category: 'SERVICE',
    status: 'sent',
    statusRank: 1,
    costInr: 0,
    sentAt: now,
  };

  if (wamid) {
    logData.wamid = wamid;
  }

  await MessageLog.create(logData);
}

async function handleIncomingMessage(tenant, phoneNumberId, message) {
  const fromPhone = message.from;
  const textBody =
    message.text?.body ??
    message.button?.text ??
    message.interactive?.button_reply?.title ??
    message.interactive?.list_reply?.title ??
    null;

  console.log('[Webhook] Incoming customer reply:', {
    tenantId: String(tenant._id),
    tenantName: tenant.name,
    phoneNumberId,
    from: fromPhone,
    wamid: message.id,
    type: message.type,
    text: textBody,
    timestamp: message.timestamp
      ? new Date(Number(message.timestamp) * 1000).toISOString()
      : null,
  });

  if (!fromPhone) return;

  const isSeePricing =
    message.type === 'button' &&
    String(message.button?.text || '').trim().toLowerCase() === 'see pricing';

  const buttonReplyId =
    message.type === 'interactive' ? message.interactive?.button_reply?.id : null;

  if (!isSeePricing && !buttonReplyId) {
    return;
  }

  const accessTokenEnc = tenant.whatsapp?.accessTokenEnc;
  if (!accessTokenEnc) {
    console.warn(
      `[Webhook] Cannot send auto-reply for tenant ${tenant.name}: missing accessTokenEnc`
    );
    return;
  }

  let accessToken;
  try {
    accessToken = decrypt(accessTokenEnc);
  } catch (err) {
    console.error(
      `[Webhook] Failed to decrypt token for tenant ${tenant.name}:`,
      err.message
    );
    return;
  }

  const replies = { ...DEFAULT_AUTO_REPLIES, ...(tenant.autoReplies || {}) };
  const allButtons = resolveAutoReplyButtons(tenant.autoReplies || {});
  const activeButtons = allButtons
    .filter((b) => b.isActive !== false && b.title)
    .slice(0, 3);

  if (isSeePricing) {
    const pricingText = formatPricingMessage(tenant.pricingPlans || [], replies);

    try {
      const response =
        activeButtons.length > 0
          ? await sendInteractiveButtons({
              phoneNumberId,
              accessToken,
              to: fromPhone,
              bodyText: pricingText,
              buttons: activeButtons.map((b) => ({ id: b.id, title: b.title })),
            })
          : await sendTextMessage({
              phoneNumberId,
              accessToken,
              to: fromPhone,
              text: pricingText,
            });
      await logServiceReply({
        tenant,
        phoneNumberId,
        fromPhone,
        replyTag: 'auto_reply:see_pricing',
        response,
      });
    } catch (err) {
      console.error('[Webhook] See Pricing auto-reply failed:', err.message);
      await logServiceReply({
        tenant,
        phoneNumberId,
        fromPhone,
        replyTag: 'auto_reply:see_pricing',
        error: err,
      });
    }
    return;
  }

  if (buttonReplyId) {
    const matchedBtn = allButtons.find((b) => b.id === buttonReplyId);
    if (!matchedBtn || !matchedBtn.replyText) {
      console.warn(`[Webhook] No auto-reply configured for button ID: ${buttonReplyId}`);
      return;
    }

    const replyTag = `auto_reply:${buttonReplyId.toLowerCase()}`;
    try {
      const response = await sendTextMessage({
        phoneNumberId,
        accessToken,
        to: fromPhone,
        text: matchedBtn.replyText,
      });
      await logServiceReply({
        tenant,
        phoneNumberId,
        fromPhone,
        replyTag,
        response,
      });
    } catch (err) {
      console.error(`[Webhook] ${buttonReplyId} auto-reply failed:`, err.message);
      await logServiceReply({
        tenant,
        phoneNumberId,
        fromPhone,
        replyTag,
        error: err,
      });
    }
  }
}

async function processStatusUpdate(tenantId, statusEvent) {
  const wamid = statusEvent.id;
  const newStatus = statusEvent.status;

  if (!wamid || !newStatus) return;

  const eventDate = statusEvent.timestamp
    ? new Date(Number(statusEvent.timestamp) * 1000)
    : null;

  if (newStatus === 'failed') {
    const firstError = statusEvent.errors?.[0];
    const errorCode = firstError?.code != null ? String(firstError.code) : null;
    const errorReason =
      firstError?.error_data?.details ||
      firstError?.message ||
      firstError?.title ||
      null;

    await MessageLog.findOneAndUpdate(
      { tenantId, wamid, status: { $nin: ['delivered', 'read'] } },
      {
        $set: {
          status: 'failed',
          errorCode,
          errorReason,
        },
      }
    );
    return;
  }

  const newRank = STATUS_RANK[newStatus];
  if (newRank == null) return;

  const updateFields = {
    status: newStatus,
    statusRank: newRank,
  };

  if (newStatus === 'sent' && eventDate) {
    updateFields.sentAt = eventDate;
  }

  await MessageLog.findOneAndUpdate(
    {
      tenantId,
      wamid,
      statusRank: { $lt: newRank },
      status: { $ne: 'failed' },
    },
    { $set: updateFields }
  );
}

async function processWebhookPayload(payload) {
  const entries = payload?.entry;
  if (!Array.isArray(entries)) return;

  for (const entry of entries) {
    const changes = entry?.changes;
    if (!Array.isArray(changes)) continue;

    for (const change of changes) {
      const value = change?.value;
      if (!value) continue;

      const phoneNumberId = value.metadata?.phone_number_id;
      if (!phoneNumberId) {
        console.warn('[Webhook] Skipping event without metadata.phone_number_id');
        continue;
      }

      const tenant = await Tenant.findOne({
        isActive: true,
        $or: [
          { 'whatsapp.phoneNumbers.phoneNumberId': String(phoneNumberId) },
          { 'whatsapp.phoneNumberId': String(phoneNumberId) },
        ],
      }).select(
        '_id name whatsapp.phoneNumberId whatsapp.phoneNumbers whatsapp.accessTokenEnc pricingPlans autoReplies'
      );

      if (!tenant) {
        console.warn(
          `[Webhook] No active tenant matched phone_number_id: ${phoneNumberId}`
        );
        continue;
      }

      if (Array.isArray(value.statuses)) {
        for (const statusEvent of value.statuses) {
          await processStatusUpdate(tenant._id, statusEvent);
        }
      }

      if (Array.isArray(value.messages)) {
        for (const message of value.messages) {
          await handleIncomingMessage(tenant, phoneNumberId, message);
        }
      }
    }
  }
}

// GET /api/webhook — Meta verification handshake (tenant token or global env token)
router.get('/', async (req, res) => {
  const mode = req.query['hub.mode'];
  const token = req.query['hub.verify_token'];
  const challenge = req.query['hub.challenge'];

  if (mode !== 'subscribe' || !token) {
    return res.sendStatus(403);
  }

  try {
    const envToken = process.env.WA_WEBHOOK_VERIFY_TOKEN;
    if (envToken && token === envToken) {
      return res.status(200).send(challenge);
    }

    const tenantMatch = await Tenant.exists({
      'whatsapp.webhookVerifyToken': String(token),
      isActive: true,
    });

    if (tenantMatch) {
      return res.status(200).send(challenge);
    }

    return res.sendStatus(403);
  } catch (err) {
    console.error('[Webhook] Verification error:', err.message);
    return res.sendStatus(500);
  }
});

// POST /api/webhook — Meta status updates, incoming replies & interactive button flows
router.post('/', express.raw({ type: 'application/json' }), (req, res) => {
  const appSecret = process.env.WA_APP_SECRET;
  const signature = req.get('x-hub-signature-256');

  if (!appSecret) {
    console.error('[Webhook] WA_APP_SECRET is not configured');
    return res.sendStatus(500);
  }

  if (!Buffer.isBuffer(req.body) || !verifySignature(req.body, signature, appSecret)) {
    console.warn('[Webhook] Invalid x-hub-signature-256 signature');
    return res.sendStatus(401);
  }

  let payload;
  try {
    payload = JSON.parse(req.body.toString('utf8'));
  } catch {
    return res.status(400).json({ error: 'Invalid JSON payload' });
  }

  res.sendStatus(200);

  processWebhookPayload(payload).catch((err) => {
    console.error('[Webhook] Error processing event:', err);
  });
});

export default router;
