import mongoose from 'mongoose';

const paymentSessionItemSchema = new mongoose.Schema(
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

const paymentSessionSchema = new mongoose.Schema(
  {
    orderNumber: { type: String, required: true, unique: true },
    razorpayOrderId: { type: String, required: true, unique: true },
    customerId: { type: mongoose.Schema.Types.ObjectId, ref: 'Customer', default: null },
    customerName: { type: String, required: true, trim: true },
    email: { type: String, required: true, trim: true, lowercase: true },
    phone: { type: String, required: true, trim: true },
    address: { type: String, required: true, trim: true },
    city: { type: String, required: true, trim: true },
    promoCode: { type: String, trim: true, uppercase: true, default: '' },
    subtotal: { type: Number, required: true },
    discountAmount: { type: Number, default: 0 },
    shippingAmount: { type: Number, default: 0 },
    total: { type: Number, required: true },
    amountPaise: { type: Number, required: true },
    currency: { type: String, default: 'INR' },
    items: [paymentSessionItemSchema],
    status: {
      type: String,
      enum: ['created', 'processing', 'paid', 'failed'],
      default: 'created',
    },
    razorpayPaymentId: { type: String, default: '' },
    orderId: { type: mongoose.Schema.Types.ObjectId, ref: 'Order', default: null },
    createdAt: {
      type: Date,
      default: Date.now,
      expires: 60 * 60 * 24,
    },
  },
  { timestamps: false }
);

export default mongoose.model('PaymentSession', paymentSessionSchema);
