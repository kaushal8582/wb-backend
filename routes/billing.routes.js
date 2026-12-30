import express from 'express';
import mongoose from 'mongoose';
import MessageLog from '../models/MessageLog.js';
import CreditTransaction from '../models/CreditTransaction.js';
import Tenant from '../models/Tenant.js';
import { requireAuth, requireRole } from '../middleware/auth.js';

const router = express.Router();

router.use(requireAuth);

const UTILITY_RATE_INR = 0.115;
const IST_TIMEZONE = 'Asia/Kolkata';

function roundInr(value) {
  return Number(Number(value).toFixed(4));
}

function getStartOfCurrentMonthIst() {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: IST_TIMEZONE,
    year: 'numeric',
    month: '2-digit',
  }).formatToParts(new Date());

  const year = parts.find((p) => p.type === 'year').value;
  const month = parts.find((p) => p.type === 'month').value;
  return new Date(`${year}-${month}-01T00:00:00.000+05:30`);
}

// GET /api/billing/summary — tenant-scoped balance, monthly spend, message delivery counts
router.get('/summary', async (req, res) => {
  try {
    const tenantObjectId = new mongoose.Types.ObjectId(req.user.tenantId);
    const monthStart = getStartOfCurrentMonthIst();

    const [tenant, monthlyTxAgg, statusAgg] = await Promise.all([
      Tenant.findById(req.user.tenantId).select('creditBalanceInr plan'),
      CreditTransaction.aggregate([
        {
          $match: {
            tenantId: tenantObjectId,
            createdAt: { $gte: monthStart },
            type: { $in: ['MESSAGE_DEBIT', 'REFUND'] },
          },
        },
        {
          $group: {
            _id: '$type',
            total: { $sum: '$amountInr' },
          },
        },
      ]),
      MessageLog.aggregate([
        { $match: { tenantId: tenantObjectId } },
        {
          $group: {
            _id: '$status',
            count: { $sum: 1 },
          },
        },
      ]),
    ]);

    const currentBalance = roundInr(tenant?.creditBalanceInr ?? 0);

    let monthDebit = 0;
    let monthRefund = 0;
    for (const row of monthlyTxAgg) {
      if (row._id === 'MESSAGE_DEBIT') monthDebit = row.total;
      if (row._id === 'REFUND') monthRefund = row.total;
    }

    const monthlySpend = roundInr(Math.max(0, monthDebit - monthRefund));

    const statusBreakdown = {
      queued: 0,
      sent: 0,
      delivered: 0,
      read: 0,
      failed: 0,
    };

    for (const row of statusAgg) {
      if (row._id in statusBreakdown) {
        statusBreakdown[row._id] = row.count;
      }
    }

    const totalRead = statusBreakdown.read;
    const totalDelivered = statusBreakdown.delivered + statusBreakdown.read;
    const totalSent =
      statusBreakdown.sent + statusBreakdown.delivered + statusBreakdown.read;
    const totalFailed = statusBreakdown.failed;
    const totalMessages = totalSent + totalFailed + statusBreakdown.queued;

    res.json({
      currency: 'INR',
      utilityRateInr: UTILITY_RATE_INR,
      plan: tenant?.plan || 'FREE',
      currentBalance,
      monthlySpend,
      totalMessages,
      totalSent,
      totalDelivered,
      totalRead,
      totalFailed,
      statusBreakdown,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// GET /api/billing/transactions — tenant-scoped paginated & filterable ledger
router.get('/transactions', async (req, res) => {
  try {
    const { type, fromDate, toDate, page = '1', limit = '25' } = req.query;
    const filter = { tenantId: req.user.tenantId };

    if (type && ['TOPUP', 'MESSAGE_DEBIT', 'REFUND'].includes(type)) {
      filter.type = type;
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

    const [transactions, total] = await Promise.all([
      CreditTransaction.find(filter)
        .sort({ createdAt: -1, _id: -1 })
        .skip(skip)
        .limit(limitNum),
      CreditTransaction.countDocuments(filter),
    ]);

    res.json({
      data: transactions,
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

// POST /api/billing/topup — manual credit entry (OWNER/ADMIN only)
router.post('/topup', requireRole('OWNER', 'ADMIN'), async (req, res) => {
  try {
    const { amountInr, referenceId, note } = req.body;
    const amount = Number(amountInr);

    if (!Number.isFinite(amount) || amount <= 0) {
      return res.status(400).json({ error: 'amountInr must be a positive number' });
    }

    const roundedAmount = roundInr(amount);
    const updatedTenant = await Tenant.findByIdAndUpdate(
      req.user.tenantId,
      { $inc: { creditBalanceInr: roundedAmount } },
      { new: true }
    );

    if (!updatedTenant) {
      return res.status(404).json({ error: 'Workspace not found' });
    }

    const balanceAfter = roundInr(updatedTenant.creditBalanceInr);

    const transaction = await CreditTransaction.create({
      tenantId: req.user.tenantId,
      type: 'TOPUP',
      amountInr: roundedAmount,
      balanceAfter,
      referenceId: referenceId ? String(referenceId).trim() : null,
      note: note ? String(note).trim() : 'Manual credit top-up',
      createdAt: new Date(),
    });

    res.status(201).json({
      message: 'Credits added successfully',
      transaction,
      currentBalance: balanceAfter,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

export default router;
