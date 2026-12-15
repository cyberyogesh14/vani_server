import mongoose from 'mongoose';

const otpChallengeSchema = new mongoose.Schema(
  {
    email: { type: String, required: true, unique: true, trim: true, lowercase: true },
    purpose: { type: String, enum: ['signup', 'login'], required: true },
    pendingName: { type: String, trim: true, default: '' },
    pendingPhone: { type: String, trim: true, default: '' },
    otpHash: { type: String, default: '' },
    expiresAt: { type: Date, default: null },
    verifyAttempts: { type: Number, default: 0 },
    sendCount: { type: Number, default: 0 },
    windowStartedAt: { type: Date, default: Date.now },
    lastSentAt: { type: Date, default: null },
    nextResendAt: { type: Date, default: null },
    verified: { type: Boolean, default: false },
  },
  { timestamps: true }
);

otpChallengeSchema.index({ windowStartedAt: 1 }, { expireAfterSeconds: 86400 });

export default mongoose.model('OtpChallenge', otpChallengeSchema);
