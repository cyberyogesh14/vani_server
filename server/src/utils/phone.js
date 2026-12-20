const INDIAN_MOBILE_RE = /^[6-9]\d{9}$/;

/**
 * Normalizes an Indian mobile number (e.g. "+91 98765-43210", "09876543210", "9876543210")
 * into a 10-digit string. Throws a 400 error if invalid.
 */
export function normalizeIndianMobile(rawValue) {
  if (typeof rawValue !== 'string' && typeof rawValue !== 'number') {
    const err = new Error('Please enter a valid 10-digit Indian mobile number.');
    err.status = 400;
    throw err;
  }

  let digits = String(rawValue).replace(/\D/g, '');
  if (digits.length === 12 && digits.startsWith('91')) {
    digits = digits.slice(2);
  } else if (digits.length === 11 && digits.startsWith('0')) {
    digits = digits.slice(1);
  }

  if (!INDIAN_MOBILE_RE.test(digits)) {
    const err = new Error('Please enter a valid 10-digit Indian mobile number starting with 6–9.');
    err.status = 400;
    throw err;
  }

  return digits;
}

export function toE164IndianMobile(rawValue) {
  return `+91${normalizeIndianMobile(rawValue)}`;
}

export function isValidIndianMobile(rawValue) {
  try {
    normalizeIndianMobile(rawValue);
    return true;
  } catch {
    return false;
  }
}
