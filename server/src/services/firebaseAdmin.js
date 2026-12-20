import crypto from 'node:crypto';
import fs from 'node:fs';
import { cert, getApp, getApps, initializeApp } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';
import { normalizeIndianMobile, toE164IndianMobile } from '../utils/phone.js';

let cachedInitError = null;
let initializedApp = null;
let testVerifierOverride = null;

function isPlaceholder(value) {
  const v = typeof value === 'string' ? value.trim() : '';
  if (!v) return true;
  return /^your[-_]/i.test(v) || /^replace[-_]/i.test(v);
}

function normalizePrivateKey(rawKey) {
  if (typeof rawKey !== 'string') return '';
  let key = rawKey.trim();
  if (
    (key.startsWith('"') && key.endsWith('"')) ||
    (key.startsWith("'") && key.endsWith("'"))
  ) {
    key = key.slice(1, -1);
  }
  return key.replace(/\\r\\n/g, '\n').replace(/\\n/g, '\n').replace(/\r\n/g, '\n').trim();
}

function isValidPemPrivateKey(key) {
  return typeof key === 'string' && key.includes('BEGIN PRIVATE KEY') && key.includes('END PRIVATE KEY');
}

function describeMissingServiceAccountConfig() {
  const rawJson = process.env.FIREBASE_SERVICE_ACCOUNT_JSON?.trim();
  if (rawJson && !isPlaceholder(rawJson)) {
    return 'FIREBASE_SERVICE_ACCOUNT_JSON is missing a valid BEGIN PRIVATE KEY / END PRIVATE KEY block.';
  }

  const projectId = process.env.FIREBASE_PROJECT_ID?.trim();
  const clientEmail = process.env.FIREBASE_CLIENT_EMAIL?.trim();
  const rawPrivateKey = process.env.FIREBASE_PRIVATE_KEY || '';
  const privateKey = normalizePrivateKey(rawPrivateKey);

  const issues = [];
  if (!projectId || isPlaceholder(projectId)) {
    issues.push('FIREBASE_PROJECT_ID is missing or placeholder');
  }
  if (!clientEmail || isPlaceholder(clientEmail)) {
    issues.push('FIREBASE_CLIENT_EMAIL is missing or placeholder');
  }
  if (!privateKey) {
    issues.push('FIREBASE_PRIVATE_KEY is missing');
  } else if (!isValidPemPrivateKey(privateKey)) {
    issues.push(
      `FIREBASE_PRIVATE_KEY (length ${rawPrivateKey.length}) is missing BEGIN PRIVATE KEY / END PRIVATE KEY headers`
    );
  }

  const credsPath = process.env.GOOGLE_APPLICATION_CREDENTIALS?.trim();
  if (credsPath && !isPlaceholder(credsPath)) {
    if (!fs.existsSync(credsPath)) {
      issues.push('GOOGLE_APPLICATION_CREDENTIALS file does not exist');
    } else {
      issues.push('GOOGLE_APPLICATION_CREDENTIALS is missing a valid BEGIN PRIVATE KEY / END PRIVATE KEY block');
    }
  }

  if (issues.length > 0) {
    return `Firebase Admin is not configured properly: ${issues.join('; ')}. Replace with the real service account private key from Firebase Console (Project settings → Service accounts → Generate new private key).`;
  }

  return 'Firebase Phone Authentication is not configured on the server yet.';
}

function readServiceAccountFromEnv() {
  const rawJson = process.env.FIREBASE_SERVICE_ACCOUNT_JSON?.trim();
  if (rawJson && !isPlaceholder(rawJson)) {
    const parsed = JSON.parse(rawJson);
    if (parsed.private_key) {
      parsed.private_key = normalizePrivateKey(parsed.private_key);
    }
    if (!isValidPemPrivateKey(parsed.private_key)) {
      return null;
    }
    return parsed;
  }

  const projectId = process.env.FIREBASE_PROJECT_ID?.trim();
  const clientEmail = process.env.FIREBASE_CLIENT_EMAIL?.trim();
  const privateKey = normalizePrivateKey(process.env.FIREBASE_PRIVATE_KEY || '');

  if (
    projectId && !isPlaceholder(projectId) &&
    clientEmail && !isPlaceholder(clientEmail) &&
    isValidPemPrivateKey(privateKey)
  ) {
    return {
      projectId,
      clientEmail,
      privateKey,
    };
  }

  const credsPath = process.env.GOOGLE_APPLICATION_CREDENTIALS?.trim();
  if (credsPath && !isPlaceholder(credsPath) && fs.existsSync(credsPath)) {
    const fileContents = fs.readFileSync(credsPath, 'utf8');
    const parsed = JSON.parse(fileContents);
    if (parsed.private_key) {
      parsed.private_key = normalizePrivateKey(parsed.private_key);
    }
    if (!isValidPemPrivateKey(parsed.private_key)) {
      return null;
    }
    return parsed;
  }

  return null;
}

export function isFirebaseAdminConfigured() {
  try {
    if (initializedApp || getApps().length > 0) return true;
    return Boolean(readServiceAccountFromEnv());
  } catch {
    return false;
  }
}

export function getFirebaseAdminApp() {
  if (initializedApp) return initializedApp;
  const existingApps = getApps();
  if (existingApps.length > 0) {
    initializedApp = getApp();
    return initializedApp;
  }

  let serviceAccount;
  try {
    serviceAccount = readServiceAccountFromEnv();
  } catch (cause) {
    const devDetail =
      process.env.NODE_ENV !== 'production' && cause?.name
        ? ` (${cause.name})`
        : '';
    cachedInitError = new Error(`Firebase Admin credentials in environment are invalid JSON${devDetail}.`);
    cachedInitError.status = 503;
    cachedInitError.code = 'firebase_admin_invalid_config';
    throw cachedInitError;
  }

  if (!serviceAccount) {
    const message =
      process.env.NODE_ENV !== 'production'
        ? describeMissingServiceAccountConfig()
        : 'Firebase Phone Authentication is not configured on the server yet. Please contact support.';
    const err = new Error(message);
    err.status = 503;
    err.code = 'firebase_admin_unconfigured';
    throw err;
  }

  try {
    const projectId = serviceAccount.project_id || serviceAccount.projectId;
    initializedApp = initializeApp({
      credential: cert(serviceAccount),
      ...(projectId ? { projectId } : {}),
    });
  } catch (cause) {
    const devDetail =
      process.env.NODE_ENV !== 'production' && (cause?.code || cause?.message)
        ? ` (${cause.code || cause.message})`
        : '';
    cachedInitError = new Error(
      `Firebase Admin credentials are invalid. Check FIREBASE_PRIVATE_KEY on the server${devDetail}.`
    );
    cachedInitError.status = 503;
    cachedInitError.code = 'firebase_admin_invalid_config';
    throw cachedInitError;
  }

  return initializedApp;
}

export function getFirebaseAuth() {
  const app = getFirebaseAdminApp();
  return getAuth(app);
}

/**
 * Allows injecting a mock verifier strictly in non-production test environments.
 */
export function setFirebaseTokenVerifierForTests(fn) {
  if (process.env.NODE_ENV === 'production') {
    throw new Error('Cannot override Firebase token verifier in production.');
  }
  testVerifierOverride = typeof fn === 'function' ? fn : null;
}

export function hashToken(rawToken) {
  return crypto.createHash('sha256').update(String(rawToken || '')).digest('hex');
}

function mapFirebaseVerifyError(err) {
  if (err?.status && err?.code) return err;

  const code = String(err?.code || '');
  if (code === 'auth/id-token-expired') {
    const mapped = new Error('Phone verification expired. Please request a new OTP and verify again.');
    mapped.status = 401;
    mapped.code = 'firebase_token_expired';
    return mapped;
  }
  if (code === 'auth/id-token-revoked') {
    const mapped = new Error('Phone verification has been revoked. Please verify your mobile number again.');
    mapped.status = 401;
    mapped.code = 'firebase_token_revoked';
    return mapped;
  }
  if (code === 'auth/user-disabled') {
    const mapped = new Error('This phone authentication account has been disabled.');
    mapped.status = 403;
    mapped.code = 'firebase_user_disabled';
    return mapped;
  }
  if (code === 'auth/argument-error' || code === 'auth/invalid-id-token') {
    const mapped = new Error('Invalid phone verification token. Please verify your mobile number again.');
    mapped.status = 401;
    mapped.code = 'firebase_token_invalid';
    return mapped;
  }

  const mapped = new Error('Unable to verify your phone authentication token. Please try again.');
  mapped.status = 401;
  mapped.code = 'firebase_verification_failed';
  return mapped;
}

/**
 * Verifies a Firebase ID token using Firebase Admin SDK (signature, expiry, revocation,
 * verified phone_number, uid, and auth_time freshness).
 * Never trusts phone_number or verified flags supplied directly by the frontend.
 */
export async function verifyFirebaseIdToken(
  idToken,
  { checkRevoked = true, maxAgeSeconds = 600, verifier = null } = {}
) {
  if (typeof idToken !== 'string' || idToken.trim().length < 20) {
    const err = new Error('A valid Firebase verification token is required.');
    err.status = 401;
    err.code = 'firebase_token_missing';
    throw err;
  }

  const cleanToken = idToken.trim();
  const activeVerifier =
    typeof verifier === 'function'
      ? verifier
      : process.env.NODE_ENV !== 'production' && typeof testVerifierOverride === 'function'
        ? testVerifierOverride
        : null;

  let decoded;
  try {
    if (activeVerifier) {
      decoded = await activeVerifier(cleanToken, checkRevoked);
    } else {
      const auth = getFirebaseAuth();
      decoded = await auth.verifyIdToken(cleanToken, checkRevoked);
    }
  } catch (err) {
    throw mapFirebaseVerifyError(err);
  }

  if (!decoded || typeof decoded !== 'object') {
    const err = new Error('Invalid Firebase verification token.');
    err.status = 401;
    err.code = 'firebase_token_invalid';
    throw err;
  }

  const firebaseUid = typeof decoded.uid === 'string' ? decoded.uid.trim() : '';
  const rawPhoneNumber = typeof decoded.phone_number === 'string' ? decoded.phone_number.trim() : '';

  if (!firebaseUid) {
    const err = new Error('Firebase token is missing user identity.');
    err.status = 401;
    err.code = 'firebase_uid_missing';
    throw err;
  }

  if (!rawPhoneNumber) {
    const err = new Error('This verification token is not linked to a verified mobile number.');
    err.status = 403;
    err.code = 'firebase_phone_missing';
    throw err;
  }

  const signInProvider = decoded.firebase?.sign_in_provider || '';
  if (signInProvider && signInProvider !== 'phone') {
    const err = new Error('Please complete SMS OTP phone verification to continue.');
    err.status = 403;
    err.code = 'firebase_provider_mismatch';
    throw err;
  }

  if (maxAgeSeconds > 0 && Number.isFinite(Number(decoded.auth_time))) {
    const nowSeconds = Math.floor(Date.now() / 1000);
    const authAgeSeconds = nowSeconds - Number(decoded.auth_time);
    if (authAgeSeconds > maxAgeSeconds) {
      const err = new Error('Phone verification is too old. Please verify your mobile number again with a fresh OTP.');
      err.status = 401;
      err.code = 'firebase_token_stale';
      throw err;
    }
  }

  let phone;
  let e164Phone;
  try {
    phone = normalizeIndianMobile(rawPhoneNumber);
    e164Phone = toE164IndianMobile(phone);
  } catch {
    const err = new Error('Only valid 10-digit Indian mobile numbers (+91) are supported.');
    err.status = 400;
    err.code = 'firebase_invalid_phone';
    throw err;
  }

  const expiresAt = Number.isFinite(Number(decoded.exp))
    ? new Date(Number(decoded.exp) * 1000)
    : new Date(Date.now() + 60 * 60 * 1000);

  return {
    uid: firebaseUid,
    phone,
    e164Phone,
    authTime: Number(decoded.auth_time || 0),
    signInProvider,
    tokenHash: hashToken(cleanToken),
    expiresAt,
  };
}
