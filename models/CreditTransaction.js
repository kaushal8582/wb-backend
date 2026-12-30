import mongoose from 'mongoose';

const creditTransactionSchema = new mongoose.Schema({
  tenantId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Tenant',
    required: true,
    index: true,
  },
  type: {
    type: String,
    enum: ['TOPUP', 'MESSAGE_DEBIT', 'REFUND'],
    required: true,
  },
  amountInr: {
    type: Number,
    required: true,
  },
  balanceAfter: {
    type: Number,
    required: true,
  },
  referenceId: {
    type: String,
    trim: true,
    default: null,
  },
  note: {
    type: String,
    trim: true,
    default: '',
  },
  createdAt: {
    type: Date,
    default: Date.now,
  },
});

creditTransactionSchema.index({ tenantId: 1, createdAt: -1 });

export default mongoose.model('CreditTransaction', creditTransactionSchema);
