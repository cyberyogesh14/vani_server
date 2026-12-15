import axios from 'axios';
import Order from '../models/Order.js';

const DEFAULT_API_VERSION = 'v22.0';
const DEFAULT_TEMPLATE_LANGUAGE = 'en';
const DEFAULT_TIMEOUT_MS = 10_000;
const LOCK_TTL_MS = 30_000;

const PLACEHOLDER_RE = /^(your[-_]|replace[-_]with|<.*>|example|changeme)/i;
const E164_DIGITS_RE = /^[1-9]\d{7,14}$/;
const TEMPLATE_ERROR_CODES = new Set([
  132000,
  132001,
  132005,
  132007,
  132012,
  132015,
  132016,
  132018,
  132068,
  132069,
]);
const RECIPIENT_ERROR_CODES = new Set([131026, 131030]);
const RATE_LIMIT_ERROR_CODES = new Set([130429, 131048, 131056]);

function readCleanEnv(name) {
  const raw = process.env[name]?.trim() || '';
  if (!raw || PLACEHOLDER_RE.test(raw)) {
    return '';
  }
  return raw;
}

export function normalizePhoneNumber(rawPhone) {
  if (!rawPhone) return '';
  const digits = String(rawPhone).replace(/[^\d]/g, '');
  if (!E164_DIGITS_RE.test(digits)) {
    return '';
  }
  return digits;
}

export function normalizeApiVersion(rawVersion) {
  const cleaned = (rawVersion || '').trim();
  if (!cleaned) return DEFAULT_API_VERSION;
  return cleaned.startsWith('v') ? cleaned : `v${cleaned}`;
}

export function getWhatsAppConfig() {
  const accessToken = readCleanEnv('WHATSAPP_ACCESS_TOKEN');
  const phoneNumberId = readCleanEnv('WHATSAPP_PHONE_NUMBER_ID');
  const rawAdminNumber = readCleanEnv('WHATSAPP_ADMIN_NUMBER');
  const adminNumber = normalizePhoneNumber(rawAdminNumber);
  const apiVersion = normalizeApiVersion(readCleanEnv('WHATSAPP_API_VERSION'));
  const templateName = readCleanEnv('WHATSAPP_TEMPLATE_NAME');
  const templateLanguage = readCleanEnv('WHATSAPP_TEMPLATE_LANGUAGE') || DEFAULT_TEMPLATE_LANGUAGE;

  const rawTimeout = Number(process.env.WHATSAPP_TIMEOUT_MS || DEFAULT_TIMEOUT_MS);
  const timeoutMs = Number.isFinite(rawTimeout)
    ? Math.min(25_000, Math.max(2_000, Math.floor(rawTimeout)))
    : DEFAULT_TIMEOUT_MS;

  return {
    accessToken,
    phoneNumberId,
    rawAdminNumber,
    adminNumber,
    apiVersion,
    templateName,
    templateLanguage,
    timeoutMs,
    configured: Boolean(accessToken && phoneNumberId && adminNumber && templateName),
  };
}

export function formatInr(amount) {
  return `₹${Number(amount || 0).toLocaleString('en-IN')}`;
}

export function formatOrderDateTime(dateInput) {
  const date = dateInput ? new Date(dateInput) : new Date();
  if (Number.isNaN(date.getTime())) {
    return 'N/A';
  }
  return `${date.toLocaleString('en-IN', {
    timeZone: 'Asia/Kolkata',
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: true,
  })} IST`;
}

/**
 * Meta Cloud API template text parameters disallow newlines, tabs, empty strings,
 * and >4 consecutive spaces. This helper enforces those constraints safely.
 */
export function sanitizeTemplateParam(value, maxLength = 512, fallback = 'N/A') {
  const cleaned = String(value ?? '')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/ {2,}/g, ' ')
    .trim();

  if (!cleaned) return fallback;
  if (cleaned.length <= maxLength) return cleaned;
  return `${cleaned.slice(0, Math.max(1, maxLength - 3))}...`;
}

export function formatOrderItemsSummary(items = [], maxLength = 900) {
  if (!Array.isArray(items) || items.length === 0) {
    return 'No items listed';
  }

  const parts = [];
  for (let i = 0; i < items.length; i += 1) {
    const item = items[i] || {};
    const qty = Math.max(1, Number(item.qty || 1));
    const unitPrice = Number(item.price || 0);
    const lineTotal = unitPrice * qty;
    const sizePart = item.size ? ` (Size ${item.size})` : '';
    const entry = `${i + 1}. ${item.name || 'Item'}${sizePart} x ${qty} @ ${formatInr(unitPrice)} = ${formatInr(lineTotal)}`;

    const candidate = parts.length === 0 ? entry : `${parts.join(' | ')} | ${entry}`;
    if (candidate.length > maxLength - 24 && parts.length > 0) {
      const remaining = items.length - i;
      parts.push(`(+${remaining} more ${remaining === 1 ? 'item' : 'items'})`);
      break;
    }
    parts.push(entry);
  }

  return sanitizeTemplateParam(parts.join(' | '), maxLength, 'No items listed');
}

export function formatOrderNotificationMessage(order) {
  const itemsLines = (order?.items || []).map((item, idx) => {
    const qty = Math.max(1, Number(item.qty || 1));
    const unitPrice = Number(item.price || 0);
    return `${idx + 1}. ${item.name} (Size ${item.size}) x ${qty} @ ${formatInr(unitPrice)} = ${formatInr(unitPrice * qty)}`;
  });

  const discountLine = order?.promoCode
    ? `${formatInr(order?.discountAmount)} (${order.promoCode})`
    : formatInr(order?.discountAmount);

  const paymentStatusLine =
    order?.paymentStatus === 'paid' && order?.razorpayPaymentId
      ? `${order.paymentStatus} (${order.razorpayPaymentId})`
      : order?.paymentStatus || 'pending';

  return [
    '🛍️ NEW ORDER RECEIVED!',
    '',
    `Order ID: ${order?.orderNumber || 'N/A'}`,
    `Order Date & Time: ${formatOrderDateTime(order?.createdAt)}`,
    `Customer Name: ${order?.customerName || 'N/A'}`,
    `Customer Phone: ${order?.phone || 'N/A'}`,
    `Customer Email: ${order?.email || 'N/A'}`,
    'Items:',
    ...(itemsLines.length > 0 ? itemsLines : ['- N/A']),
    `Subtotal: ${formatInr(order?.subtotal)}`,
    `Shipping Charges: ${Number(order?.shippingAmount || 0) === 0 ? '₹0 (Free)' : formatInr(order?.shippingAmount)}`,
    `Discount: ${discountLine}`,
    `Final Order Total: ${formatInr(order?.total)}`,
    `Payment Method: ${order?.paymentMethod || 'COD'}`,
    `Payment Status: ${paymentStatusLine}`,
    `Delivery Address: ${[order?.address, order?.city].filter(Boolean).join(', ') || 'N/A'}`,
  ].join('\n');
}

export function buildOrderTemplateComponents(order) {
  const discountValue = order?.promoCode
    ? `${formatInr(order?.discountAmount)} (${order.promoCode})`
    : formatInr(order?.discountAmount);

  const shippingValue =
    Number(order?.shippingAmount || 0) === 0
      ? '₹0 (Free)'
      : formatInr(order?.shippingAmount);

  const paymentStatusValue =
    order?.paymentStatus === 'paid' && order?.razorpayPaymentId
      ? `${order.paymentStatus} (${order.razorpayPaymentId})`
      : order?.paymentStatus || 'pending';

  const fullAddress = [order?.address, order?.city].filter(Boolean).join(', ');

  const params = [
    sanitizeTemplateParam(order?.orderNumber, 64),
    sanitizeTemplateParam(formatOrderDateTime(order?.createdAt), 64),
    sanitizeTemplateParam(order?.customerName, 128),
    sanitizeTemplateParam(order?.phone, 40),
    sanitizeTemplateParam(order?.email, 128),
    formatOrderItemsSummary(order?.items, 900),
    sanitizeTemplateParam(formatInr(order?.subtotal), 40),
    sanitizeTemplateParam(shippingValue, 40),
    sanitizeTemplateParam(discountValue, 64),
    sanitizeTemplateParam(formatInr(order?.total), 40),
    sanitizeTemplateParam(order?.paymentMethod || 'COD', 40),
    sanitizeTemplateParam(paymentStatusValue, 128),
    sanitizeTemplateParam(fullAddress, 300),
  ];

  return [
    {
      type: 'body',
      parameters: params.map((text) => ({ type: 'text', text })),
    },
  ];
}

export function isOrderEligibleForWhatsAppNotification(order) {
  if (!order) {
    return { eligible: false, reason: 'Order does not exist.' };
  }
  if (order.status === 'cancelled') {
    return { eligible: false, reason: 'Cancelled orders do not trigger new order notifications.' };
  }
  if (order.paymentStatus === 'failed' || order.paymentStatus === 'refunded') {
    return {
      eligible: false,
      reason: `Orders with payment status "${order.paymentStatus}" are not eligible for new order notification.`,
    };
  }
  if (order.paymentMethod === 'Razorpay' && order.paymentStatus !== 'paid') {
    return {
      eligible: false,
      reason: 'Online Razorpay orders are only notified after payment is verified and paid.',
    };
  }
  return { eligible: true, reason: '' };
}

function sanitizeErrorText(text, accessToken = '') {
  let msg = String(text || 'Unknown WhatsApp error').replace(/[\r\n]+/g, ' ').trim();
  if (accessToken && msg.includes(accessToken)) {
    msg = msg.split(accessToken).join('[REDACTED]');
  }
  msg = msg.replace(/Bearer\s+[A-Za-z0-9\-._~+/]+=*/gi, 'Bearer [REDACTED]');
  return msg.slice(0, 300);
}

export function classifyMetaApiError(err, accessToken = '') {
  const status = err?.response?.status;
  const metaErr = err?.response?.data?.error;
  const metaCode = Number(metaErr?.code);
  const axiosCode = String(err?.code || '');

  if (
    axiosCode === 'ECONNABORTED' ||
    axiosCode === 'ETIMEDOUT' ||
    /timeout/i.test(String(err?.message || ''))
  ) {
    return {
      errorCode: 'WHATSAPP_TIMEOUT',
      errorMessage: 'WhatsApp Cloud API request timed out.',
    };
  }

  if (!err?.response) {
    return {
      errorCode: 'WHATSAPP_NETWORK_ERROR',
      errorMessage: sanitizeErrorText(
        `WhatsApp Cloud API unreachable (${axiosCode || err?.message || 'network error'}).`,
        accessToken
      ),
    };
  }

  if (status === 401 || metaCode === 190) {
    return {
      errorCode: 'INVALID_ACCESS_TOKEN',
      errorMessage: sanitizeErrorText(
        metaErr?.message || 'Invalid or expired WhatsApp Cloud API access token.',
        accessToken
      ),
    };
  }

  if (
    RECIPIENT_ERROR_CODES.has(metaCode) ||
    (metaCode === 100 && /recipient|phone|whatsapp/i.test(String(metaErr?.message || '')))
  ) {
    return {
      errorCode: 'INVALID_RECIPIENT_NUMBER',
      errorMessage: sanitizeErrorText(
        metaErr?.message || 'Recipient WhatsApp number is invalid or not allowed.',
        accessToken
      ),
    };
  }

  if (TEMPLATE_ERROR_CODES.has(metaCode)) {
    return {
      errorCode: 'TEMPLATE_REJECTED',
      errorMessage: sanitizeErrorText(
        metaErr?.message || 'WhatsApp message template is missing, unapproved, or parameter format mismatched.',
        accessToken
      ),
    };
  }

  if (status === 429 || RATE_LIMIT_ERROR_CODES.has(metaCode)) {
    return {
      errorCode: 'WHATSAPP_RATE_LIMITED',
      errorMessage: sanitizeErrorText(
        metaErr?.message || 'WhatsApp Cloud API rate limit reached.',
        accessToken
      ),
    };
  }

  return {
    errorCode: `META_API_ERROR_${Number.isFinite(metaCode) && metaCode > 0 ? metaCode : status || 'UNKNOWN'}`,
    errorMessage: sanitizeErrorText(
      metaErr?.message || `WhatsApp Cloud API failed with HTTP ${status || 'error'}.`,
      accessToken
    ),
  };
}

export async function sendWhatsAppOrderTemplate(order, { httpClient = axios } = {}) {
  const cfg = getWhatsAppConfig();

  if (!cfg.accessToken || !cfg.phoneNumberId || !cfg.templateName) {
    return {
      ok: false,
      errorCode: 'WHATSAPP_NOT_CONFIGURED',
      errorMessage:
        'WhatsApp Cloud API credentials or template name are not configured in server/.env.',
    };
  }

  if (!cfg.adminNumber) {
    return {
      ok: false,
      errorCode: 'INVALID_RECIPIENT_NUMBER',
      errorMessage:
        'WHATSAPP_ADMIN_NUMBER must be a valid E.164 phone number with country code (digits only, e.g. 919876543210).',
    };
  }

  const endpoint = `https://graph.facebook.com/${cfg.apiVersion}/${encodeURIComponent(
    cfg.phoneNumberId
  )}/messages`;

  const payload = {
    messaging_product: 'whatsapp',
    recipient_type: 'individual',
    to: cfg.adminNumber,
    type: 'template',
    template: {
      name: cfg.templateName,
      language: {
        code: cfg.templateLanguage,
      },
      components: buildOrderTemplateComponents(order),
    },
  };

  try {
    const response = await httpClient.post(endpoint, payload, {
      headers: {
        Authorization: `Bearer ${cfg.accessToken}`,
        'Content-Type': 'application/json',
      },
      timeout: cfg.timeoutMs,
    });

    const messageId = response?.data?.messages?.[0]?.id || '';
    if (!messageId) {
      return {
        ok: false,
        errorCode: 'META_API_NO_MESSAGE_ID',
        errorMessage: 'Meta Cloud API responded without a WhatsApp message ID.',
      };
    }

    return {
      ok: true,
      messageId,
      sentAt: new Date(),
    };
  } catch (err) {
    const classified = classifyMetaApiError(err, cfg.accessToken);
    return {
      ok: false,
      ...classified,
    };
  }
}

/**
 * Atomically claims notification lock on the Order document and sends the admin
 * WhatsApp notification. Never throws during automatic checkout; always persists
 * notification status (`sent` or `failed`), messageId, timestamp, and safe error details.
 */
export async function notifyAdminOfNewOrder(
  order,
  { OrderModel = Order, httpClient = axios, isRetry = false } = {}
) {
  if (!order?._id) {
    return { sent: false, skipped: true, reason: 'Missing order ID.' };
  }

  const eligibility = isOrderEligibleForWhatsAppNotification(order);
  if (!eligibility.eligible) {
    return { sent: false, skipped: true, reason: eligibility.reason };
  }

  const allowedStatuses = isRetry ? ['failed', 'pending'] : ['pending'];
  const now = new Date();
  const lockUntil = new Date(now.getTime() + LOCK_TTL_MS);

  let claimed;
  try {
    claimed = await OrderModel.findOneAndUpdate(
      {
        _id: order._id,
        'whatsappNotification.status': { $in: allowedStatuses },
        $or: [
          { 'whatsappNotification.lockExpiresAt': null },
          { 'whatsappNotification.lockExpiresAt': { $exists: false } },
          { 'whatsappNotification.lockExpiresAt': { $lte: now } },
        ],
      },
      {
        $set: {
          'whatsappNotification.lastAttemptAt': now,
          'whatsappNotification.lockExpiresAt': lockUntil,
        },
        $inc: { 'whatsappNotification.attempts': 1 },
      },
      { new: true }
    );
  } catch (claimErr) {
    console.error(
      `[WhatsApp] Failed to acquire notification lock for order ${order.orderNumber || order._id}:`,
      sanitizeErrorText(claimErr?.message)
    );
    return {
      sent: false,
      status: 'failed',
      errorCode: 'NOTIFICATION_LOCK_ERROR',
      errorMessage: 'Unable to claim notification lock.',
    };
  }

  if (!claimed) {
    const current = await OrderModel.findById(order._id)
      .select('orderNumber whatsappNotification')
      .lean()
      .catch(() => null);

    if (!current) {
      return { sent: false, skipped: true, reason: 'Order not found.' };
    }
    if (current.whatsappNotification?.status === 'sent') {
      return {
        sent: false,
        skipped: true,
        alreadySent: true,
        messageId: current.whatsappNotification.messageId || '',
        reason: 'WhatsApp notification was already sent for this order.',
      };
    }
    return {
      sent: false,
      skipped: true,
      inProgress: true,
      reason: 'WhatsApp notification is already being processed for this order.',
    };
  }

  const result = await sendWhatsAppOrderTemplate(claimed, { httpClient });

  if (result.ok) {
    const updatedOrder = await OrderModel.findByIdAndUpdate(
      claimed._id,
      {
        $set: {
          'whatsappNotification.status': 'sent',
          'whatsappNotification.messageId': result.messageId,
          'whatsappNotification.sentAt': result.sentAt,
          'whatsappNotification.errorCode': '',
          'whatsappNotification.errorMessage': '',
          'whatsappNotification.lockExpiresAt': null,
        },
      },
      { new: true }
    );

    console.log(
      `[WhatsApp] Admin notification sent for order ${claimed.orderNumber} (messageId: ${result.messageId})`
    );
    return {
      sent: true,
      status: 'sent',
      messageId: result.messageId,
      order: updatedOrder,
    };
  }

  const updatedOrder = await OrderModel.findByIdAndUpdate(
    claimed._id,
    {
      $set: {
        'whatsappNotification.status': 'failed',
        'whatsappNotification.errorCode': result.errorCode,
        'whatsappNotification.errorMessage': result.errorMessage,
        'whatsappNotification.lockExpiresAt': null,
      },
    },
    { new: true }
  );

  console.warn(
    `[WhatsApp] Admin notification failed for order ${claimed.orderNumber}: [${result.errorCode}] ${result.errorMessage}`
  );

  return {
    sent: false,
    status: 'failed',
    errorCode: result.errorCode,
    errorMessage: result.errorMessage,
    order: updatedOrder,
  };
}
