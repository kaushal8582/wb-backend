import mongoose from 'mongoose';

const settingSchema = new mongoose.Schema(
  {
    phoneNumberId: {
      type: String,
      trim: true,
      default: '',
    },
    wabaId: {
      type: String,
      trim: true,
      default: '',
    },
    dailyLimit: {
      type: Number,
      default: 250,
    },
    reminderRules: {
      '30d': {
        type: Boolean,
        default: true,
      },
      '7d': {
        type: Boolean,
        default: true,
      },
      '1d': {
        type: Boolean,
        default: true,
      },
    },
    sendTime: {
      type: String,
      trim: true,
      default: '10:00',
    },
  },
  { timestamps: true }
);

export default mongoose.model('Setting', settingSchema);
