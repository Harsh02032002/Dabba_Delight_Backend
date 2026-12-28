const https = require('https');
const { sendEmail } = require('./email.service');
const { isReviewerOtp } = require('./codeAttempts');

// The apps give up on a request after 25-30 s, so answer before that
const SEND_TIMEOUT_MS = 15000;
const CODE_NOT_SENT = "We couldn't send your code. Please try again soon.";

/**
 * Normalize an Indian phone number to its 10-digit core and +91 format.
 */
function normalizePhone(phone) {
  if (!phone) return { digits10: '', e164: '' };
  const digits = String(phone).replace(/\D/g, '');
  const digits10 = digits.length >= 10 ? digits.slice(-10) : digits;
  const e164 = digits10.length === 10 ? `+91${digits10}` : `+${digits}`;
  return { digits10, e164 };
}

/**
 * Build a MongoDB $or query that matches a phone field in any format
 * (10-digit, +91, 91, 0-prefixed, or with spaces/hyphens).
 */
function buildPhoneQuery(rawInput) {
  const clean = String(rawInput || '').trim();
  const digits = clean.replace(/\D/g, '');
  const digits10 = digits.length >= 10 ? digits.slice(-10) : '';

  const orConditions = [];
  if (clean) orConditions.push({ phone: clean });

  if (digits10.length === 10) {
    const flexibleDigitsRegex = `${digits10.split('').join('[\\s-]*')}$`;
    orConditions.push(
      { phone: digits10 },
      { phone: `+91${digits10}` },
      { phone: `+91 ${digits10}` },
      { phone: `91${digits10}` },
      { phone: `0${digits10}` },
      { phone: { $regex: `${digits10}$` } },
      { phone: { $regex: flexibleDigitsRegex } }
    );
  }

  return orConditions.length > 0 ? { $or: orConditions } : null;
}

/**
 * Build a MongoDB $or query that matches a user by email OR phone (in any format: 10-digit, +91, 91, 0-prefixed, spaces/hyphens).
 */
function buildIdentifierQuery(rawInput) {
  const clean = String(rawInput || '').trim();
  const lower = clean.toLowerCase();
  const phoneQuery = buildPhoneQuery(clean);

  const orConditions = [
    { email: lower },
    ...(phoneQuery ? phoneQuery.$or : []),
  ];

  return { $or: orConditions };
}

function maskEmail(email) {
  if (!email || !email.includes('@')) return '';
  const [local, domain] = email.split('@');
  if (local.length <= 2) return `${local[0] || '*'}***@${domain}`;
  return `${local.slice(0, 2)}***@${domain}`;
}

function maskPhone(phone) {
  const { digits10 } = normalizePhone(phone);
  if (!digits10 || digits10.length < 4) return '';
  return `+91 ******${digits10.slice(-4)}`;
}

/**
 * Helper to perform GET/POST HTTPS requests without external dependencies.
 */
function httpsRequest(url, options = {}, body = null) {
  return new Promise((resolve, reject) => {
    const req = https.request(url, options, (res) => {
      let data = '';
      res.on('data', (chunk) => { data += chunk; });
      res.on('end', () => {
        resolve({ statusCode: res.statusCode, body: data });
      });
    });
    req.on('error', reject);
    req.setTimeout(10000, () => {
      req.destroy(new Error('SMS request timeout'));
    });
    if (body) req.write(body);
    req.end();
  });
}

/**
 * Send OTP via SMS using 2Factor.in (primary) or Twilio fallback.
 * Sends the EXACT same 6-digit OTP that is emailed to the user.
 */
async function sendSmsOTP(phone, otp) {
  // SMS and Voice calls disabled per user configuration. Using pure Email OTP.
  return { sent: false, reason: 'sms_disabled' };
}

/**
 * Send 6-digit OTP to user's Email (SMS/Voice calls disabled per user request).
 * Never throws: `sent` says whether the mail server accepted it. Answer sendCodeFailed(res) when it is false.
 */
async function sendDualOTP({ user, otp, purpose = 'Login Verification' }) {
  let sent = false;
  if (user?.email) {
    let timer;
    const sending = sendEmail({
      to: user.email,
      subject: `${otp} is your Dabba Nation ${purpose} OTP`,
      html: `
        <div style="font-family: Arial, sans-serif; max-width: 560px; margin: 0 auto; border: 1px solid #f0e6dd; border-radius: 14px; overflow: hidden;">
          <div style="background: linear-gradient(135deg, #FF6B00 0%, #E85D04 100%); padding: 24px; text-align: center;">
            <h1 style="color: #ffffff; margin: 0; font-size: 26px;">Dabba Nation</h1>
            <p style="color: rgba(255,255,255,0.92); margin: 6px 0 0 0; font-size: 14px;">${purpose} Code</p>
          </div>
          <div style="background: #ffffff; padding: 30px; text-align: center;">
            <p style="color: #333333; font-size: 16px; margin: 0 0 16px 0;">Hello <strong>${user.name || 'User'}</strong>,</p>
            <p style="color: #555555; font-size: 14px; margin: 0 0 22px 0;">
              Use the 6-digit OTP below to complete your ${purpose.toLowerCase()}.
            </p>
            <div style="background: #FFF5F0; border: 2px dashed #FF6B00; padding: 18px 24px; border-radius: 12px; display: inline-block; margin-bottom: 22px;">
              <span style="font-size: 32px; font-weight: 800; color: #FF6B00; letter-spacing: 6px;">${otp}</span>
            </div>
            <p style="color: #777777; font-size: 13px; margin: 0;">
              This OTP is valid for <strong>10 minutes</strong>. Please do not share this OTP with anyone.
            </p>
          </div>
        </div>
      `,
    });
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('Timed out')), SEND_TIMEOUT_MS);
    });
    try {
      sent = await Promise.race([sending, timeout]);
    } catch (err) {
      console.error('❌ [Email OTP Error]:', err.message);
    } finally {
      clearTimeout(timer);
    }
  }

  // App store reviewers sign in with a fixed code and don't need the email
  if (!sent && isReviewerOtp(process.env.REVIEWER_OTP, user)) sent = true;

  console.log(`📧 [Email OTP ${sent ? 'Dispatched' : 'NOT SENT'}] User: ${user?.email} | OTP: ${otp}`);

  return {
    sent,
    maskedEmail: maskEmail(user?.email),
    maskedPhone: '',
  };
}

const sendCodeFailed = (res) => res.status(503).json({ success: false, code: 'CODE_NOT_SENT', message: CODE_NOT_SENT });

module.exports = {
  CODE_NOT_SENT,
  sendCodeFailed,
  normalizePhone,
  buildPhoneQuery,
  buildIdentifierQuery,
  maskEmail,
  maskPhone,
  sendSmsOTP,
  sendDualOTP,
};
