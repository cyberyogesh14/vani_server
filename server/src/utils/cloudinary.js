import { v2 as cloudinary } from 'cloudinary';

function isSet(value) {
  const v = value?.trim();
  if (!v) return false;
  return !/^your[-_]/i.test(v);
}

export function isCloudinaryConfigured() {
  if (isSet(process.env.CLOUDINARY_URL)) return true;
  return (
    isSet(process.env.CLOUDINARY_CLOUD_NAME) &&
    isSet(process.env.CLOUDINARY_API_KEY) &&
    isSet(process.env.CLOUDINARY_API_SECRET)
  );
}

function configureCloudinary() {
  if (!isCloudinaryConfigured()) {
    throw new Error(
      'Cloudinary is not configured. Add CLOUDINARY_CLOUD_NAME, CLOUDINARY_API_KEY, and CLOUDINARY_API_SECRET to server/.env.'
    );
  }

  if (isSet(process.env.CLOUDINARY_URL)) {
    cloudinary.config({ secure: true });
    return;
  }

  cloudinary.config({
    cloud_name: process.env.CLOUDINARY_CLOUD_NAME.trim(),
    api_key: process.env.CLOUDINARY_API_KEY.trim(),
    api_secret: process.env.CLOUDINARY_API_SECRET.trim(),
    secure: true,
  });
}

/**
 * Uploads an image buffer to Cloudinary under bloom-and-blush/products.
 */
export async function uploadProductImage(buffer) {
  configureCloudinary();

  return new Promise((resolve, reject) => {
    const stream = cloudinary.uploader.upload_stream(
      {
        folder: 'bloom-and-blush/products',
        resource_type: 'image',
        transformation: [
          { width: 1200, crop: 'limit', quality: 'auto', fetch_format: 'auto' },
        ],
      },
      (err, result) => {
        if (err) return reject(err);
        return resolve({
          url: result.secure_url,
          publicId: result.public_id,
        });
      }
    );
    stream.end(buffer);
  });
}

/**
 * Uploads a payment screenshot to Cloudinary (private/authenticated asset).
 */
export async function uploadPaymentScreenshot(buffer, filename = 'payment-proof') {
  configureCloudinary();

  return new Promise((resolve, reject) => {
    const stream = cloudinary.uploader.upload_stream(
      {
        folder: 'bloom-and-blush/payment-proofs',
        resource_type: 'image',
        type: 'authenticated',
        use_filename: true,
        unique_filename: true,
        filename_override: filename,
        transformation: [
          { width: 1600, crop: 'limit', quality: 'auto', fetch_format: 'auto' },
        ],
      },
      (err, result) => {
        if (err) return reject(err);
        return resolve({
          url: result.secure_url,
          publicId: result.public_id,
        });
      }
    );
    stream.end(buffer);
  });
}

/**
 * Generates a short-lived signed URL for an authenticated payment screenshot.
 */
export function getSignedPaymentScreenshotUrl(publicId, ttlSeconds = 300) {
  if (!publicId || !isCloudinaryConfigured()) return '';
  configureCloudinary();
  const expiresAt = Math.floor(Date.now() / 1000) + ttlSeconds;
  return cloudinary.url(publicId, {
    resource_type: 'image',
    type: 'authenticated',
    sign_url: true,
    secure: true,
    expires_at: expiresAt,
  });
}

/**
 * Deletes an uploaded Cloudinary asset if configured.
 */
export async function deleteCloudinaryAsset(publicId, { type = 'upload', resourceType = 'image' } = {}) {
  if (!publicId || !isCloudinaryConfigured()) return;
  try {
    configureCloudinary();
    await cloudinary.uploader.destroy(publicId, { type, resource_type: resourceType });
  } catch (err) {
    console.warn('Cloudinary cleanup failed:', err.message);
  }
}

/**
 * Deletes an uploaded product image from Cloudinary if configured.
 */
export async function deleteProductImage(publicId) {
  return deleteCloudinaryAsset(publicId);
}
