import mongoose from 'mongoose';

const addressSchema = new mongoose.Schema(
  {
    label: { type: String, trim: true, default: 'Home' },
    line1: { type: String, required: true, trim: true },
    city: { type: String, required: true, trim: true },
    pinCode: { type: String, trim: true, default: '' },
    phone: { type: String, trim: true, default: '' },
    isDefault: { type: Boolean, default: false },
  },
  { timestamps: false }
);

const savedCartItemSchema = new mongoose.Schema(
  {
    productId: { type: Number, required: true },
    size: { type: String, required: true, default: 'M' },
    qty: { type: Number, required: true, min: 1 },
  },
  { _id: false }
);

const customerSchema = new mongoose.Schema(
  {
    name: { type: String, required: true, trim: true },
    email: { type: String, required: true, unique: true, trim: true, lowercase: true },
    phone: { type: String, trim: true, default: '' },
    googleId: { type: String, trim: true, default: '' },
    avatar: { type: String, trim: true, default: '' },
    authProvider: { type: String, enum: ['email', 'google', 'both'], default: 'email' },
    isVerified: { type: Boolean, default: false },
    tokenVersion: { type: Number, default: 0 },
    lastLoginAt: { type: Date, default: null },
    addresses: [addressSchema],
    wishlist: [{ type: Number }],
    cart: [savedCartItemSchema],
  },
  { timestamps: true }
);

export default mongoose.model('Customer', customerSchema);
