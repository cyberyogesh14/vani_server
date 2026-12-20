import mongoose from 'mongoose';

/**
 * Stores SHA-256 hashes of consumed Firebase ID tokens and checkout proof JTIs
 * solely to prevent replay of already-used tokens.
 * Never stores plaintext OTPs, Firebase verification codes, or raw ID tokens.
 */
const verifiedFirebaseTokenSchema = new mongoose.Schema(
  {
    tokenHash: { type: String, required: true, unique: true, trim: true },
    firebaseUid: { type: String, trim: true, default: '' },
    phone: { type: String, trim: true, default: '' },
    purpose: {
      type: String,
      enum: ['registration', 'login', 'checkout', 'checkout_proof', 'forgot_password'],
      required: true,
    },
    expiresAt: { type: Date, required: true },
  },
  { timestamps: true }
);

verifiedFirebaseTokenSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });
verifiedFirebaseTokenSchema.index({ firebaseUid: 1, purpose: 1, createdAt: -1 });

export default mongoose.model('VerifiedFirebaseToken', verifiedFirebaseTokenSchema);
