import mongoose from 'mongoose';

const adminSecuritySchema = new mongoose.Schema(
  {
    key: { type: String, required: true, unique: true, default: 'primary' },
    failedAttempts: { type: Number, default: 0 },
    lockUntil: { type: Date, default: null },
    tokenVersion: { type: Number, default: 0 },
  },
  { timestamps: true }
);

export default mongoose.model('AdminSecurity', adminSecuritySchema);
