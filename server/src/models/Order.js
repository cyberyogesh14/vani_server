import mongoose from 'mongoose';

const orderItemSchema = new mongoose.Schema(
  {
    productId: { type: Number, required: true },
    name: { type: String, required: true },
    category: { type: String, default: '' },
    size: { type: String, required: true },
    price: { type: Number, required: true },
    qty: { type: Number, required: true, min: 1 },
  },
  { _id: false }
);

const paymentVerificationAuditSchema = new mongoose.Schema(
  {
    action: { type: String, enum: ['verified', 'rejected'], required: true },
    byEmail: { type: String, default: '' },
    byId: { type: mongoose.Schema.Types.ObjectId, ref: 'AdminSecurity', default: null },
    reason: { type: String, default: '' },
    at: { type: Date, default: Date.now },
  },
  { _id: false }
);

const orderSchema = new mongoose.Schema(
  {
    orderNumber: { type: String, required: true, unique: true },
    customerId: { type: mongoose.Schema.Types.ObjectId, ref: 'Customer', default: null },
    customerName: { type: String, required: true, trim: true },
    email: { type: String, required: true, trim: true, lowercase: true },
    phone: { type: String, required: true, trim: true },
    address: { type: String, required: true, trim: true },
    city: { type: String, required: true, trim: true },
    paymentMethod: {
      type: String,
      enum: ['UPI', 'COD'],
      default: 'UPI',
    },
    paymentStatus: {
      type: String,
      enum: ['pending', 'paid', 'failed', 'refunded', 'verified', 'rejected'],
      default: 'pending',
    },
    transactionId: { type: String, default: '', trim: true },
    paymentScreenshot: { type: String, default: '' },
    paymentScreenshotPublicId: { type: String, default: '' },
    paymentVerifiedAt: { type: Date, default: null },
    paymentVerifiedBy: { type: String, default: '' },
    paymentRejectionReason: { type: String, default: '', trim: true },
    paymentVerificationHistory: {
      type: [paymentVerificationAuditSchema],
      default: [],
    },
    paidAt: { type: Date, default: null },
    promoCode: { type: String, trim: true, uppercase: true, default: '' },
    subtotal: { type: Number, required: true },
    discountAmount: { type: Number, default: 0 },
    shippingAmount: { type: Number, default: 0 },
    total: { type: Number, required: true },
    items: [orderItemSchema],
    status: {
      type: String,
      enum: ['pending', 'confirmed', 'shipped', 'delivered', 'cancelled'],
      default: 'pending',
    },
  },
  { timestamps: true }
);

orderSchema.index({ customerId: 1, createdAt: -1 });
orderSchema.index({ email: 1, createdAt: -1 });
orderSchema.index({ status: 1, createdAt: -1 });
orderSchema.index({ paymentMethod: 1, paymentStatus: 1, createdAt: -1 });
orderSchema.index({ createdAt: -1 });
orderSchema.index(
  { transactionId: 1 },
  {
    unique: true,
    partialFilterExpression: { paymentMethod: 'UPI', transactionId: { $type: 'string', $gt: '' } },
  }
);

/**
 * Strips internal/admin-only metadata before returning an order to customer endpoints.
 */
export function sanitizeOrderForCustomer(order) {
  if (!order) return order;
  const plain = typeof order.toObject === 'function' ? order.toObject() : { ...order };
  delete plain.paymentScreenshot;
  delete plain.paymentScreenshotPublicId;
  delete plain.paymentVerificationHistory;
  delete plain.paymentVerifiedBy;
  return plain;
}

export default mongoose.model('Order', orderSchema);
