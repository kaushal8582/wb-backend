import mongoose from 'mongoose';

const contactSchema = new mongoose.Schema(
  {
    tenantId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Tenant',
      required: true,
      index: true,
    },
    name: {
      type: String,
      required: true,
      trim: true,
    },
    phone: {
      type: String,
      required: true,
      trim: true,
    },
    licenceNo: {
      type: String,
      required: true,
      trim: true,
    },
    expiryDate: {
      type: Date,
      required: true,
    },
    renewalStatus: {
      type: String,
      enum: ['ACTIVE', 'PENDING', 'RENEWED'],
      default: 'ACTIVE',
    },
    optedOut: {
      type: Boolean,
      default: false,
    },
    lastRemindedAt: {
      type: Date,
      default: null,
    },
    importDate: {
      type: String,
      trim: true,
      index: true,
    },
    source: {
      type: String,
      enum: ['MANUAL', 'CSV', 'EXCEL'],
      default: 'MANUAL',
    },
  },
  { timestamps: true }
);

contactSchema.index({ tenantId: 1, phone: 1 }, { unique: true });
contactSchema.index({ tenantId: 1, importDate: -1 });

export default mongoose.model('Contact', contactSchema);
