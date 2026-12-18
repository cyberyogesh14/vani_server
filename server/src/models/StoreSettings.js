import mongoose from 'mongoose';

const storeSettingsSchema = new mongoose.Schema(
  {
    key: { type: String, required: true, unique: true, default: 'primary' },
    storeName: { type: String, trim: true, default: 'Vani Garments' },
    pickupLocation: { type: String, trim: true, default: 'Kaithal, Haryana – 136027' },
    pickupAddress: { type: String, trim: true, default: '' },
    pickupInstructions: {
      type: String,
      trim: true,
      default:
        'Please carry your order number and valid contact details when collecting your order from our store.',
    },
    pickupHours: { type: String, trim: true, default: 'Mon–Sat, 10:00 AM – 6:00 PM IST' },
    supportPhone: { type: String, trim: true, default: '+91 9254112289' },
    supportEmail: { type: String, trim: true, default: 'hello@vanigarments.in' },
  },
  { timestamps: true }
);

export default mongoose.model('StoreSettings', storeSettingsSchema);
