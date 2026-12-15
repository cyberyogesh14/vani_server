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

const whatsappNotificationSchema = new mongoose.Schema(
  {
    status: {
      type: String,
      enum: ['pending', 'sent', 'failed'],
      default: 'pending',
    },
    messageId: { type: String, default: '' },
    attempts: { type: Number, default: 0 },
    lastAttemptAt: { type: Date, default: null },
    sentAt: { type: Date, default: null },
    errorCode: { type: String, default: '' },
    errorMessage: { type: String, default: '' },
    lockExpiresAt: { type: Date, default: null },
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
      enum: ['Razorpay', 'UPI', 'Card', 'COD'],
      default: 'Razorpay',
    },
    paymentStatus: {
      type: String,
      enum: ['pending', 'paid', 'failed', 'refunded'],
      default: 'pending',
    },
    razorpayOrderId: { type: String, default: '' },
    razorpayPaymentId: { type: String, default: '' },
    razorpaySignature: { type: String, default: '' },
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
    whatsappNotification: {
      type: whatsappNotificationSchema,
      default: () => ({}),
    },
  },
  { timestamps: true }
);

orderSchema.index({ customerId: 1, createdAt: -1 });
orderSchema.index({ email: 1, createdAt: -1 });
orderSchema.index({ status: 1, createdAt: -1 });
orderSchema.index({ 'whatsappNotification.status': 1, createdAt: -1 });
orderSchema.index({ createdAt: -1 });
orderSchema.index(
  { razorpayOrderId: 1 },
  { unique: true, partialFilterExpression: { razorpayOrderId: { $type: 'string', $gt: '' } } }
);

/**
 * Strips internal notification metadata before returning an order to customer endpoints.
 */
export function sanitizeOrderForCustomer(order) {
  if (!order) return order;
  const plain = typeof order.toObject === 'function' ? order.toObject() : { ...order };
  delete plain.whatsappNotification;
  return plain;
}

export default mongoose.model('Order', orderSchema);
