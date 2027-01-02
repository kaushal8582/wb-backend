import mongoose from 'mongoose';

const tenantSchema = new mongoose.Schema(
  {
    name: {
      type: String,
      required: true,
      trim: true,
    },
    slug: {
      type: String,
      required: true,
      unique: true,
      lowercase: true,
      trim: true,
    },
    plan: {
      type: String,
      enum: ['FREE', 'STARTER', 'PRO', 'ENTERPRISE'],
      default: 'FREE',
    },
    creditBalanceInr: {
      type: Number,
      default: 0,
    },
    whatsapp: {
      phoneNumberId: {
        type: String,
        unique: true,
        sparse: true,
        trim: true,
      },
      wabaId: {
        type: String,
        trim: true,
        default: '',
      },
      accessTokenEnc: {
        type: String,
        default: '',
      },
      webhookVerifyToken: {
        type: String,
        trim: true,
        default: '',
      },
      defaultHeaderImageUrl: {
        type: String,
        trim: true,
        default: '',
      },
      phoneNumbers: [
        {
          phoneNumberId: {
            type: String,
            required: true,
            trim: true,
          },
          displayPhoneNumber: {
            type: String,
            required: true,
            trim: true,
          },
          label: {
            type: String,
            default: 'Primary',
            trim: true,
          },
          isDefault: {
            type: Boolean,
            default: false,
          },
        },
      ],
      isConnected: {
        type: Boolean,
        default: false,
      },
    },
    pricingPlans: [
      {
        label: {
          type: String,
          required: true,
          trim: true,
        },
        durationYears: {
          type: Number,
          default: null,
        },
        priceInr: {
          type: Number,
          required: true,
          min: 0,
        },
        note: {
          type: String,
          trim: true,
          default: '',
        },
        isActive: {
          type: Boolean,
          default: true,
        },
      },
    ],
    autoReplies: {
      pricingHeader: {
        type: String,
        trim: true,
        default: 'Here are our FSSAI License Renewal Plans:',
      },
      pricingFooter: {
        type: String,
        trim: true,
        default: 'How would you like to proceed?',
      },
      pricingEmptyText: {
        type: String,
        trim: true,
        default: 'Please contact our team for the latest FSSAI renewal pricing.',
      },
      docsButtonTitle: {
        type: String,
        trim: true,
        default: 'Required Documents',
      },
      docsReplyText: {
        type: String,
        trim: true,
        default:
          'Please share the following documents for your FSSAI License Renewal:\n1. Existing FSSAI License copy\n2. Aadhaar & PAN card\n3. Passport-size photo\n4. Address proof (electricity bill / rent agreement)\n\nYou can reply directly here with the documents or photos.',
      },
      renewButtonTitle: {
        type: String,
        trim: true,
        default: 'Start Renewal',
      },
      renewReplyText: {
        type: String,
        trim: true,
        default:
          'Thank you! Our FSSAI compliance team has received your renewal request and will contact you shortly to complete the process.',
      },
      buttonsCustomized: {
        type: Boolean,
        default: false,
      },
      buttons: [
        {
          id: {
            type: String,
            required: true,
            trim: true,
          },
          title: {
            type: String,
            required: true,
            trim: true,
          },
          replyText: {
            type: String,
            required: true,
            trim: true,
          },
          isActive: {
            type: Boolean,
            default: true,
          },
        },
      ],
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
    dailyLimit: {
      type: Number,
      default: 250,
    },
    sendTime: {
      type: String,
      trim: true,
      default: '10:00',
    },
    isActive: {
      type: Boolean,
      default: true,
    },
  },
  { timestamps: true }
);

tenantSchema.index(
  { 'whatsapp.phoneNumbers.phoneNumberId': 1 },
  { unique: true, sparse: true }
);

export default mongoose.model('Tenant', tenantSchema);
