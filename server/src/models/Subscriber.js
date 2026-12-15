import mongoose from 'mongoose';

const subscriberSchema = new mongoose.Schema(
  {
    email: { type: String, required: true, unique: true, trim: true, lowercase: true },
  },
  { timestamps: true }
);

subscriberSchema.index({ createdAt: -1 });

export default mongoose.model('Subscriber', subscriberSchema);
