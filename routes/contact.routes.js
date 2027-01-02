import { Readable } from 'stream';
import express from 'express';
import mongoose from 'mongoose';
import multer from 'multer';
import csvParser from 'csv-parser';
import * as XLSX from 'xlsx';
import Contact from '../models/Contact.js';
import MessageLog from '../models/MessageLog.js';
import { requireAuth } from '../middleware/auth.js';
import { normalizePhone } from '../services/whatsapp.service.js';

const router = express.Router();

router.use(requireAuth);

const IST_TIMEZONE = 'Asia/Kolkata';
const DATE_KEY_REGEX = /^\d{4}-\d{2}-\d{2}$/;

function getIstDateKey(date = new Date()) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: IST_TIMEZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(date);
  const y = parts.find((p) => p.type === 'year').value;
  const m = parts.find((p) => p.type === 'month').value;
  const d = parts.find((p) => p.type === 'day').value;
  return `${y}-${m}-${d}`;
}

function buildDateMatchCondition(fromKey, toKey) {
  const start = new Date(`${fromKey}T00:00:00.000+05:30`);
  const end = new Date(`${toKey}T23:59:59.999+05:30`);
  return {
    $or: [
      { importDate: { $gte: fromKey, $lte: toKey } },
      {
        $and: [
          { $or: [{ importDate: null }, { importDate: { $exists: false } }] },
          { createdAt: { $gte: start, $lte: end } },
        ],
      },
    ],
  };
}

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => {
    const lower = (file.originalname || '').toLowerCase();
    const isCsv =
      file.mimetype === 'text/csv' ||
      file.mimetype === 'application/csv' ||
      lower.endsWith('.csv');
    const isExcel =
      file.mimetype === 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' ||
      file.mimetype === 'application/vnd.ms-excel' ||
      lower.endsWith('.xlsx') ||
      lower.endsWith('.xls');

    if (isCsv || isExcel) {
      return cb(null, true);
    }
    return cb(new Error('Only CSV and Excel (.xlsx, .xls) files are allowed'));
  },
});

function startOfDay(date = new Date()) {
  const d = new Date(date);
  d.setHours(0, 0, 0, 0);
  return d;
}

function endOfDaysFromNow(days) {
  const d = startOfDay();
  d.setDate(d.getDate() + days);
  d.setHours(23, 59, 59, 999);
  return d;
}

function normalizeRowKeys(row) {
  const normalized = {};
  for (const [key, value] of Object.entries(row)) {
    const cleanKey = String(key).replace(/^\uFEFF/, '').trim().toLowerCase();
    normalized[cleanKey] = typeof value === 'string' ? value.trim() : value;
  }
  return normalized;
}

function parseDateValue(raw) {
  if (!raw && raw !== 0) return null;
  if (raw instanceof Date) {
    return Number.isNaN(raw.getTime()) ? null : raw;
  }
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    // Handle Excel serial date numbers if present
    const parsed = XLSX.SSF.parse_date_code(raw);
    if (parsed && parsed.y && parsed.m && parsed.d) {
      return new Date(Date.UTC(parsed.y, parsed.m - 1, parsed.d));
    }
  }
  const d = new Date(String(raw).trim());
  return Number.isNaN(d.getTime()) ? null : d;
}

function parseCsvBuffer(buffer) {
  return new Promise((resolve, reject) => {
    const rows = [];
    Readable.from(buffer)
      .pipe(csvParser())
      .on('data', (row) => rows.push(row))
      .on('end', () => resolve(rows))
      .on('error', reject);
  });
}

function parseExcelBuffer(buffer) {
  const workbook = XLSX.read(buffer, { type: 'buffer', cellDates: true });
  const firstSheetName = workbook.SheetNames[0];
  if (!firstSheetName) return [];
  const sheet = workbook.Sheets[firstSheetName];
  return XLSX.utils.sheet_to_json(sheet, { defval: '' });
}

function escapeRegex(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function isValidObjectId(id) {
  return mongoose.Types.ObjectId.isValid(id);
}

// GET /api/contacts/import-dates — day-wise summary of created/imported contacts (IST)
router.get('/import-dates', async (req, res) => {
  try {
    const tenantObjectId = new mongoose.Types.ObjectId(req.user.tenantId);
    const today = getIstDateKey();

    const yesterdayDate = new Date();
    yesterdayDate.setDate(yesterdayDate.getDate() - 1);
    const yesterday = getIstDateKey(yesterdayDate);

    const rows = await Contact.aggregate([
      { $match: { tenantId: tenantObjectId } },
      {
        $project: {
          dateKey: {
            $ifNull: [
              '$importDate',
              {
                $dateToString: {
                  format: '%Y-%m-%d',
                  date: '$createdAt',
                  timezone: IST_TIMEZONE,
                },
              },
            ],
          },
          source: { $ifNull: ['$source', 'MANUAL'] },
        },
      },
      {
        $group: {
          _id: '$dateKey',
          count: { $sum: 1 },
          manual: { $sum: { $cond: [{ $eq: ['$source', 'MANUAL'] }, 1, 0] } },
          csv: { $sum: { $cond: [{ $eq: ['$source', 'CSV'] }, 1, 0] } },
          excel: { $sum: { $cond: [{ $eq: ['$source', 'EXCEL'] }, 1, 0] } },
        },
      },
      { $sort: { _id: -1 } },
      { $limit: 60 },
    ]);

    const dates = rows.map((r) => ({
      date: r._id,
      count: r.count,
      manual: r.manual,
      csv: r.csv,
      excel: r.excel,
    }));

    res.json({ today, yesterday, dates });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// GET /api/contacts — tenant-scoped list with renewal & day-wise import filters
router.get('/', async (req, res) => {
  try {
    const tenantId = req.user.tenantId;
    const {
      filter,
      search,
      renewalStatus,
      importDate,
      fromDate,
      toDate,
      source,
      page = '1',
      limit = '50',
    } = req.query;

    const conditions = [{ tenantId }];

    if (search) {
      const regex = new RegExp(escapeRegex(String(search).trim()), 'i');
      conditions.push({
        $or: [{ name: regex }, { phone: regex }, { licenceNo: regex }],
      });
    }

    if (renewalStatus && ['ACTIVE', 'PENDING', 'RENEWED'].includes(renewalStatus)) {
      conditions.push({ renewalStatus });
    }

    if (source && ['MANUAL', 'CSV', 'EXCEL'].includes(String(source).toUpperCase())) {
      conditions.push({ source: String(source).toUpperCase() });
    }

    const activeFilters = new Set();
    if (filter) {
      String(filter)
        .split(',')
        .map((f) => f.trim())
        .filter(Boolean)
        .forEach((f) => activeFilters.add(f));
    }
    for (const key of [
      'expiring30',
      'expiring7',
      'expired',
      'renewed',
      'neverMessaged',
      'failedLast',
      'addedToday',
    ]) {
      if (req.query[key] === 'true') {
        activeFilters.add(key);
      }
    }

    // Day-wise import/created filters (IST)
    if (activeFilters.has('addedToday')) {
      const todayKey = getIstDateKey();
      conditions.push(buildDateMatchCondition(todayKey, todayKey));
    } else if (importDate && DATE_KEY_REGEX.test(String(importDate))) {
      const key = String(importDate);
      conditions.push(buildDateMatchCondition(key, key));
    } else if (fromDate || toDate) {
      const fromKey =
        fromDate && DATE_KEY_REGEX.test(String(fromDate))
          ? String(fromDate)
          : '1970-01-01';
      const toKey =
        toDate && DATE_KEY_REGEX.test(String(toDate))
          ? String(toDate)
          : '2999-12-31';
      conditions.push(buildDateMatchCondition(fromKey, toKey));
    }

    const today = startOfDay();

    if (activeFilters.has('expiring30')) {
      conditions.push({
        expiryDate: { $gte: today, $lte: endOfDaysFromNow(30) },
        renewalStatus: { $ne: 'RENEWED' },
      });
    }

    if (activeFilters.has('expiring7')) {
      conditions.push({
        expiryDate: { $gte: today, $lte: endOfDaysFromNow(7) },
        renewalStatus: { $ne: 'RENEWED' },
      });
    }

    if (activeFilters.has('expired')) {
      conditions.push({
        expiryDate: { $lt: today },
        renewalStatus: { $ne: 'RENEWED' },
      });
    }

    if (activeFilters.has('renewed')) {
      conditions.push({ renewalStatus: 'RENEWED' });
    }

    if (activeFilters.has('neverMessaged')) {
      const messagedIds = await MessageLog.distinct('contactId', { tenantId });
      conditions.push({
        _id: { $nin: messagedIds },
        $or: [{ lastRemindedAt: null }, { lastRemindedAt: { $exists: false } }],
      });
    }

    if (activeFilters.has('failedLast')) {
      const failedAgg = await MessageLog.aggregate([
        { $match: { tenantId: new mongoose.Types.ObjectId(tenantId) } },
        { $sort: { createdAt: -1 } },
        {
          $group: {
            _id: '$contactId',
            lastStatus: { $first: '$status' },
          },
        },
        { $match: { lastStatus: 'failed' } },
      ]);
      const failedIds = failedAgg.map((doc) => doc._id);
      conditions.push({ _id: { $in: failedIds } });
    }

    const query = { $and: conditions };

    const pageNum = Math.max(1, parseInt(page, 10) || 1);
    const limitNum = Math.min(200, Math.max(1, parseInt(limit, 10) || 50));
    const skip = (pageNum - 1) * limitNum;

    const [contacts, total] = await Promise.all([
      Contact.find(query).sort({ createdAt: -1, expiryDate: 1 }).skip(skip).limit(limitNum),
      Contact.countDocuments(query),
    ]);

    res.json({
      data: contacts,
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

// POST /api/contacts/import — tenant-scoped bulk CSV / Excel (.xlsx, .xls) import
router.post('/import', upload.single('file'), async (req, res) => {
  if (!req.file) {
    return res.status(400).json({
      error: 'CSV or Excel file is required (field name: file)',
    });
  }

  try {
    const tenantId = req.user.tenantId;
    const lowerName = (req.file.originalname || '').toLowerCase();
    const isExcel = lowerName.endsWith('.xlsx') || lowerName.endsWith('.xls');
    const source = isExcel ? 'EXCEL' : 'CSV';

    const requestedDate = String(req.body?.importDate || '').trim();
    const importDate = DATE_KEY_REGEX.test(requestedDate)
      ? requestedDate
      : getIstDateKey();

    const rawRows = isExcel
      ? parseExcelBuffer(req.file.buffer)
      : await parseCsvBuffer(req.file.buffer);

    const errors = [];
    const operations = [];
    const validStatuses = ['ACTIVE', 'PENDING', 'RENEWED'];

    rawRows.forEach((rawRow, idx) => {
      const row = normalizeRowKeys(rawRow);
      const rowNum = idx + 2;

      const name = String(row.name || '').trim();
      const phone = normalizePhone(row.phone || row.mobile || '');
      const licenceNo = String(
        row.licenceno ||
          row.licenseno ||
          row.licence_no ||
          row.license_no ||
          row.fssai ||
          row.fssai_no ||
          ''
      ).trim();
      const expiryDate = parseDateValue(row.expirydate || row.expiry_date || row.expiry);

      if (!name || !phone || !licenceNo || !expiryDate) {
        errors.push({
          row: rowNum,
          reason: 'Missing or invalid required fields (name, phone, licenceNo, expiryDate)',
        });
        return;
      }

      const setFields = {
        name,
        phone,
        licenceNo,
        expiryDate,
        importDate,
        source,
      };

      const rawStatus = String(
        row.renewalstatus || row.renewal_status || row.status || ''
      )
        .trim()
        .toUpperCase();
      if (rawStatus && validStatuses.includes(rawStatus)) {
        setFields.renewalStatus = rawStatus;
      }

      const rawOptOut = row.optedout ?? row.opted_out;
      if (rawOptOut !== undefined && rawOptOut !== '') {
        setFields.optedOut = ['true', '1', 'yes'].includes(String(rawOptOut).toLowerCase());
      }

      operations.push({
        updateOne: {
          filter: { tenantId, phone },
          update: {
            $set: setFields,
            $setOnInsert: {
              tenantId,
              ...(!setFields.renewalStatus ? { renewalStatus: 'ACTIVE' } : {}),
              ...(setFields.optedOut === undefined ? { optedOut: false } : {}),
              lastRemindedAt: null,
            },
          },
          upsert: true,
        },
      });
    });

    let inserted = 0;
    let updated = 0;

    if (operations.length > 0) {
      const result = await Contact.bulkWrite(operations, { ordered: false });
      inserted = result.upsertedCount || 0;
      updated = result.modifiedCount || 0;
    }

    res.json({
      source,
      importDate,
      totalRows: rawRows.length,
      inserted,
      updated,
      failed: errors.length,
      errors,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// GET /api/contacts/:id — tenant-scoped single contact
router.get('/:id', async (req, res) => {
  if (!isValidObjectId(req.params.id)) {
    return res.status(400).json({ error: 'Invalid contact ID' });
  }

  try {
    const contact = await Contact.findOne({
      _id: req.params.id,
      tenantId: req.user.tenantId,
    });
    if (!contact) {
      return res.status(404).json({ error: 'Contact not found' });
    }
    res.json(contact);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/contacts — create contact under current tenant (tagged with today's IST importDate)
router.post('/', async (req, res) => {
  try {
    const { name, phone, licenceNo, expiryDate, renewalStatus, optedOut } = req.body;
    const cleanPhone = normalizePhone(phone);

    const contact = await Contact.create({
      tenantId: req.user.tenantId,
      name,
      phone: cleanPhone,
      licenceNo,
      expiryDate,
      importDate: getIstDateKey(),
      source: 'MANUAL',
      ...(renewalStatus ? { renewalStatus } : {}),
      ...(optedOut !== undefined ? { optedOut } : {}),
    });

    res.status(201).json(contact);
  } catch (err) {
    if (err.code === 11000) {
      return res.status(409).json({
        error: 'A contact with this phone number already exists in your workspace',
      });
    }
    if (err.name === 'ValidationError') {
      return res.status(400).json({ error: err.message });
    }
    res.status(500).json({ error: err.message });
  }
});

// PUT /api/contacts/:id — update contact under current tenant
router.put('/:id', async (req, res) => {
  if (!isValidObjectId(req.params.id)) {
    return res.status(400).json({ error: 'Invalid contact ID' });
  }

  try {
    const allowedFields = [
      'name',
      'phone',
      'licenceNo',
      'expiryDate',
      'renewalStatus',
      'optedOut',
      'lastRemindedAt',
    ];
    const updates = {};

    for (const field of allowedFields) {
      if (req.body[field] !== undefined) {
        updates[field] = field === 'phone' ? normalizePhone(req.body[field]) : req.body[field];
      }
    }

    const contact = await Contact.findOneAndUpdate(
      { _id: req.params.id, tenantId: req.user.tenantId },
      updates,
      { new: true, runValidators: true }
    );

    if (!contact) {
      return res.status(404).json({ error: 'Contact not found' });
    }

    res.json(contact);
  } catch (err) {
    if (err.code === 11000) {
      return res.status(409).json({
        error: 'A contact with this phone number already exists in your workspace',
      });
    }
    if (err.name === 'ValidationError') {
      return res.status(400).json({ error: err.message });
    }
    res.status(500).json({ error: err.message });
  }
});

// DELETE /api/contacts/:id — delete contact under current tenant
router.delete('/:id', async (req, res) => {
  if (!isValidObjectId(req.params.id)) {
    return res.status(400).json({ error: 'Invalid contact ID' });
  }

  try {
    const contact = await Contact.findOneAndDelete({
      _id: req.params.id,
      tenantId: req.user.tenantId,
    });
    if (!contact) {
      return res.status(404).json({ error: 'Contact not found' });
    }
    res.json({ message: 'Contact deleted', id: contact._id });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Handle multer / CSV / Excel upload errors as JSON
router.use((err, _req, res, _next) => {
  if (
    err instanceof multer.MulterError ||
    err.message === 'Only CSV and Excel (.xlsx, .xls) files are allowed'
  ) {
    return res.status(400).json({ error: err.message });
  }
  return res.status(500).json({ error: err.message || 'Internal server error' });
});

export default router;
