import nodemailer from 'nodemailer';

function escapeHtml(value = '') {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

const PLACEHOLDER_VALUES = new Set([
  'your-email@gmail.com',
  'your-16-char-app-password',
  'your-app-password',
  'your-user',
  'your-pass',
  'smtp.example.com',
]);

function isConfiguredValue(value) {
  const v = value?.trim();
  if (!v) return false;
  const lower = v.toLowerCase();
  if (PLACEHOLDER_VALUES.has(lower)) return false;
  if (lower.includes('your-email@gmail.com')) return false;
  return true;
}

let cachedTransporterKey = '';
let cachedTransporter = null;

function createTransporter() {
  const host = process.env.SMTP_HOST?.trim();
  const service = process.env.SMTP_SERVICE?.trim();
  const rawUser = process.env.SMTP_USER || process.env.EMAIL_USER;
  const rawPass = process.env.SMTP_PASS || process.env.EMAIL_PASS;
  const user = isConfiguredValue(rawUser) ? rawUser.trim() : '';
  const isGmail =
    service?.toLowerCase() === 'gmail' || host?.toLowerCase().includes('gmail.com');
  const cleanedPass = isConfiguredValue(rawPass)
    ? (isGmail ? rawPass.replace(/\s+/g, '') : rawPass.trim())
    : '';

  if (host && user && cleanedPass) {
    const port = Number(process.env.SMTP_PORT || 587);
    const secure = process.env.SMTP_SECURE === 'true' || port === 465;
    const key = `host:${host}:${port}:${secure}:${user}:${cleanedPass}`;
    if (!cachedTransporter || cachedTransporterKey !== key) {
      cachedTransporter = nodemailer.createTransport({
        pool: true,
        maxConnections: 5,
        maxMessages: 100,
        host,
        port,
        secure,
        auth: { user, pass: cleanedPass },
      });
      cachedTransporterKey = key;
    }
    return { mode: 'smtp', transporter: cachedTransporter };
  }

  if (service && user && cleanedPass) {
    const key = `service:${service}:${user}:${cleanedPass}`;
    if (!cachedTransporter || cachedTransporterKey !== key) {
      cachedTransporter = nodemailer.createTransport({
        pool: true,
        maxConnections: 5,
        maxMessages: 100,
        service,
        auth: { user, pass: cleanedPass },
      });
      cachedTransporterKey = key;
    }
    return { mode: 'smtp', transporter: cachedTransporter };
  }

  if (process.env.NODE_ENV === 'production') {
    throw new Error('Email service is not configured. Please set SMTP_HOST, SMTP_USER, and SMTP_PASS.');
  }

  if (!cachedTransporter || cachedTransporterKey !== 'dev-console') {
    cachedTransporter = nodemailer.createTransport({ jsonTransport: true });
    cachedTransporterKey = 'dev-console';
  }

  return {
    mode: 'dev-console',
    transporter: cachedTransporter,
  };
}

function resolveFromAddress() {
  const rawFrom = process.env.SMTP_FROM?.trim();
  const rawUser = process.env.SMTP_USER || process.env.EMAIL_USER;
  return (
    (isConfiguredValue(rawFrom) ? rawFrom : '') ||
    (isConfiguredValue(rawUser)
      ? `"Vani Garments" <${rawUser.trim()}>`
      : '"Vani Garments" <no-reply@vanigarments.in>')
  );
}

function formatInr(amount) {
  return `₹${Number(amount || 0).toLocaleString('en-IN')}`;
}

function wrapEmailLayout({ eyebrow = 'Vani Garments', heading, bodyHtml }) {
  return `
    <div style="background:#fcfaf8;padding:32px 16px;font-family:'DM Sans',Arial,sans-serif;color:#504348;">
      <div style="max-width:520px;margin:0 auto;background:#ffffff;border:1px solid #e9dfdf;border-radius:4px;padding:32px 28px;">
        <p style="margin:0 0 6px;font-size:11px;font-weight:700;letter-spacing:2.6px;text-transform:uppercase;color:#864b62;">
          ${escapeHtml(eyebrow)}
        </p>
        <h1 style="margin:0 0 16px;font-family:Georgia,serif;font-weight:500;font-size:28px;color:#3e2c34;">
          ${escapeHtml(heading)}
        </h1>
        ${bodyHtml}
        <p style="margin:24px 0 0;font-size:12px;color:#8c7a80;">
          With warmth,<br/>Vani Garments Atelier
        </p>
      </div>
    </div>
  `;
}

async function sendEmail({ to, subject, text, html, previewLog }) {
  const { mode, transporter } = createTransporter();
  await transporter.sendMail({
    from: resolveFromAddress(),
    to,
    subject,
    text,
    html,
  });

  if (mode === 'dev-console' && previewLog) {
    console.log(previewLog);
  }
  return mode;
}

/**
 * Sends a 6-digit verification OTP email via Nodemailer.
 * Falls back to console logging in non-production when SMTP env vars are unset.
 */
export async function sendOtpEmail({ to, name, otp, purpose, expiryMinutes = 10 }) {
  const displayName = name?.trim() || 'there';
  const actionLabel = purpose === 'signup' ? 'verify your new Vani Garments account' : 'sign in to Vani Garments';

  const subject = `${otp} is your Vani Garments verification code`;
  const text = [
    `Hello ${displayName},`,
    '',
    `Use this 6-digit verification code to ${actionLabel}:`,
    '',
    `${otp}`,
    '',
    `This code expires in ${expiryMinutes} minutes. If you didn't request this, you can safely ignore this email.`,
    '',
    'With warmth,',
    'Vani Garments Atelier',
  ].join('\n');

  const html = wrapEmailLayout({
    heading: 'Your verification code',
    bodyHtml: `
      <p style="margin:0 0 20px;font-size:14px;line-height:1.7;">
        Hello ${escapeHtml(displayName)}, use the code below to ${escapeHtml(actionLabel)}.
      </p>
      <div style="background:#f6efec;border:1px solid #e9dfdf;border-radius:4px;padding:18px;text-align:center;margin:0 0 20px;">
        <span style="font-size:32px;font-weight:700;letter-spacing:8px;color:#3e2c34;">${escapeHtml(otp)}</span>
      </div>
      <p style="margin:0 0 8px;font-size:12px;color:#8c7a80;">
        This code expires in <strong>${expiryMinutes} minutes</strong>. Never share it with anyone.
      </p>
      <p style="margin:0;font-size:12px;color:#8c7a80;">
        If you didn't request this code, you can safely ignore this email.
      </p>
    `,
  });

  const mode = await sendEmail({
    to,
    subject,
    text,
    html,
    previewLog: `[OTP DEV PREVIEW] To: ${to} | Purpose: ${purpose} | Code: ${otp}`,
  });

  if (mode !== 'dev-console') {
    console.log(`[OTP MAIL SENT] To: ${to} | Purpose: ${purpose}`);
  }

  return {
    deliveryMode: mode,
  };
}

/**
 * Sends an order confirmation email when a customer places an order.
 */
function renderOrderItemsHtml(order) {
  return (order.items || [])
    .map(
      (item) => `
      <tr>
        <td style="padding:8px 0;border-bottom:1px solid #f0e6e5;font-size:13px;">
          ${escapeHtml(item.name)} <span style="color:#8c7a80;">(Size ${escapeHtml(item.size)} × ${item.qty})</span>
        </td>
        <td style="padding:8px 0;border-bottom:1px solid #f0e6e5;font-size:13px;text-align:right;font-weight:600;">
          ${escapeHtml(formatInr(item.price * item.qty))}
        </td>
      </tr>`
    )
    .join('');
}

function renderOrderItemsText(order) {
  return (order.items || [])
    .map((item) => `- ${item.name} (Size ${item.size}) x ${item.qty}: ${formatInr(item.price * item.qty)}`)
    .join('\n');
}

export async function sendOrderConfirmationEmail(order) {
  if (!order?.email) return null;
  const itemsText = renderOrderItemsText(order);
  const itemsHtml = renderOrderItemsHtml(order);

  const paymentLabel = order.paymentMethod;

  const subject = `Order ${order.orderNumber} received — Vani Garments`;
  const text = [
    `Hello ${order.customerName},`,
    '',
    `Thank you for shopping with Vani Garments. We have received your order ${order.orderNumber}.`,
    '',
    'Items:',
    itemsText,
    '',
    `Total: ${formatInr(order.total)} (${paymentLabel})`,
    `Delivery address: ${order.address}, ${order.city}`,
  ].join('\n');

  const html = wrapEmailLayout({
    eyebrow: `Vani Garments · ${order.orderNumber}`,
    heading: 'Thank you for your order',
    bodyHtml: `
      <p style="margin:0 0 18px;font-size:14px;line-height:1.7;">
        Hello ${escapeHtml(order.customerName)}, your order <strong>${escapeHtml(order.orderNumber)}</strong> has been received and is being prepared.
      </p>
      <table style="width:100%;border-collapse:collapse;margin:0 0 18px;">
        ${itemsHtml}
      </table>
      <div style="background:#f6efec;border:1px solid #e9dfdf;border-radius:4px;padding:14px 16px;font-size:13px;line-height:1.7;">
        <div><strong>Total:</strong> ${escapeHtml(formatInr(order.total))} (${escapeHtml(paymentLabel)})</div>
        <div><strong>Shipping:</strong> ${order.shippingAmount === 0 ? 'Complimentary' : escapeHtml(formatInr(order.shippingAmount))}</div>
        <div><strong>Deliver to:</strong> ${escapeHtml(order.address)}, ${escapeHtml(order.city)}</div>
      </div>
    `,
  });

  return sendEmail({
    to: order.email,
    subject,
    text,
    html,
    previewLog: `[ORDER CONFIRMATION DEV PREVIEW] To: ${order.email} | Order: ${order.orderNumber}`,
  });
}

export async function sendUpiOrderPendingEmail(order) {
  if (!order?.email) return null;
  const subject = `Order ${order.orderNumber} submitted — payment verification pending`;
  const text = [
    `Hello ${order.customerName},`,
    '',
    `We received your order ${order.orderNumber} with UPI payment details.`,
    `UPI Transaction ID / UTR: ${order.transactionId || 'N/A'}`,
    `Amount: ${formatInr(order.total)}`,
    '',
    'Your payment will be manually verified by our team after checking the actual UPI transaction.',
    'You will receive another email once payment is verified or if we need action from you.',
  ].join('\n');

  const html = wrapEmailLayout({
    eyebrow: `Vani Garments · ${order.orderNumber}`,
    heading: 'Payment verification pending',
    bodyHtml: `
      <p style="margin:0 0 16px;font-size:14px;line-height:1.7;">
        Hello ${escapeHtml(order.customerName)}, we received your order <strong>${escapeHtml(order.orderNumber)}</strong> and your UPI payment details.
      </p>
      <div style="background:#f6efec;border:1px solid #e9dfdf;border-radius:4px;padding:14px 16px;font-size:13px;line-height:1.8;">
        <div><strong>Amount:</strong> ${escapeHtml(formatInr(order.total))}</div>
        <div><strong>UPI Transaction ID / UTR:</strong> ${escapeHtml(order.transactionId || 'N/A')}</div>
        <div><strong>Status:</strong> Pending manual verification</div>
      </div>
      <p style="margin:16px 0 0;font-size:13px;line-height:1.7;color:#6b5a60;">
        Our team will verify the payment in our UPI account before confirming the order. A submitted UTR or screenshot is not treated as automatic proof of payment.
      </p>
    `,
  });

  return sendEmail({
    to: order.email,
    subject,
    text,
    html,
    previewLog: `[UPI PENDING DEV PREVIEW] To: ${order.email} | Order: ${order.orderNumber} | UTR: ${order.transactionId}`,
  });
}

export async function sendPaymentVerifiedEmail(order) {
  if (!order?.email) return null;
  const subject = `Payment verified — Order ${order.orderNumber} confirmed`;
  const text = [
    `Hello ${order.customerName},`,
    '',
    `Your UPI payment for order ${order.orderNumber} has been verified.`,
    `Amount: ${formatInr(order.total)}`,
    `Transaction ID / UTR: ${order.transactionId || 'N/A'}`,
    '',
    'Your order is now confirmed and will be processed by our team.',
  ].join('\n');
  const html = wrapEmailLayout({
    eyebrow: `Vani Garments · ${order.orderNumber}`,
    heading: 'Payment verified',
    bodyHtml: `
      <p style="margin:0 0 16px;font-size:14px;line-height:1.7;">
        Hello ${escapeHtml(order.customerName)}, your UPI payment has been manually verified.
      </p>
      <div style="background:#f6efec;border:1px solid #e9dfdf;border-radius:4px;padding:14px 16px;font-size:13px;line-height:1.8;">
        <div><strong>Order:</strong> ${escapeHtml(order.orderNumber)}</div>
        <div><strong>Amount:</strong> ${escapeHtml(formatInr(order.total))}</div>
        <div><strong>Transaction ID / UTR:</strong> ${escapeHtml(order.transactionId || 'N/A')}</div>
        <div><strong>Order status:</strong> Confirmed</div>
      </div>
      <p style="margin:16px 0 0;font-size:13px;line-height:1.7;">Your order is now confirmed and will be processed.</p>
    `,
  });
  return sendEmail({
    to: order.email,
    subject,
    text,
    html,
    previewLog: `[PAYMENT VERIFIED DEV PREVIEW] To: ${order.email} | Order: ${order.orderNumber}`,
  });
}

export async function sendPaymentRejectedEmail(order) {
  if (!order?.email) return null;
  const reason = order.paymentRejectionReason || 'We could not verify this payment in our UPI account.';
  const subject = `Payment could not be verified — Order ${order.orderNumber}`;
  const text = [
    `Hello ${order.customerName},`,
    '',
    `We could not verify your UPI payment for order ${order.orderNumber}.`,
    `Reason: ${reason}`,
    `Transaction ID / UTR: ${order.transactionId || 'N/A'}`,
    '',
    'Next steps: please contact support with your payment reference, or place a new order and submit the correct UTR after paying.',
  ].join('\n');
  const html = wrapEmailLayout({
    eyebrow: `Vani Garments · ${order.orderNumber}`,
    heading: 'Payment not verified',
    bodyHtml: `
      <p style="margin:0 0 16px;font-size:14px;line-height:1.7;">
        Hello ${escapeHtml(order.customerName)}, we could not verify the UPI payment for order <strong>${escapeHtml(order.orderNumber)}</strong>.
      </p>
      <div style="background:#fff6f6;border:1px solid #efd6d6;border-radius:4px;padding:14px 16px;font-size:13px;line-height:1.8;">
        <div><strong>Reason:</strong> ${escapeHtml(reason)}</div>
        <div><strong>Transaction ID / UTR:</strong> ${escapeHtml(order.transactionId || 'N/A')}</div>
        <div><strong>Amount:</strong> ${escapeHtml(formatInr(order.total))}</div>
      </div>
      <p style="margin:16px 0 0;font-size:13px;line-height:1.7;">
        Next steps: contact support with your payment reference, or place a new order and submit the correct UTR after completing payment.
      </p>
    `,
  });
  return sendEmail({
    to: order.email,
    subject,
    text,
    html,
    previewLog: `[PAYMENT REJECTED DEV PREVIEW] To: ${order.email} | Order: ${order.orderNumber}`,
  });
}

const STATUS_COPY = {
  confirmed: {
    heading: 'Your order is confirmed',
    message: 'Our atelier has confirmed your pieces and is getting them ready for dispatch.',
  },
  shipped: {
    heading: 'Your order is on its way',
    message: 'Your Vani Garments parcel has been handed to our courier partner.',
  },
  delivered: {
    heading: 'Your order has been delivered',
    message: 'We hope you love wearing your new Vani Garments pieces.',
  },
  cancelled: {
    heading: 'Your order was cancelled',
    message: 'Your order has been cancelled. Any reserved items have been returned to stock.',
  },
};

/**
 * Sends a status update email when an order transitions to confirmed/shipped/delivered/cancelled.
 */
export async function sendOrderStatusEmail(order) {
  if (!order?.email) return null;
  const copy = STATUS_COPY[order.status] || {
    heading: `Order status: ${order.status}`,
    message: `Your order ${order.orderNumber} status has been updated to ${order.status}.`,
  };

  const subject = `Order ${order.orderNumber} is ${order.status} — Vani Garments`;
  const text = [
    `Hello ${order.customerName},`,
    '',
    `${copy.heading} (${order.orderNumber}).`,
    copy.message,
    '',
    `Order total: ${formatInr(order.total)}`,
    `Delivery city: ${order.city}`,
  ].join('\n');

  const html = wrapEmailLayout({
    eyebrow: `Vani Garments · ${order.orderNumber}`,
    heading: copy.heading,
    bodyHtml: `
      <p style="margin:0 0 16px;font-size:14px;line-height:1.7;">
        Hello ${escapeHtml(order.customerName)},
      </p>
      <p style="margin:0 0 18px;font-size:14px;line-height:1.7;">
        ${escapeHtml(copy.message)}
      </p>
      <div style="background:#f6efec;border:1px solid #e9dfdf;border-radius:4px;padding:14px 16px;font-size:13px;">
        <div><strong>Order:</strong> ${escapeHtml(order.orderNumber)}</div>
        <div><strong>Status:</strong> ${escapeHtml(String(order.status).toUpperCase())}</div>
        <div><strong>Total:</strong> ${escapeHtml(formatInr(order.total))}</div>
      </div>
    `,
  });

  return sendEmail({
    to: order.email,
    subject,
    text,
    html,
    previewLog: `[ORDER STATUS DEV PREVIEW] To: ${order.email} | Order: ${order.orderNumber} | Status: ${order.status}`,
  });
}
