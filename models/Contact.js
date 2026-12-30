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
  },
  { timestamps: true }
);

contactSchema.index({ tenantId: 1, phone: 1 }, { unique: true });

export default mongoose.model('Contact', contactSchema);
