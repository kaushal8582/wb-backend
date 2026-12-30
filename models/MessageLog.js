import mongoose from 'mongoose';

const messageLogSchema = new mongoose.Schema(
  {
    tenantId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Tenant',
      required: true,
      index: true,
    },
    contactId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Contact',
      required: false,
    },
    phone: {
      type: String,
      required: true,
      trim: true,
    },
    fromPhoneNumberId: {
      type: String,
      trim: true,
      default: null,
    },
    fromDisplayNumber: {
      type: String,
      trim: true,
      default: null,
    },
    wamid: {
      type: String,
      unique: true,
      sparse: true,
      trim: true,
    },
    templateName: {
      type: String,
      default: 'hindi_template_name',
      trim: true,
    },
    category: {
      type: String,
      default: 'UTILITY',
      trim: true,
    },
    status: {
      type: String,
      enum: ['queued', 'sent', 'delivered', 'read', 'failed'],
      default: 'queued',
    },
    statusRank: {
      type: Number,
      default: 0,
    },
    errorCode: {
      type: String,
      default: null,
    },
    errorReason: {
      type: String,
      default: null,
    },
    costInr: {
      type: Number,
      default: 0.115,
    },
    sentAt: {
      type: Date,
      default: null,
    },
  },
  { timestamps: true }
);

messageLogSchema.index({ tenantId: 1, createdAt: -1 });

export default mongoose.model('MessageLog', messageLogSchema);
