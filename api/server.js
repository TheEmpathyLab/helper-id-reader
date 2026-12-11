// ============================================================
// Helper-ID API Server
// Handles outbound email (SendGrid) and Stripe webhook provisioning
// Never exposes API keys to the browser
// ============================================================

const express          = require('express');
const cors             = require('cors');
const multer           = require('multer');
const sgMail           = require('@sendgrid/mail');
const { createClient } = require('@supabase/supabase-js');
const bcrypt           = require('bcryptjs');
const crypto           = require('crypto');
const Stripe           = require('stripe');
const rateLimit        = require('express-rate-limit');
const { PDFDocument, StandardFonts, rgb, PageSizes } = require('pdf-lib');
const fs               = require('fs');
const path             = require('path');

const app  = express();
app.set('trust proxy', 1);
const PORT = process.env.PORT || 3000;

// ---- Config ----
const SENDGRID_API_KEY          = process.env.SENDGRID_API_KEY;
const FROM_EMAIL                = process.env.FROM_EMAIL || 'hello@helper-id.com';
const STRIPE_SECRET_KEY         = process.env.STRIPE_SECRET_KEY;
const STRIPE_WEBHOOK_SECRET     = process.env.STRIPE_WEBHOOK_SECRET;
const SUPABASE_URL              = process.env.SUPABASE_URL;
const SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
const SETUP_LINK_SECRET         = process.env.SETUP_LINK_SECRET;
const SITE_URL                  = process.env.SITE_URL || 'https://helper-id.com';
const CRON_SECRET               = process.env.CRON_SECRET;
const HOUSEHOLD_SEAT_CAP        = 4;

function emailLink(path, campaign) {
  const [p, hash] = path.split('#');
  return `${SITE_URL}${p}?utm_source=helper-id&utm_medium=email&utm_campaign=${campaign}${hash ? '#' + hash : ''}`;
}

function pdfName(first, last, base) {
  const name = [first, last]
    .map(n => (n || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^A-Za-z0-9]+/g, '-').replace(/^-+|-+$/g, ''))
    .filter(Boolean)
    .join('-');
  return name ? `${name}_${base}` : base;
}

// card-template.pdf ships with every field's font size set to 0 (Acrobat
// auto-fit), which renders a different size per field depending on box
// dimensions and text length. Forcing one fixed size keeps the card visually
// consistent. Color matches template.pdf's existing blue field tint.
const CARD_FIELD_APPEARANCE     = '/Helv 7 Tf 0.000 0.001 0.998 rg';

const REQUIRED_ENV_VARS = [
  'SENDGRID_API_KEY',
  'STRIPE_SECRET_KEY',
  'STRIPE_WEBHOOK_SECRET',
  'SUPABASE_URL',
  'SUPABASE_SERVICE_ROLE_KEY',
];
const missingEnvVars = REQUIRED_ENV_VARS.filter(v => !process.env[v]);
if (missingEnvVars.length > 0) {
  console.error('ERROR: Missing required environment variables:', missingEnvVars.join(', '));
  process.exit(1);
}

sgMail.setApiKey(SENDGRID_API_KEY);


const stripe   = Stripe(STRIPE_SECRET_KEY);
const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY);

// ---- Middleware ----
// Stripe webhook needs the raw body — must come BEFORE express.json()
app.use('/stripe-webhook', express.raw({ type: 'application/json' }));
app.use(express.json({ limit: '1mb' }));

// CORS — restrict to your own domain in production
const allowedOrigins = [
  'https://helper-id.com',
  'https://www.helper-id.com',
  'https://helper-id-v8uev.ondigitalocean.app',
  'http://localhost:3000',
];

app.use(cors({
  origin: (origin, callback) => {
    // Allow requests with no origin (curl, Postman) in dev
    if (!origin || allowedOrigins.includes(origin)) {
      callback(null, true);
    } else {
      callback(new Error(`CORS: origin ${origin} not allowed`));
    }
  },
}));

// ---- Security headers ----
// Applied to every response. Suppresses stack info, blocks clickjacking,
// prevents MIME sniffing, enforces HTTPS via HSTS.
app.disable('x-powered-by');

app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options',   'nosniff');
  res.setHeader('X-Frame-Options',          'DENY');
  res.setHeader('Referrer-Policy',          'no-referrer');
  res.setHeader('Permissions-Policy',       'camera=(), microphone=(), geolocation=()');
  res.setHeader('Strict-Transport-Security','max-age=31536000'); // includeSubDomains removed until SendGrid link tracking SSL is resolved via CDN
  // CSP: self + Supabase storage for headshot images.
  // Tighten script-src if inline scripts are ever removed from reader.html.
  res.setHeader('Content-Security-Policy',
    "default-src 'self'; " +
    "script-src 'self' 'unsafe-inline'; " +
    "img-src 'self' data: blob: https://*.supabase.co https://randomuser.me; " +
    "connect-src 'self' https://*.supabase.co; " +
    "style-src 'self' 'unsafe-inline'; " +
    "frame-ancestors 'none';"
  );
  next();
});

// ---- Rate limiting ----
// IP-based: 10 attempts per 15-minute window on /lookup
// Applies before any DB query so brute-force is stopped at the edge.
const lookupLimiter = rateLimit({
  windowMs:        15 * 60 * 1000,
  max:             10,
  standardHeaders: true,
  legacyHeaders:   false,
  message:         { error: 'Too many attempts. Please try again in 15 minutes.' },
});

const waitlistLimiter = rateLimit({
  windowMs:        60 * 60 * 1000,
  max:             5,
  standardHeaders: true,
  legacyHeaders:   false,
  message:         { error: 'Too many attempts. Please try again later.' },
});

// Code-based lockout (in-memory): after 10 failed PINs on a given code,
// lock that code for 15 minutes regardless of IP.
// This catches distributed brute-force across multiple IPs.
const CODE_MAX_FAILURES = 10;
const CODE_LOCKOUT_MS   = 15 * 60 * 1000;
const codeFailures      = new Map(); // code -> { count, lockedUntil }

function isCodeLocked(code) {
  const entry = codeFailures.get(code);
  if (!entry) return false;
  if (Date.now() < entry.lockedUntil) return true;
  codeFailures.delete(code); // lockout expired
  return false;
}

function recordCodeFailure(code) {
  const entry = codeFailures.get(code) || { count: 0, lockedUntil: 0 };
  entry.count++;
  if (entry.count >= CODE_MAX_FAILURES) {
    entry.lockedUntil = Date.now() + CODE_LOCKOUT_MS;
  }
  codeFailures.set(code, entry);
}

function clearCodeFailures(code) {
  codeFailures.delete(code);
}

// ---- Health check ----
app.get('/health', (req, res) => {
  res.json({ status: 'ok', service: 'helper-id-api' });
});

// ---- POST /send-email ----
// Handles three email types:
//   type: 'diy'   — DIY NFC purchase: sends profile URL + write instructions
//   type: 'pdf'   — Free PDF: sends profile HTML formatted as email
//   type: 'notify' — CODE+PIN interest: sends internal notification to you
app.post('/send-email', async (req, res) => {
  const { type, email, profileUrl, profileHtml, orderId, consent } = req.body;

  // Basic validation
  if (!type || !email) {
    return res.status(400).json({ error: 'Missing required fields: type, email' });
  }

  if (!email.includes('@')) {
    return res.status(400).json({ error: 'Invalid email address' });
  }

  let msg;

  try {
    switch (type) {

      // ---- DIY NFC: profile URL + write instructions ----
      case 'diy':
        if (!profileUrl) {
          return res.status(400).json({ error: 'Missing profileUrl for type: diy' });
        }

        msg = {
          to:      email,
          from:    { email: FROM_EMAIL, name: 'Helper-ID' },
          subject: 'Your Helper-ID Profile URL + NFC Writing Instructions',
          html: `
            <div style="font-family:Georgia,serif;max-width:600px;margin:0 auto;color:#1A1A1A;">

              <div style="background:#D0312D;padding:14px 24px;display:flex;align-items:center;justify-content:space-between;">
                <span style="color:white;font-weight:700;font-size:1.1rem;letter-spacing:-0.3px;">Helper-ID</span>
                <span style="color:rgba(255,255,255,0.8);font-size:0.8rem;">Your Emergency Tag</span>
              </div>

              <div style="padding:28px 24px;">
                <h2 style="font-size:1.4rem;margin-bottom:8px;color:#1A1A1A;">Your profile is ready.</h2>
                <p style="color:#666;margin-bottom:24px;">
                  Here's your Helper-ID profile URL. Keep this email — you'll use this URL to write your NFC tag.
                </p>

                <div style="background:#F4F4F4;border:1.5px solid #E0E0E0;border-radius:8px;padding:14px 16px;margin-bottom:24px;">
                  <div style="font-size:0.72rem;font-weight:700;letter-spacing:0.12em;text-transform:uppercase;color:#D0312D;margin-bottom:6px;">Your Profile URL</div>
                  <div style="font-family:monospace;font-size:12px;color:#444;word-break:break-all;line-height:1.5;">
                    <a href="${profileUrl}" style="color:#D0312D;">${profileUrl}</a>
                  </div>
                </div>

                <h3 style="font-size:1rem;margin-bottom:14px;border-bottom:2px solid #FDECEA;padding-bottom:8px;color:#D0312D;">
                  How to Write Your NFC Tag
                </h3>

                <ol style="padding-left:20px;color:#444;font-size:0.92rem;line-height:1.8;">
                  <li>Purchase an <strong>NTAG215 NFC tag</strong> — search "NTAG215 NFC stickers" on Amazon ($10–15 for a pack)</li>
                  <li>Download <strong>NFC Tools</strong> (free) from the Google Play Store on an Android phone</li>
                  <li>Open NFC Tools → tap <strong>Write</strong> → <strong>Add a record</strong> → <strong>URL / URI</strong></li>
                  <li>Paste your profile URL into the field</li>
                  <li>Tap <strong>Write</strong>, then hold the NTAG215 tag to the back of your phone</li>
                  <li>Test it — tap the tag again. Your emergency profile should open instantly ✅</li>
                </ol>

                <div style="background:#FDECEA;border:1px solid #FCA5A5;border-radius:8px;padding:14px 16px;margin-top:24px;font-size:0.85rem;color:#A82320;">
                  <strong>Note:</strong> NFC writing requires an Android phone. iPhones can <em>read</em> the tag but cannot write to it with NFC Tools.
                </div>

                <div style="margin-top:28px;padding-top:20px;border-top:1px solid #E0E0E0;">
                  <p style="font-size:0.85rem;color:#666;margin-bottom:8px;">
                    Want us to program the tag for you instead?
                  </p>
                  <a href="${emailLink('/#products', 'nfc-instructions')}"
                     style="background:#D0312D;color:white;padding:10px 20px;border-radius:8px;text-decoration:none;font-weight:700;font-size:0.9rem;display:inline-block;">
                    Done With You — $25
                  </a>
                </div>

                ${orderId ? `<p style="margin-top:24px;font-size:0.75rem;color:#bbb;">Order reference: ${orderId}</p>` : ''}
              </div>

              <div style="background:#1A1A1A;padding:16px 24px;text-align:center;">
                <p style="color:#999;font-size:0.75rem;margin:0;">
                  Helper-ID &nbsp;·&nbsp;
                  <a href="${emailLink('/', 'nfc-instructions')}" style="color:#ccc;">helper-id.com</a>
                  &nbsp;·&nbsp; Questions? Reply to this email.
                </p>
              </div>

            </div>
          `,
        };
        break;

      // ---- Free PDF: profile as formatted email ----
      case 'pdf':
        if (!profileHtml) {
          return res.status(400).json({ error: 'Missing profileHtml for type: pdf' });
        }

        msg = {
          to:      email,
          from:    { email: FROM_EMAIL, name: 'Helper-ID' },
          subject: 'Your Helper-ID Emergency Information',
          html: `
            <div style="font-family:Georgia,serif;max-width:600px;margin:0 auto;color:#1A1A1A;">

              <div style="background:#D0312D;padding:14px 24px;">
                <span style="color:white;font-weight:700;font-size:1.1rem;letter-spacing:-0.3px;">Helper-ID</span>
                <span style="color:rgba(255,255,255,0.8);font-size:0.8rem;margin-left:12px;">Emergency Information</span>
              </div>

              <div style="padding:24px;">
                <p style="margin-bottom:20px;color:#444;font-size:0.92rem;">
                  Your emergency information is below. Print this email or save it somewhere accessible.
                  You can also download a PDF from the Helper-ID website.
                </p>

                <div style="border:1.5px solid #E0E0E0;border-radius:10px;padding:24px;background:#fff;">
                  ${profileHtml}
                </div>

                <div style="margin-top:24px;padding:16px;background:#F4F4F4;border-radius:8px;text-align:center;">
                  <p style="font-size:0.85rem;color:#666;margin-bottom:12px;">
                    Want this on a physical NFC tag? Anyone can tap it to see your info — no app needed.
                  </p>
                  <a href="${emailLink('/#products', 'emergency-info')}"
                     style="background:#D0312D;color:white;padding:10px 20px;border-radius:8px;text-decoration:none;font-weight:700;font-size:0.9rem;display:inline-block;">
                    Get an NFC Tag →
                  </a>
                </div>
              </div>

              <div style="background:#1A1A1A;padding:16px 24px;text-align:center;">
                <p style="color:#999;font-size:0.75rem;margin:0;">
                  Helper-ID &nbsp;·&nbsp;
                  <a href="${emailLink('/', 'emergency-info')}" style="color:#ccc;">helper-id.com</a>
                </p>
              </div>

            </div>
          `,
        };
        break;

      // ---- CODE+PIN notify: internal notification to you ----
      case 'notify':
        msg = {
          to:      FROM_EMAIL, // sends to you, not the user
          from:    { email: FROM_EMAIL, name: 'Helper-ID' },
          subject: `CODE+PIN Interest: ${email}`,
          html: `
            <div style="font-family:sans-serif;max-width:480px;margin:0 auto;">
              <div style="background:#1A1A1A;padding:12px 20px;">
                <span style="color:white;font-weight:700;">Helper-ID — Internal Notification</span>
              </div>
              <div style="padding:20px;">
                <p>A new person expressed interest in the CODE+PIN hosted profile:</p>
                <p style="font-size:1.1rem;font-weight:700;color:#D0312D;">${email}</p>
                <p style="font-size:0.85rem;color:#666;">Add to your CODE+PIN waitlist.</p>
              </div>
            </div>
          `,
        };
        break;

      default:
        return res.status(400).json({ error: `Unknown email type: ${type}` });
    }

    await sgMail.send(msg);
    res.json({ success: true, type });

  } catch (err) {
    console.error('SendGrid error:', err.response?.body || err.message);
    res.status(500).json({ error: 'Email sending failed. Please try again.' });
  }
});

// ============================================================
// ---- POST /email-pdf ----
// ============================================================
// ---- POST /card-pdf ----
// ============================================================
// Session-authenticated. Fills the folded wallet card template
// with member profile data and returns it as a PDF download.
// PIN is passed from the client and never logged or stored.
// ============================================================
app.post('/card-pdf', async (req, res) => {
  const { session, profileId, pin } = req.body;
  if (!session || !profileId) return res.status(400).json({ error: 'Missing required fields' });

  let payload;
  try { payload = validateSessionToken(session); }
  catch (err) { return res.status(401).json({ error: err.message }); }

  const canAccess = await guardianCanAccess(payload.memberId, profileId);
  if (!canAccess) return res.status(403).json({ error: 'Access denied' });

  const { data: profile } = await supabase
    .from('profiles')
    .select('first_name, last_name, code, blood_type, height, weight, allergies, conditions, medications, ec1_name, ec1_phone, ec2_name, ec2_phone, date_of_birth, insurance_provider, insurance_id')
    .eq('id', profileId)
    .maybeSingle();

  if (!profile) return res.status(404).json({ error: 'Profile not found' });

  try {
    const templateBytes = fs.readFileSync(path.join(__dirname, 'card-template.pdf'));
    const pdf  = await PDFDocument.load(templateBytes);
    const form = pdf.getForm();

    const set = (fieldName, value) => {
      try { form.getTextField(fieldName).setText(value || ''); } catch (_) {}
    };

    set('first_name',         profile.first_name);
    set('last_name',          profile.last_name);
    set('code',               profile.code);
    set('pin',                pin || '');
    set('blood_type',         profile.blood_type);
    set('allergies',          profile.allergies);
    set('height',             profile.height);
    set('weight',             profile.weight);
    set('medical_conditions', profile.conditions);
    set('medications',        profile.medications);
    set('born',               bornLine(profile.date_of_birth));
    set('contact1_name',      profile.ec1_name);
    set('contact1_phone',     profile.ec1_phone);
    set('contact2_name',      profile.ec2_name);
    set('contact2_phone',     profile.ec2_phone);
    set('insurance_carrier',  profile.insurance_provider);
    set('insurance_number',   profile.insurance_id);

    form.getFields().forEach(f => f.acroField.setDefaultAppearance(CARD_FIELD_APPEARANCE));

    const courier = await pdf.embedFont(StandardFonts.Courier);
    form.updateFieldAppearances(courier);
    form.flatten();
    const pdfBytes = await pdf.save();

    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="${pdfName(profile.first_name, profile.last_name, 'helper-id-card.pdf')}"`);
    return res.send(Buffer.from(pdfBytes));
  } catch (err) {
    console.error('/card-pdf:', err.message);
    return res.status(500).json({ error: 'PDF generation failed' });
  }
});

// ============================================================
// ---- POST /card-pdf/email ----
// ============================================================
// Same as /card-pdf but emails the filled card to the member.
// ============================================================
app.post('/card-pdf/email', async (req, res) => {
  const { session, profileId, pin } = req.body;
  if (!session || !profileId) return res.status(400).json({ error: 'Missing required fields' });

  let payload;
  try { payload = validateSessionToken(session); }
  catch (err) { return res.status(401).json({ error: err.message }); }

  const canAccess = await guardianCanAccess(payload.memberId, profileId);
  if (!canAccess) return res.status(403).json({ error: 'Access denied' });

  const { data: member } = await supabase
    .from('members')
    .select('email')
    .eq('id', payload.memberId)
    .maybeSingle();

  const { data: profile } = await supabase
    .from('profiles')
    .select('first_name, last_name, code, blood_type, height, weight, allergies, conditions, medications, ec1_name, ec1_phone, ec2_name, ec2_phone, date_of_birth, insurance_provider, insurance_id')
    .eq('id', profileId)
    .maybeSingle();

  if (!profile || !member) return res.status(404).json({ error: 'Not found' });

  try {
    const templateBytes = fs.readFileSync(path.join(__dirname, 'card-template.pdf'));
    const pdf  = await PDFDocument.load(templateBytes);
    const form = pdf.getForm();

    const set = (fieldName, value) => {
      try { form.getTextField(fieldName).setText(value || ''); } catch (_) {}
    };

    set('first_name',         profile.first_name);
    set('last_name',          profile.last_name);
    set('code',               profile.code);
    set('pin',                pin || '');
    set('blood_type',         profile.blood_type);
    set('allergies',          profile.allergies);
    set('height',             profile.height);
    set('weight',             profile.weight);
    set('medical_conditions', profile.conditions);
    set('medications',        profile.medications);
    set('born',               bornLine(profile.date_of_birth));
    set('contact1_name',      profile.ec1_name);
    set('contact1_phone',     profile.ec1_phone);
    set('contact2_name',      profile.ec2_name);
    set('contact2_phone',     profile.ec2_phone);
    set('insurance_carrier',  profile.insurance_provider);
    set('insurance_number',   profile.insurance_id);

    form.getFields().forEach(f => f.acroField.setDefaultAppearance(CARD_FIELD_APPEARANCE));

    const courier = await pdf.embedFont(StandardFonts.Courier);
    form.updateFieldAppearances(courier);
    form.flatten();
    const pdfBytes = await pdf.save();

    const name = [profile.first_name, profile.last_name].filter(Boolean).join(' ');
    await sgMail.send({
      to:   member.email,
      from: { email: FROM_EMAIL, name: 'Helper-ID' },
      subject: 'Your Helper-ID Emergency Card',
      html: `<div style="font-family:Georgia,serif;max-width:600px;margin:0 auto;color:#1A1A1A;">
        <p>Hi${name ? ' ' + profile.first_name : ''},</p>
        <p>Your Helper-ID emergency card is attached. Print it, cut it out, fold it, and keep it with you.</p>
        <p>Stay safe,<br/>The Helper-ID Team</p>
      </div>`,
      attachments: [{
        content:     Buffer.from(pdfBytes).toString('base64'),
        filename:    pdfName(profile.first_name, profile.last_name, 'helper-id-card.pdf'),
        type:        'application/pdf',
        disposition: 'attachment',
      }],
    });

    return res.json({ ok: true });
  } catch (err) {
    console.error('/card-pdf/email:', err.message);
    return res.status(500).json({ error: 'Failed to send card' });
  }
});

// ============================================================
// ---- POST /profile-pdf/email ----
// ============================================================
// Session-authenticated. Fills the full emergency profile PDF
// template and emails it to the member. Mirrors /email-pdf but
// pulls data from the DB instead of accepting it from the client.
// ============================================================
app.post('/profile-pdf/email', async (req, res) => {
  const { session, profileId } = req.body;
  if (!session || !profileId) return res.status(400).json({ error: 'Missing required fields' });

  let payload;
  try { payload = validateSessionToken(session); }
  catch (err) { return res.status(401).json({ error: err.message }); }

  const canAccess = await guardianCanAccess(payload.memberId, profileId);
  if (!canAccess) return res.status(403).json({ error: 'Access denied' });

  const { data: member } = await supabase
    .from('members')
    .select('email')
    .eq('id', payload.memberId)
    .maybeSingle();

  const { data: profile } = await supabase
    .from('profiles')
    .select('first_name, last_name, blood_type, height, weight, allergies, conditions, medications, primary_physician, insurance_provider, insurance_id, insurance_group, ec1_name, ec1_phone, ec1_relationship, ec2_name, ec2_phone, ec2_relationship')
    .eq('id', profileId)
    .maybeSingle();

  if (!profile || !member) return res.status(404).json({ error: 'Not found' });

  try {
    const templateBytes = fs.readFileSync(path.join(__dirname, 'template.pdf'));
    const pdf  = await PDFDocument.load(templateBytes);
    const form = pdf.getForm();

    const set = (fieldName, value) => {
      try { form.getTextField(fieldName).setText(value || ''); } catch (_) {}
    };

    set('First Name', profile.first_name);
    set('Last name',  profile.last_name);
    set('Blood type height weight etc', vitalsLine({ bt: profile.blood_type, ht: profile.height, wt: profile.weight }));
    set('Medication animal environmental etc', profile.allergies);
    set('Medical conditions', profile.conditions);
    set('Medications',        profile.medications);

    const docParts = (profile.primary_physician || '').split(/ — | · /);
    set('Primary physician name',         docParts[0] || '');
    set('Primary physician phone number', docParts[1] || '');

    set('Insurance company name', profile.insurance_provider);
    const groupStr = [profile.insurance_id, profile.insurance_group].filter(Boolean).join(' · ');
    set('Group policy andor control number', groupStr);

    set('Full name',     profile.ec1_name);  set('Phone number',     profile.ec1_phone);  set('Relationship',     profile.ec1_relationship);
    set('Full name_2',   profile.ec2_name);  set('Phone number_2',   profile.ec2_phone);  set('Relationship_2',   profile.ec2_relationship);

    const courier = await pdf.embedFont(StandardFonts.Courier);
    form.updateFieldAppearances(courier);
    form.flatten();
    const pdfBytes = await pdf.save();

    await sgMail.send({
      to:   member.email,
      from: { email: FROM_EMAIL, name: 'Helper-ID' },
      subject: 'Your Helper-ID Emergency Profile',
      html: `
        <div style="font-family:Georgia,serif;max-width:600px;margin:0 auto;color:#1A1A1A;">
          <div style="background:#D0312D;padding:14px 24px;">
            <span style="color:white;font-weight:700;font-size:1.1rem;letter-spacing:-0.3px;">Helper-ID</span>
          </div>
          <div style="padding:28px 24px;">
            <h2 style="font-size:1.3rem;margin-bottom:8px;">Your emergency profile is attached.</h2>
            <p style="color:#666;margin-bottom:16px;line-height:1.7;">
              Your Helper-ID emergency profile is attached as a PDF. Print it, keep a copy in your wallet,
              and share it with family members or caregivers.
            </p>
            <div style="background:#FDECEA;border:1px solid #FCA5A5;border-radius:8px;padding:14px 16px;font-size:0.85rem;color:#A82320;margin-bottom:24px;">
              <strong>Tip:</strong> Store a physical copy somewhere accessible — a wallet, fridge, or go-bag.
              An inbox is the last place a first responder would look.
            </div>
          </div>
          <div style="background:#1A1A1A;padding:16px 24px;text-align:center;">
            <p style="color:#999;font-size:0.75rem;margin:0;">Helper-ID &nbsp;·&nbsp; <a href="${emailLink('/', 'profile-pdf')}" style="color:#ccc;">helper-id.com</a></p>
          </div>
        </div>`,
      attachments: [{
        content:     Buffer.from(pdfBytes).toString('base64'),
        filename:    pdfName(profile.first_name, profile.last_name, 'helper-id-emergency-profile.pdf'),
        type:        'application/pdf',
        disposition: 'attachment',
      }],
    });

    return res.json({ ok: true });
  } catch (err) {
    console.error('/profile-pdf/email:', err.message);
    return res.status(500).json({ error: 'Failed to send profile' });
  }
});

// ============================================================
// Fills the InDesign PDF template with free-form profile data
// and sends it as an attachment. Replaces the old inline-HTML
// approach from /send-email type 'pdf'.
// ============================================================
app.post('/email-pdf', async (req, res) => {
  const { email, profile, consent } = req.body;

  if (!email || !email.includes('@')) {
    return res.status(400).json({ error: 'Valid email required' });
  }
  if (!profile) {
    return res.status(400).json({ error: 'Profile data required' });
  }

  try {
    const templateBytes = fs.readFileSync(path.join(__dirname, 'template.pdf'));
    const pdf  = await PDFDocument.load(templateBytes);
    const form = pdf.getForm();

    const set = (fieldName, value) => {
      try {
        form.getTextField(fieldName).setText(value || '');
      } catch (_) { /* field not present in this template version — skip */ }
    };

    // Identity
    set('First Name', profile.fn);
    set('Last name',  profile.ln);

    set('Blood type height weight etc', vitalsLine(profile));

    // Medical
    set('Medication animal environmental etc', profile.al);
    set('Medical conditions',                  profile.cond);
    set('Medications',                         profile.med);

    // Physician — split on " — " (pdf.html format) or " · " (dashboard format)
    const docParts = (profile.doc || '').split(/ — | · /);
    set('Primary physician name',         docParts[0] || '');
    set('Primary physician phone number', docParts[1] || '');

    // Insurance
    if (profile.ins) {
      set('Insurance company name', profile.ins.prov);
      const groupStr = [profile.ins.mid, profile.ins.grp].filter(Boolean).join(' · ');
      set('Group policy andor control number', groupStr);
    }

    // Emergency contacts
    const c = profile.contacts || [];
    if (c[0]) {
      set('Full name',     c[0].n); set('Phone number',     c[0].p); set('Relationship',     c[0].r);
    }
    if (c[1]) {
      set('Full name_2',   c[1].n); set('Phone number_2',   c[1].p); set('Relationship_2',   c[1].r);
    }

    // Embed Courier so pdf-lib can render appearance streams on flatten
    const courier = await pdf.embedFont(StandardFonts.Courier);
    form.updateFieldAppearances(courier);
    form.flatten();
    const pdfBytes = await pdf.save();

    const msg = {
      to:   email,
      from: { email: FROM_EMAIL, name: 'Helper-ID' },
      subject: 'Your Helper-ID Emergency Profile',
      html: `
        <div style="font-family:Georgia,serif;max-width:600px;margin:0 auto;color:#1A1A1A;">
          <div style="background:#D0312D;padding:14px 24px;">
            <span style="color:white;font-weight:700;font-size:1.1rem;letter-spacing:-0.3px;">Helper-ID</span>
          </div>
          <div style="padding:28px 24px;">
            <h2 style="font-size:1.3rem;margin-bottom:8px;">Your emergency profile is attached.</h2>
            <p style="color:#666;margin-bottom:16px;line-height:1.7;">
              Your Helper-ID emergency profile is attached as a PDF. Print it, keep a copy in your wallet,
              and share it with family members or caregivers.
            </p>
            <div style="background:#FDECEA;border:1px solid #FCA5A5;border-radius:8px;padding:14px 16px;font-size:0.85rem;color:#A82320;margin-bottom:24px;">
              <strong>Tip:</strong> Store a physical copy somewhere accessible — a wallet, fridge, or go-bag.
              An inbox is the last place a first responder would look.
            </div>
          </div>
          <div style="background:#1A1A1A;padding:16px 24px;text-align:center;">
            <p style="color:#999;font-size:0.75rem;margin:0;">
              Helper-ID &nbsp;·&nbsp;
              <a href="${emailLink('/', 'free-pdf')}" style="color:#ccc;">helper-id.com</a>
            </p>
          </div>
        </div>
      `,
      attachments: [{
        content:     Buffer.from(pdfBytes).toString('base64'),
        filename:    pdfName(profile.fn, profile.ln, 'helper-id-emergency-profile.pdf'),
        type:        'application/pdf',
        disposition: 'attachment',
      }],
    };

    await sgMail.send(msg);

    await supabase.from('pdf_sends').insert({ email: email.toLowerCase().trim(), type: 'filled' });

    // Upsert lead if consented
    if (consent === true) {
      const nextSendAt = new Date(Date.now() + 3 * 24 * 60 * 60 * 1000).toISOString();
      await supabase.from('leads').upsert(
        { email: email.toLowerCase().trim(), consent: true, source: 'pdf',
          sequence_step: 0, next_send_at: nextSendAt, completed: false },
        { onConflict: 'email' }
      );
    }

    return res.json({ success: true });

  } catch (err) {
    console.error('/email-pdf error:', err.message);
    return res.status(500).json({ error: 'Failed to generate or send PDF.' });
  }
});

// ============================================================
// ---- POST /send-blank-pdf ----
// ============================================================
app.post('/send-blank-pdf', async (req, res) => {
  const { email } = req.body;
  if (!email || !email.includes('@')) {
    return res.status(400).json({ error: 'Valid email required' });
  }

  try {
    const pdfBytes = fs.readFileSync(path.join(__dirname, 'blank-card.pdf'));

    const msg = {
      to:   email,
      from: { email: FROM_EMAIL, name: 'Helper-ID' },
      subject: 'Your Helper-ID Blank Emergency Card',
      html: `
        <div style="font-family:Georgia,serif;max-width:600px;margin:0 auto;color:#1A1A1A;">
          <div style="background:#D0312D;padding:14px 24px;">
            <span style="color:white;font-weight:700;font-size:1.1rem;letter-spacing:-0.3px;">Helper-ID</span>
          </div>
          <div style="padding:28px 24px;">
            <h2 style="font-size:1.3rem;margin-bottom:8px;">Your blank emergency card is attached.</h2>
            <p style="color:#666;margin-bottom:16px;line-height:1.7;">
              Open the PDF in Acrobat, Preview, or any PDF reader to fill it in digitally — or print it and write it out by hand.
            </p>
            <div style="background:#FDECEA;border:1px solid #FCA5A5;border-radius:8px;padding:14px 16px;font-size:0.85rem;color:#A82320;margin-bottom:24px;">
              <strong>Tip:</strong> Store a physical copy somewhere accessible — a wallet, fridge, or go-bag.
              An inbox is the last place a first responder would look.
            </div>
            <p style="font-size:0.85rem;color:#666;line-height:1.7;margin-bottom:16px;">
              Want a pre-filled card or a tap-to-view NFC tag instead?
            </p>
            <a href="${emailLink('/pdf.html', 'blank-card')}"
               style="display:inline-block;background:#D0312D;color:white;padding:12px 24px;border-radius:8px;text-decoration:none;font-weight:700;font-size:0.95rem;">
              Fill It In Online →
            </a>
          </div>
          <div style="background:#1A1A1A;padding:16px 24px;text-align:center;">
            <p style="color:#999;font-size:0.75rem;margin:0;">
              Helper-ID &nbsp;·&nbsp;
              <a href="${emailLink('/', 'blank-card')}" style="color:#ccc;">helper-id.com</a>
            </p>
          </div>
        </div>
      `,
      attachments: [{
        content:     Buffer.from(pdfBytes).toString('base64'),
        filename:    'helper-id-blank-emergency-card.pdf',
        type:        'application/pdf',
        disposition: 'attachment',
      }],
    };

    await sgMail.send(msg);
    await supabase.from('pdf_sends').insert({ email: email.toLowerCase().trim(), type: 'blank' });
    return res.json({ success: true });

  } catch (err) {
    console.error('/send-blank-pdf error:', err.message);
    return res.status(500).json({ error: 'Failed to send PDF.' });
  }
});

// ============================================================
// ---- POST /stripe-webhook ----
// ============================================================
// Provisioning flow:
//   1. Verify Stripe signature — reject bad requests immediately
//   2. Return HTTP 200 right away — Stripe retries on non-200,
//      which would create duplicate records
//   3. Process async: generate CODE+PIN, insert member + profile,
//      send welcome email with signed setup link

// ---- Helpers ----

// CODE: 6–7 char alphanumeric, no I/O/0/1 (visual confusion)
// Collision-checked against Supabase profiles table
async function generateCode() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const len   = Math.random() < 0.5 ? 6 : 7;

  for (let attempt = 0; attempt < 10; attempt++) {
    let code = '';
    for (let i = 0; i < len; i++) {
      code += chars[Math.floor(Math.random() * chars.length)];
    }
    const { data } = await supabase
      .from('profiles')
      .select('id')
      .eq('code', code)
      .maybeSingle();
    if (!data) return code;
  }
  throw new Error('Failed to generate a unique CODE after 10 attempts');
}

// PIN: 6-digit numeric, formatted XXX-XXX for readability under stress
function generatePin() {
  const digits = Math.floor(Math.random() * 1_000_000).toString().padStart(6, '0');
  return `${digits.slice(0, 3)}-${digits.slice(3)}`;
}

// Setup link: HMAC-signed token, 48-hour expiry
// Token structure: base64url(payload).hmac_hex
// PIN is included in the payload so it can be shown on the setup screen
// without ever being stored in the database.
function generateSetupToken(memberId, pin) {
  const expiresAt = Date.now() + 48 * 60 * 60 * 1000;
  const payload   = Buffer.from(JSON.stringify({ memberId, pin, expiresAt })).toString('base64url');
  const sig       = crypto.createHmac('sha256', SETUP_LINK_SECRET).update(payload).digest('hex');
  return `${payload}.${sig}`;
}

// Validate a setup token — returns decoded payload or throws
function validateSetupToken(token) {
  const [payload, sig] = token.split('.');
  if (!payload || !sig) throw new Error('Malformed token');
  const expected = crypto.createHmac('sha256', SETUP_LINK_SECRET).update(payload).digest('hex');
  if (sig !== expected) throw new Error('Invalid signature');
  const data = JSON.parse(Buffer.from(payload, 'base64url').toString());
  if (Date.now() > data.expiresAt) throw new Error('Token expired');
  return data;
}

// Session token: HMAC-signed, 30-day expiry
// Used for member dashboard authentication (Option B — custom session)
function generateSessionToken(memberId, email) {
  const expiresAt = Date.now() + 30 * 24 * 60 * 60 * 1000;
  const payload   = Buffer.from(JSON.stringify({ memberId, email, expiresAt })).toString('base64url');
  const sig       = crypto.createHmac('sha256', SETUP_LINK_SECRET).update(payload).digest('hex');
  return `${payload}.${sig}`;
}

function validateSessionToken(token) {
  const [payload, sig] = token.split('.');
  if (!payload || !sig) throw new Error('Malformed token');
  const expected = crypto.createHmac('sha256', SETUP_LINK_SECRET).update(payload).digest('hex');
  if (sig !== expected) throw new Error('Invalid signature');
  const data = JSON.parse(Buffer.from(payload, 'base64url').toString());
  if (Date.now() > data.expiresAt) throw new Error('Session expired');
  return data;
}

// ---- Webhook handler ----

app.post('/stripe-webhook', async (req, res) => {
  // 1. Verify Stripe signature
  let event;
  try {
    event = stripe.webhooks.constructEvent(
      req.body,
      req.headers['stripe-signature'],
      STRIPE_WEBHOOK_SECRET
    );
  } catch (err) {
    console.error('Stripe signature verification failed:', err.message);
    return res.status(400).json({ error: 'Invalid signature' });
  }

  // 2. Return 200 immediately — prevents Stripe retry duplicates
  res.json({ received: true });

  // 3. Handle event types asynchronously
  try {
    if (event.type === 'checkout.session.completed') {
      await handleCheckoutCompleted(event.data.object);
    }
    // Future: handle customer.subscription.updated for plan upgrades
  } catch (err) {
    console.error('Webhook processing error:', err.message);
  }
});

async function handleCheckoutCompleted(session) {
  const plan = session.metadata?.plan;

  if (plan === 'kit') {
    await handleKitCheckout(session);
    return;
  }

  // Only provision members for the $55 hosted plan.
  // $9 and $35 purchases are handled by /send-email and store no member data.
  if (plan !== 'individual' && plan !== 'household') {
    console.log('Webhook: skipping provisioning — no hosted plan metadata on session', session.id);
    return;
  }

  const email      = session.customer_details?.email || session.customer_email;
  const customerId = session.customer;

  if (!email) {
    console.error('Webhook: no email found on session', session.id);
    return;
  }

  // Duplicate prevention — idempotency check on stripe_customer_id
  const { data: existing } = await supabase
    .from('members')
    .select('id')
    .eq('stripe_customer_id', customerId)
    .maybeSingle();

  if (existing) {
    console.log('Webhook: duplicate event — member already exists for customer', customerId);
    return;
  }

  // An existing member checking out again under a new Stripe customer ID —
  // this is a plan upgrade (individual → household), not a new signup.
  // members.email is unique, so a plain insert below would fail silently.
  const { data: existingByEmail } = await supabase
    .from('members')
    .select('id, plan, stripe_subscription_id')
    .eq('email', email)
    .maybeSingle();

  if (existingByEmail) {
    if (plan === 'household' && existingByEmail.plan !== 'household') {
      await upgradeToHousehold(existingByEmail, email, customerId, session.subscription);
    } else {
      console.log('Webhook: duplicate signup attempt for existing email', email);
    }
    return;
  }

  // Generate CODE and PIN
  const code    = await generateCode();
  const rawPin  = generatePin();
  const pinHash = await bcrypt.hash(rawPin, 10);

  // Insert member row
  const { data: member, error: memberErr } = await supabase
    .from('members')
    .insert({
      email,
      stripe_customer_id:     customerId,
      stripe_subscription_id: session.subscription || null,
      plan,
      status: 'pending',
    })
    .select('id')
    .single();

  if (memberErr) {
    console.error('Webhook: failed to insert member:', memberErr.message);
    return;
  }

  // Insert profile row (skeleton — member fills out via setup flow)
  const { error: profileErr } = await supabase
    .from('profiles')
    .insert({
      member_id:  member.id,
      code,
      pin_hash:   pinHash,
      first_name: '',   // completed in setup flow
      last_name:  '',
      access_tier: 'cp_only',
      status:     'pending',
    });

  if (profileErr) {
    console.error('Webhook: failed to insert profile:', profileErr.message);
    return;
  }

  // Generate signed setup link — PIN is embedded in the token payload
  const token    = generateSetupToken(member.id, rawPin);
  const setupUrl = `${SITE_URL}/setup.html?token=${token}`;

  // Send welcome email
  await sendWelcomeEmail({ email, code, pin: rawPin, setupUrl, plan });

  console.log(`Webhook: provisioned member ${member.id} (${plan}) — CODE: ${code}`);
}

async function sendWelcomeEmail({ email, code, pin, setupUrl, plan }) {
  const planLabel = plan === 'household' ? 'Full Membership' : 'Full Membership';

  const msg = {
    to:   email,
    from: { email: FROM_EMAIL, name: 'Helper-ID' },
    subject: 'Your Helper-ID is ready — here\'s your CODE and PIN',
    html: `
      <div style="font-family:Georgia,serif;max-width:600px;margin:0 auto;color:#1A1A1A;">

        <div style="background:#D0312D;padding:14px 24px;display:flex;align-items:center;justify-content:space-between;">
          <span style="color:white;font-weight:700;font-size:1.1rem;letter-spacing:-0.3px;">Helper-ID</span>
          <span style="color:rgba(255,255,255,0.8);font-size:0.8rem;">${planLabel}</span>
        </div>

        <div style="padding:28px 24px;">
          <h2 style="font-size:1.4rem;margin-bottom:8px;">Your Helper-ID account is ready.</h2>
          <p style="color:#666;margin-bottom:24px;">
            Write down your CODE and PIN below — these are how first responders and
            family members access your emergency profile.
          </p>

          <div style="background:#F4F4F4;border:1.5px solid #E0E0E0;border-radius:8px;padding:20px 24px;margin-bottom:24px;">
            <div style="margin-bottom:16px;">
              <div style="font-size:0.72rem;font-weight:700;letter-spacing:0.12em;text-transform:uppercase;color:#D0312D;margin-bottom:4px;">Your CODE</div>
              <div style="font-family:monospace;font-size:2rem;font-weight:700;letter-spacing:0.15em;color:#1A1A1A;">${code}</div>
            </div>
            <div>
              <div style="font-size:0.72rem;font-weight:700;letter-spacing:0.12em;text-transform:uppercase;color:#D0312D;margin-bottom:4px;">Your PIN</div>
              <div style="font-family:monospace;font-size:2rem;font-weight:700;letter-spacing:0.15em;color:#1A1A1A;">${pin}</div>
            </div>
          </div>

          <div style="background:#FDECEA;border:1px solid #FCA5A5;border-radius:8px;padding:14px 16px;margin-bottom:24px;font-size:0.85rem;color:#A82320;">
            <strong>Write these down.</strong> Store your CODE and PIN somewhere physical —
            on a card in your wallet, on your fridge, or with a trusted family member.
            Do not rely on this email as your only copy.
          </div>

          <h3 style="font-size:1rem;margin-bottom:8px;">Next: build your emergency profile</h3>
          <p style="color:#666;font-size:0.9rem;margin-bottom:16px;">
            Your setup link is active for <strong>48 hours</strong>. Click below to enter your
            emergency contacts, medical information, and photo.
          </p>

          <a href="${setupUrl}"
             style="display:inline-block;background:#D0312D;color:white;padding:12px 24px;border-radius:8px;text-decoration:none;font-weight:700;font-size:0.95rem;">
            Complete My Profile →
          </a>

          <p style="margin-top:24px;font-size:0.8rem;color:#999;">
            Link expired? Reply to this email and we'll send a new one.
          </p>
        </div>

        <div style="background:#1A1A1A;padding:16px 24px;text-align:center;">
          <p style="color:#999;font-size:0.75rem;margin:0;">
            Helper-ID &nbsp;·&nbsp;
            <a href="${emailLink('/', 'welcome')}" style="color:#ccc;">helper-id.com</a>
            &nbsp;·&nbsp; Questions? Reply to this email.
          </p>
        </div>

      </div>
    `,
  };

  try {
    await sgMail.send(msg);
  } catch (err) {
    console.error('Welcome email failed:', err.response?.body || err.message);
  }
}

// ============================================================
// ---- upgradeToHousehold(member, email, customerId, subscriptionId) ----
// ============================================================
// Called when an existing individual-plan member checks out for the
// household plan. Cancels their old subscription (avoids double-billing),
// flips their plan, and points stripe_customer_id/stripe_subscription_id
// at the new household subscription. Does not create a households row —
// that happens lazily on first dependent add (see POST /add-dependent).
async function upgradeToHousehold(member, email, customerId, subscriptionId) {
  if (member.stripe_subscription_id && member.stripe_subscription_id !== subscriptionId) {
    try {
      await stripe.subscriptions.cancel(member.stripe_subscription_id);
    } catch (err) {
      console.error('Webhook: failed to cancel prior subscription:', err.message);
    }
  }

  const { error } = await supabase
    .from('members')
    .update({
      plan: 'household',
      stripe_customer_id:     customerId,
      stripe_subscription_id: subscriptionId,
    })
    .eq('id', member.id);

  if (error) {
    console.error('Webhook: failed to upgrade member to household:', error.message);
    return;
  }

  console.log(`Webhook: upgraded member ${member.id} to household plan`);
  await sendUpgradeEmail(email);
}

async function sendUpgradeEmail(email) {
  const msg = {
    to:   email,
    from: { email: FROM_EMAIL, name: 'Helper-ID' },
    subject: 'You\'re on the Helper-ID Family plan',
    html: `
      <div style="font-family:Georgia,serif;max-width:600px;margin:0 auto;color:#1A1A1A;">
        <div style="background:#D0312D;padding:14px 24px;">
          <span style="color:white;font-weight:700;font-size:1.1rem;letter-spacing:-0.3px;">Helper-ID</span>
        </div>
        <div style="padding:28px 24px;">
          <h2 style="font-size:1.3rem;margin-bottom:8px;">You're on the Family plan.</h2>
          <p style="color:#666;margin-bottom:16px;line-height:1.7;">
            Your account has been upgraded — your CODE, PIN, and profile are unchanged.
            Log in to your dashboard to add up to 4 household members.
          </p>
          <a href="${emailLink('/dashboard.html', 'family-upgrade')}"
             style="display:inline-block;background:#D0312D;color:white;padding:12px 24px;border-radius:8px;text-decoration:none;font-weight:700;font-size:0.95rem;">
            Go to My Dashboard →
          </a>
        </div>
        <div style="background:#1A1A1A;padding:16px 24px;text-align:center;">
          <p style="color:#999;font-size:0.75rem;margin:0;">Helper-ID &nbsp;·&nbsp; <a href="${emailLink('/', 'family-upgrade')}" style="color:#ccc;">helper-id.com</a></p>
        </div>
      </div>`,
  };

  try {
    await sgMail.send(msg);
  } catch (err) {
    console.error('Upgrade email failed:', err.response?.body || err.message);
  }
}

// ============================================================
// ---- handleKitCheckout ----
// ============================================================
// Called from handleCheckoutCompleted when plan === 'kit'.
// Creates a one-time token, stores it in one_time_orders, and
// emails the buyer a link to fill.html.
// ============================================================
async function handleKitCheckout(session) {
  const email = session.customer_details?.email || session.customer_email;
  if (!email) {
    console.error('Kit webhook: no email on session', session.id);
    return;
  }

  // Idempotency — bail if we already processed this Stripe session
  const { data: existing } = await supabase
    .from('one_time_orders')
    .select('id')
    .eq('stripe_session_id', session.id)
    .maybeSingle();

  if (existing) {
    console.log('Kit webhook: duplicate event for session', session.id);
    return;
  }

  const token     = crypto.randomBytes(24).toString('hex');
  const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString();

  const { error } = await supabase
    .from('one_time_orders')
    .insert({ email: email.toLowerCase().trim(), token, stripe_session_id: session.id, expires_at: expiresAt, source: session.client_reference_id || null, amount_paid: session.amount_total });

  if (error) {
    console.error('Kit webhook: failed to insert order:', error.message);
    return;
  }

  const formUrl = `${SITE_URL}/fill.html?token=${token}`;
  try {
    await sgMail.send({
      to:   email,
      from: { email: FROM_EMAIL, name: 'Helper-ID' },
      subject: 'Your Helper-ID Emergency Kit — fill out your form',
      html: `
        <div style="font-family:Georgia,serif;max-width:600px;margin:0 auto;color:#1A1A1A;">
          <div style="background:#D0312D;padding:14px 24px;">
            <span style="color:white;font-weight:700;font-size:1.1rem;letter-spacing:-0.3px;">Helper-ID</span>
          </div>
          <div style="padding:28px 24px;">
            <h2 style="font-size:1.3rem;margin-bottom:8px;">Your payment is confirmed — you're almost done.</h2>
            <p style="color:#666;margin-bottom:24px;line-height:1.7;">
              Click the button below to fill out your emergency information. Once you submit, we'll email
              you a print-ready wallet card and full emergency profile PDF.
            </p>
            <a href="${formUrl}"
               style="display:inline-block;background:#D0312D;color:white;padding:14px 28px;border-radius:8px;text-decoration:none;font-weight:700;font-size:1rem;">
              Fill Out My Form →
            </a>
            <p style="color:#999;font-size:0.82rem;margin-top:24px;line-height:1.6;">
              This link expires in 7 days. If you need more time, visit
              <a href="${emailLink('/resend.html', 'kit-form')}" style="color:#D0312D;">${SITE_URL}/resend.html</a>
              to request a new link.
            </p>
          </div>
          <div style="background:#1A1A1A;padding:16px 24px;text-align:center;">
            <p style="color:#999;font-size:0.75rem;margin:0;">
              Helper-ID &nbsp;·&nbsp;
              <a href="${emailLink('/', 'kit-form')}" style="color:#ccc;">helper-id.com</a>
            </p>
          </div>
        </div>`,
    });
  } catch (err) {
    console.error('Kit webhook: failed to send form link email:', err.message);
  }
}

// ============================================================
// ---- POST /lookup ----
// ============================================================
// Accepts CODE + PIN, verifies credentials, returns profile.
// Also writes an access_log entry on every successful lookup.
// Used by reader.html for the CODE+PIN access path.

app.post('/lookup', lookupLimiter, async (req, res) => {
  const { code, pin } = req.body;

  if (!code || !pin) {
    return res.status(400).json({ error: 'Missing code or pin' });
  }

  const normalizedCode = code.trim().toUpperCase();

  // Reject demo codes — demo profiles are client-side only and must never hit this endpoint
  if (normalizedCode.startsWith('DEMO-') || normalizedCode === 'DEMO') {
    return res.status(404).json({ error: 'Profile not found' });
  }

  // Code-based lockout check — catches distributed brute-force across IPs
  if (isCodeLocked(normalizedCode)) {
    return res.status(429).json({ error: 'Too many failed attempts for this code. Please try again in 15 minutes.' });
  }

  // Fetch only the fields needed for authentication + access logging.
  // pin_hash and profile.id are fetched here but never returned to the client.
  const { data: profile, error } = await supabase
    .from('profiles')
    .select('id, pin_hash, code, first_name, last_name, preferred_name, date_of_birth, headshot_url, ec1_name, ec1_relationship, ec1_phone, ec2_name, ec2_relationship, ec2_phone, blood_type, height, weight, allergies, medications, conditions, primary_physician, insurance_provider, insurance_id, insurance_group, insurance_phone, advance_directives, is_minor')
    .eq('code', normalizedCode)
    .eq('status', 'active')
    .maybeSingle();

  if (error || !profile) {
    return res.status(404).json({ error: 'Profile not found' });
  }

  // Verify PIN — stored hash was generated from the XXX-XXX formatted string
  const pinValid = await bcrypt.compare(pin.trim(), profile.pin_hash);
  if (!pinValid) {
    // Log failed attempt and update code-based lockout counter
    recordCodeFailure(normalizedCode);
    await supabase.from('access_logs').insert({
      profile_id:     profile.id,
      access_method:  'cp',
      ip_address:     req.headers['x-forwarded-for'] || req.ip || null,
      failed_attempt: true,
    });
    return res.status(401).json({ error: 'Invalid PIN' });
  }

  // Successful auth — clear any accumulated failure count for this code
  clearCodeFailures(normalizedCode);

  // Write access log
  await supabase.from('access_logs').insert({
    profile_id:     profile.id,
    access_method:  'cp',
    ip_address:     req.headers['x-forwarded-for'] || req.ip || null,
    failed_attempt: false,
  });

  // Return explicit allowlist — internal fields (id, pin_hash) are never sent to the client.
  // Adding new columns to the profiles table will NOT automatically expose them here.
  const { id, pin_hash, ...responseProfile } = profile;
  return res.json({ profile: responseProfile });
});

// ============================================================
// ---- GET /nfc/:token ----
// ============================================================
// Called by reader.html when a NFC tag is tapped (?token= path).
// No auth required — the token IS the credential.
// Returns the profile directly (no PIN prompt) or a revoked status.

app.get('/nfc/:token', lookupLimiter, async (req, res) => {
  const { token } = req.params;

  if (!token) return res.status(400).json({ error: 'Missing token' });

  // Look up the token
  const { data: nfcToken, error: tokenErr } = await supabase
    .from('nfc_tokens')
    .select('id, profile_id, status')
    .eq('token', token.trim())
    .maybeSingle();

  if (tokenErr || !nfcToken) {
    return res.status(404).json({ error: 'Tag not found' });
  }

  // Revoked — return status only, no profile data
  if (nfcToken.status === 'revoked') {
    return res.status(200).json({ status: 'revoked' });
  }

  // Active — fetch profile using same field allowlist as /lookup
  const { data: profile, error: profileErr } = await supabase
    .from('profiles')
    .select('id, code, first_name, last_name, preferred_name, date_of_birth, headshot_url, ec1_name, ec1_relationship, ec1_phone, ec2_name, ec2_relationship, ec2_phone, blood_type, height, weight, allergies, medications, conditions, primary_physician, insurance_provider, insurance_id, insurance_group, insurance_phone, advance_directives, is_minor')
    .eq('id', nfcToken.profile_id)
    .eq('status', 'active')
    .maybeSingle();

  if (profileErr || !profile) {
    return res.status(404).json({ error: 'Profile not found' });
  }

  // Update last_accessed_at on the token (fire and forget — don't block response)
  supabase
    .from('nfc_tokens')
    .update({ last_accessed_at: new Date().toISOString() })
    .eq('id', nfcToken.id)
    .then(() => {})
    .catch(err => console.error('nfc last_accessed_at update failed:', err.message));

  // Write access log
  supabase.from('access_logs').insert({
    profile_id:     profile.id,
    access_method:  'nfc',
    ip_address:     req.headers['x-forwarded-for'] || req.ip || null,
    failed_attempt: false,
  }).then(() => {}).catch(err => console.error('nfc access_log insert failed:', err.message));

  // Return profile — id excluded (internal), no pin_hash (not fetched)
  const { id, ...responseProfile } = profile;
  return res.json({ status: 'active', profile: responseProfile });
});

// ============================================================
// ---- POST /validate-token ----
// ============================================================
// Validates a setup token from the welcome email.
// Returns { code, pin, email } so setup.html can show Screen 1.

app.post('/validate-token', async (req, res) => {
  const { token } = req.body;
  if (!token) return res.status(400).json({ error: 'Missing token' });

  let payload;
  try {
    payload = validateSetupToken(token);
  } catch (err) {
const expired = err.message === 'Token expired';
    return res.status(expired ? 410 : 400).json({ error: err.message, expired });
  }

  const { data: member } = await supabase
    .from('members')
    .select('id, email, status')
    .eq('id', payload.memberId)
    .maybeSingle();

  if (!member) return res.status(404).json({ error: 'Member not found' });

  const { data: profile } = await supabase
    .from('profiles')
    .select('code, status')
    .eq('member_id', member.id)
    .maybeSingle();

  if (!profile) return res.status(404).json({ error: 'Profile not found' });

  return res.json({
    memberId: member.id,
    email:    member.email,
    code:     profile.code,
    pin:      payload.pin,
    status:   member.status,
  });
});

// ============================================================
// ---- POST /resend-setup ----
// ============================================================
// Generates a new setup token and resends the welcome email.
// Called when a member's setup link has expired.

app.post('/resend-setup', async (req, res) => {
  const { email } = req.body;
  if (!email) return res.status(400).json({ error: 'Missing email' });

  const { data: member } = await supabase
    .from('members')
    .select('id, email, status')
    .eq('email', email.toLowerCase().trim())
    .eq('status', 'pending')
    .maybeSingle();

  if (!member) return res.status(404).json({ error: 'No pending account found for that email' });

  const { data: profile } = await supabase
    .from('profiles')
    .select('code, pin_hash')
    .eq('member_id', member.id)
    .maybeSingle();

  if (!profile) return res.status(404).json({ error: 'Profile not found' });

  // Generate a new PIN, update the hash, resend with new token
  const rawPin  = generatePin();
  const pinHash = await bcrypt.hash(rawPin, 10);

  await supabase.from('profiles').update({ pin_hash: pinHash }).eq('member_id', member.id);

  const token    = generateSetupToken(member.id, rawPin);
  const setupUrl = `${SITE_URL}/setup.html?token=${token}`;

  await sendWelcomeEmail({ email: member.email, code: profile.code, pin: rawPin, setupUrl, plan: 'individual' });

  return res.json({ success: true });
});

// ============================================================
// ---- POST /save-profile ----
// ============================================================
// Saves profile fields as a draft. Profile stays pending.
// Called on each step save in setup.html.

app.post('/save-profile', async (req, res) => {
  const { token, fields } = req.body;
  if (!token || !fields) return res.status(400).json({ error: 'Missing token or fields' });

  let payload;
  try {
    payload = validateSetupToken(token);
  } catch (err) {
    return res.status(400).json({ error: err.message });
  }

  const allowed = [
    'first_name', 'last_name', 'preferred_name', 'date_of_birth', 'blood_type', 'height', 'weight',
    'ec1_name', 'ec1_relationship', 'ec1_phone',
    'ec2_name', 'ec2_relationship', 'ec2_phone',
    'allergies', 'medications', 'conditions', 'primary_physician',
    'insurance_provider', 'insurance_id', 'insurance_group', 'insurance_phone',
    'advance_directives', 'headshot_url',
  ];

  const update = {};
  for (const key of allowed) {
    if (fields[key] !== undefined) update[key] = fields[key];
  }

  const { error } = await supabase
    .from('profiles')
    .update(update)
    .eq('member_id', payload.memberId);

  if (error) return res.status(500).json({ error: 'Failed to save profile' });

  return res.json({ success: true });
});

// ============================================================
// ---- POST /activate-profile ----
// ============================================================
// Flips profile and member status to active.
// Called when member confirms their profile on the review screen.

app.post('/activate-profile', async (req, res) => {
  const { token } = req.body;
  if (!token) return res.status(400).json({ error: 'Missing token' });

  let payload;
  try {
    payload = validateSetupToken(token);
  } catch (err) {
    return res.status(400).json({ error: err.message });
  }

  const { error: profileErr } = await supabase
    .from('profiles')
    .update({ status: 'active' })
    .eq('member_id', payload.memberId);

  if (profileErr) return res.status(500).json({ error: 'Failed to activate profile' });

  const { error: memberErr } = await supabase
    .from('members')
    .update({ status: 'active' })
    .eq('id', payload.memberId);

  if (memberErr) return res.status(500).json({ error: 'Failed to activate member' });

  return res.json({ success: true });
});

// ============================================================
// ---- POST /upload-photo ----
// ============================================================
// Accepts a photo file upload, stores it in Supabase Storage
// (headshots bucket), and returns the signed URL.

const upload = multer({
  storage: multer.memoryStorage(),
  limits:  { fileSize: 5 * 1024 * 1024 }, // 5MB max
  fileFilter: (req, file, cb) => {
    if (file.mimetype.startsWith('image/')) cb(null, true);
    else cb(new Error('Only image files are allowed'));
  },
});

app.post('/upload-photo', upload.single('photo'), async (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'No file provided' });

  let profileId;

  if (req.body.session && req.body.profileId) {
    // Dashboard path — session auth + guardian ownership check
    let payload;
    try { payload = validateSessionToken(req.body.session); }
    catch (err) { return res.status(401).json({ error: err.message }); }

    const canEdit = await guardianCanAccess(payload.memberId, req.body.profileId);
    if (!canEdit) return res.status(403).json({ error: 'Access denied' });

    profileId = req.body.profileId;

  } else if (req.body.token) {
    // Setup flow path — setup token auth
    let payload;
    try { payload = validateSetupToken(req.body.token); }
    catch (err) { return res.status(400).json({ error: err.message }); }

    const { data: profile } = await supabase
      .from('profiles')
      .select('id')
      .eq('member_id', payload.memberId)
      .maybeSingle();

    profileId = profile?.id || payload.memberId;

  } else {
    return res.status(400).json({ error: 'Missing authentication' });
  }

  const ext      = req.file.mimetype.split('/')[1] || 'jpg';
  const filename = `${profileId}.${ext}`;

  const { error: uploadErr } = await supabase.storage
    .from('headshots')
    .upload(filename, req.file.buffer, {
      contentType: req.file.mimetype,
      upsert: true,
    });

  if (uploadErr) {
    console.error('Photo upload error:', uploadErr.message);
    return res.status(500).json({ error: 'Upload failed' });
  }

  // Generate a signed URL valid for 10 years (photos are semi-permanent)
  const { data: signedData, error: signErr } = await supabase.storage
    .from('headshots')
    .createSignedUrl(filename, 60 * 60 * 24 * 365 * 10);

  if (signErr) return res.status(500).json({ error: 'Could not generate photo URL' });

  return res.json({ url: signedData.signedUrl });
});

// ============================================================
// ---- POST /request-login ----
// ============================================================
// Validates member email, generates a 30-day session token,
// and sends a login link via SendGrid.

app.post('/request-login', async (req, res) => {
  const { email } = req.body;
  if (!email) return res.status(400).json({ error: 'Missing email' });

  const { data: member } = await supabase
    .from('members')
    .select('id, email, status')
    .eq('email', email.toLowerCase().trim())
    .maybeSingle();

  // Always return success to prevent email enumeration
  if (!member || member.status !== 'active') {
    return res.json({ success: true });
  }

  const token    = generateSessionToken(member.id, member.email);
  const loginUrl = `${SITE_URL}/dashboard.html?session=${token}`;

  const msg = {
    to:      member.email,
    from:    { email: FROM_EMAIL, name: 'Helper-ID' },
    subject: 'Your Helper-ID login link',
    html: `
      <div style="font-family:Georgia,serif;max-width:600px;margin:0 auto;color:#1A1A1A;">
        <div style="background:#D0312D;padding:14px 24px;">
          <span style="color:white;font-weight:700;font-size:1.1rem;letter-spacing:-0.3px;">Helper-ID</span>
        </div>
        <div style="padding:28px 24px;">
          <h2 style="font-size:1.3rem;margin-bottom:8px;">Your login link</h2>
          <p style="color:#666;margin-bottom:24px;">Click below to access your Helper-ID dashboard. This link is valid for 30 days.</p>
          <a href="${loginUrl}"
             style="display:inline-block;background:#D0312D;color:white;padding:12px 24px;border-radius:8px;text-decoration:none;font-weight:700;font-size:0.95rem;">
            Open My Dashboard →
          </a>
          <p style="margin-top:24px;font-size:0.8rem;color:#999;">
            Didn't request this? Ignore this email — your account is safe.
          </p>
        </div>
        <div style="background:#1A1A1A;padding:16px 24px;text-align:center;">
          <p style="color:#999;font-size:0.75rem;margin:0;">
            Helper-ID &nbsp;·&nbsp;
            <a href="${emailLink('/', 'login-link')}" style="color:#ccc;">helper-id.com</a>
          </p>
        </div>
      </div>
    `,
  };

  try {
    await sgMail.send(msg);
  } catch (err) {
    console.error('Login email failed:', err.response?.body || err.message);
  }

  return res.json({ success: true });
});

// ============================================================
// ---- POST /member-data ----
// ============================================================
// Returns member + profile data for the authenticated member.
// If the member is a household admin, also returns all profiles
// under that household (dependent profiles they can manage).

app.post('/member-data', async (req, res) => {
  const { session } = req.body;
  if (!session) return res.status(401).json({ error: 'Missing session' });

  let payload;
  try { payload = validateSessionToken(session); }
  catch (err) { return res.status(401).json({ error: err.message }); }

  const { data: member } = await supabase
    .from('members')
    .select('id, email, plan, status, is_admin, created_at')
    .eq('id', payload.memberId)
    .maybeSingle();

  if (!member) return res.status(404).json({ error: 'Member not found' });

  // Own profiles
  const { data: ownProfiles } = await supabase
    .from('profiles')
    .select('*')
    .eq('member_id', payload.memberId);

  // Household profiles — if this member is a household admin
  const { data: household } = await supabase
    .from('households')
    .select('id, name')
    .eq('admin_member_id', payload.memberId)
    .maybeSingle();

  let householdProfiles = [];
  if (household) {
    const { data: hProfiles } = await supabase
      .from('profiles')
      .select('*')
      .eq('household_id', household.id)
      .neq('member_id', payload.memberId); // exclude own profile (already in ownProfiles)
    householdProfiles = hProfiles || [];
  }

  // Merge and deduplicate by id
  const allProfiles = [...(ownProfiles || []), ...householdProfiles];
  const seen = new Set();
  const profiles = allProfiles.filter(p => {
    if (seen.has(p.id)) return false;
    seen.add(p.id);
    return true;
  });

  const { data: logs } = await supabase
    .from('access_logs')
    .select('access_method, ip_address, accessed_at, profile_id, failed_attempt')
    .in('profile_id', profiles.map(p => p.id))
    .order('accessed_at', { ascending: false })
    .limit(10);

  const { data: tokens } = await supabase
    .from('nfc_tokens')
    .select('profile_id, token')
    .in('profile_id', profiles.map(p => p.id))
    .eq('status', 'active');

  const tokenByProfile = {};
  (tokens || []).forEach(t => { tokenByProfile[t.profile_id] = t.token; });

  const sanitized = profiles.map(({ pin_hash, ...p }) => ({
    ...p,
    nfc_token: tokenByProfile[p.id] || null,
  }));

  return res.json({
    member,
    profiles: sanitized,
    logs:     logs || [],
    household: household || null,
  });
});

// ============================================================
// ---- POST /update-profile ----
// ============================================================
// Updates profile fields for an authenticated member.

app.post('/update-profile', async (req, res) => {
  const { session, profileId, fields } = req.body;
  if (!session || !profileId || !fields) return res.status(400).json({ error: 'Missing required fields' });

  let payload;
  try { payload = validateSessionToken(session); }
  catch (err) { return res.status(401).json({ error: err.message }); }

  // Confirm access — own profile OR guardian of the profile's household
  const canEdit = await guardianCanAccess(payload.memberId, profileId);
  if (!canEdit) return res.status(403).json({ error: 'Profile not found or access denied' });

  const allowed = [
    'first_name', 'last_name', 'preferred_name', 'date_of_birth', 'blood_type', 'height', 'weight',
    'ec1_name', 'ec1_relationship', 'ec1_phone',
    'ec2_name', 'ec2_relationship', 'ec2_phone',
    'allergies', 'medications', 'conditions', 'primary_physician',
    'insurance_provider', 'insurance_id', 'insurance_group', 'insurance_phone',
    'advance_directives', 'headshot_url',
  ];

  const update = {};
  for (const key of allowed) {
    if (fields[key] !== undefined) update[key] = fields[key];
  }

  const { error } = await supabase.from('profiles').update(update).eq('id', profileId);
  if (error) return res.status(500).json({ error: 'Update failed' });

  return res.json({ success: true });
});

// ============================================================
// ---- POST /regenerate-pin ----
// ============================================================
// Generates a new PIN for a profile, updates the hash.
// Returns the raw PIN once — member must write it down.

app.post('/regenerate-pin', async (req, res) => {
  const { session, profileId } = req.body;
  if (!session || !profileId) return res.status(400).json({ error: 'Missing required fields' });

  let payload;
  try { payload = validateSessionToken(session); }
  catch (err) { return res.status(401).json({ error: err.message }); }

  const canEdit = await guardianCanAccess(payload.memberId, profileId);
  if (!canEdit) return res.status(403).json({ error: 'Profile not found or access denied' });

  const rawPin  = generatePin();
  const pinHash = await bcrypt.hash(rawPin, 10);

  const { error } = await supabase.from('profiles').update({ pin_hash: pinHash }).eq('id', profileId);
  if (error) return res.status(500).json({ error: 'PIN regeneration failed' });

  return res.json({ pin: rawPin });
});

// ============================================================
// ---- POST /add-dependent ----
// ============================================================
// Session-authenticated. Creates a dependent profile under the
// requesting member's household, creating the household row on
// first use. Household-plan members only — see issue #77.

app.post('/add-dependent', async (req, res) => {
  const { session, firstName, lastName, isMinor } = req.body;
  if (!session || !firstName || !lastName) return res.status(400).json({ error: 'Missing required fields' });

  let payload;
  try { payload = validateSessionToken(session); }
  catch (err) { return res.status(401).json({ error: err.message }); }

  const { data: member } = await supabase
    .from('members')
    .select('id, plan')
    .eq('id', payload.memberId)
    .maybeSingle();

  if (!member) return res.status(404).json({ error: 'Member not found' });
  if (member.plan !== 'household') return res.status(403).json({ error: 'Household plan required' });

  let { data: household } = await supabase
    .from('households')
    .select('id, name')
    .eq('admin_member_id', member.id)
    .maybeSingle();

  if (!household) {
    const { data: ownProfile } = await supabase
      .from('profiles')
      .select('last_name')
      .eq('member_id', member.id)
      .maybeSingle();

    const { data: newHousehold, error: householdErr } = await supabase
      .from('households')
      .insert({ admin_member_id: member.id, name: `${ownProfile?.last_name || 'My'} Household` })
      .select('id, name')
      .single();

    if (householdErr) {
      console.error('/add-dependent: failed to create household:', householdErr.message);
      return res.status(500).json({ error: 'Failed to create household' });
    }
    household = newHousehold;
  }

  const { count: seatCount } = await supabase
    .from('profiles')
    .select('id', { count: 'exact', head: true })
    .or(`member_id.eq.${member.id},household_id.eq.${household.id}`);

  if (seatCount >= HOUSEHOLD_SEAT_CAP) {
    return res.status(409).json({ error: 'Household is full' });
  }

  const code    = await generateCode();
  const rawPin  = generatePin();
  const pinHash = await bcrypt.hash(rawPin, 10);

  const { data: profile, error: profileErr } = await supabase
    .from('profiles')
    .insert({
      member_id:    null,
      household_id: household.id,
      code,
      pin_hash:     pinHash,
      first_name:   firstName,
      last_name:    lastName,
      is_minor:     !!isMinor,
      access_tier:  'cp_only',
      status:       'active',
    })
    .select('id, first_name, last_name, code, is_minor, member_id, household_id')
    .single();

  if (profileErr) {
    console.error('/add-dependent: failed to create profile:', profileErr.message);
    return res.status(500).json({ error: 'Failed to create dependent profile' });
  }

  return res.json({ profile, household });
});

// ============================================================
// ---- Helper: guardianCanAccess(memberId, profileId) ----
// ============================================================
// Returns true if:
//   (a) the profile belongs directly to this member, OR
//   (b) this member is the admin of the household the profile is in

async function guardianCanAccess(memberId, profileId) {
  const { data: profile } = await supabase
    .from('profiles')
    .select('id, member_id, household_id')
    .eq('id', profileId)
    .maybeSingle();

  if (!profile) return false;
  if (profile.member_id === memberId) return true;

  if (profile.household_id) {
    const { data: household } = await supabase
      .from('households')
      .select('id')
      .eq('id', profile.household_id)
      .eq('admin_member_id', memberId)
      .maybeSingle();
    if (household) return true;
  }

  return false;
}

// ============================================================
// ---- POST /admin/create-household ----
// ============================================================
// Creates a household record and sets the admin member.
// Call this once per household, then use /admin/link-household
// to attach profiles to it.
//
// Body: { adminMemberId, name }
// Returns: { householdId }

app.post('/admin/create-household', async (req, res) => {
  const secret = req.headers['x-admin-secret'];
  if (!ADMIN_SECRET || secret !== ADMIN_SECRET) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  const { adminMemberId, name } = req.body;
  if (!adminMemberId || !name) return res.status(400).json({ error: 'Missing adminMemberId or name' });

  // Verify member exists
  const { data: member } = await supabase
    .from('members')
    .select('id')
    .eq('id', adminMemberId)
    .maybeSingle();

  if (!member) return res.status(404).json({ error: 'Member not found' });

  const { data: household, error } = await supabase
    .from('households')
    .insert({ admin_member_id: adminMemberId, name })
    .select('id')
    .single();

  if (error) {
    console.error('/admin/create-household error:', error.message);
    return res.status(500).json({ error: 'Failed to create household' });
  }

  // Update admin member's plan to household
  await supabase.from('members').update({ plan: 'household' }).eq('id', adminMemberId);

  console.log(`/admin/create-household: created "${name}" — id: ${household.id}`);
  return res.json({ householdId: household.id });
});

// ============================================================
// ---- POST /admin/link-household ----
// ============================================================
// Links one or more profiles to a household.
// Safe to call multiple times — just updates household_id.
//
// Body: { householdId, profileIds: [uuid, uuid, ...] }
// Returns: { updated: N }

app.post('/admin/link-household', async (req, res) => {
  const secret = req.headers['x-admin-secret'];
  if (!ADMIN_SECRET || secret !== ADMIN_SECRET) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  const { householdId, profileIds } = req.body;
  if (!householdId || !Array.isArray(profileIds) || !profileIds.length) {
    return res.status(400).json({ error: 'Missing householdId or profileIds' });
  }

  // Verify household exists
  const { data: household } = await supabase
    .from('households')
    .select('id')
    .eq('id', householdId)
    .maybeSingle();

  if (!household) return res.status(404).json({ error: 'Household not found' });

  const { error, count } = await supabase
    .from('profiles')
    .update({ household_id: householdId })
    .in('id', profileIds);

  if (error) {
    console.error('/admin/link-household error:', error.message);
    return res.status(500).json({ error: 'Failed to link profiles' });
  }

  console.log(`/admin/link-household: linked ${profileIds.length} profile(s) to household ${householdId}`);
  return res.json({ updated: profileIds.length });
});

// ============================================================
// ---- POST /admin/provision ----
// ============================================================
// Manually provisions a member + profile without a Stripe webhook.
// Used for: Bubble member migration, demo/test profiles, comped accounts.
//
// Protected by x-admin-secret header (must match ADMIN_SECRET env var).
//
// Body:
//   email       {string}  required
//   code        {string}  optional — uses provided CODE (Bubble migration) or generates one
//   pin         {string}  optional — hashes provided PIN or generates one
//   profile     {object}  optional — pre-populates profile fields, sets status: active
//   skipEmail   {boolean} optional — if true, no email is sent (demo/test profiles)
//   plan        {string}  optional — defaults to 'individual'
//
// Returns: { memberId, profileId, code, pin }
// The raw pin is returned once for record-keeping. Never log it.

const ADMIN_SECRET = process.env.ADMIN_SECRET;

app.post('/admin/provision', async (req, res) => {
  // Auth check
  const secret = req.headers['x-admin-secret'];
  if (!ADMIN_SECRET || secret !== ADMIN_SECRET) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  const { email, code: providedCode, pin: providedPin, profile = {}, skipEmail = false, plan = 'individual' } = req.body;
  if (!email) return res.status(400).json({ error: 'Missing email' });

  // Duplicate check by email
  const { data: existing } = await supabase
    .from('members')
    .select('id')
    .eq('email', email.toLowerCase().trim())
    .maybeSingle();

  if (existing) {
    return res.status(409).json({ error: `Member already exists for ${email}` });
  }

  // CODE — use provided or generate
  let code;
  if (providedCode) {
    // Verify uniqueness
    const { data: taken } = await supabase
      .from('profiles')
      .select('id')
      .eq('code', providedCode.toUpperCase().trim())
      .maybeSingle();
    if (taken) return res.status(409).json({ error: `CODE ${providedCode} is already in use` });
    code = providedCode.toUpperCase().trim();
  } else {
    code = await generateCode();
  }

  // PIN — use provided or generate
  const rawPin  = providedPin ? String(providedPin).trim() : generatePin();
  const pinHash = await bcrypt.hash(rawPin, 10);

  // Profile data provided → provision as active immediately
  const hasProfileData = Object.keys(profile).length > 0;
  const memberStatus   = hasProfileData ? 'active'  : 'pending';
  const profileStatus  = hasProfileData ? 'active'  : 'pending';

  // Insert member
  const { data: member, error: memberErr } = await supabase
    .from('members')
    .insert({
      email:  email.toLowerCase().trim(),
      plan,
      status: memberStatus,
    })
    .select('id')
    .single();

  if (memberErr) {
    console.error('/admin/provision: member insert failed:', memberErr.message);
    return res.status(500).json({ error: 'Failed to create member' });
  }

  // Insert profile — merge provided data with required fields
  const profileRow = {
    member_id:   member.id,
    code,
    pin_hash:    pinHash,
    access_tier: 'cp_only',
    status:      profileStatus,
    first_name:  profile.first_name  || '',
    last_name:   profile.last_name   || '',
    ...(profile.preferred_name    && { preferred_name:    profile.preferred_name    }),
    ...(profile.date_of_birth     && { date_of_birth:     profile.date_of_birth     }),
    ...(profile.blood_type        && { blood_type:        profile.blood_type        }),
    ...(profile.ec1_name          && { ec1_name:          profile.ec1_name          }),
    ...(profile.ec1_relationship  && { ec1_relationship:  profile.ec1_relationship  }),
    ...(profile.ec1_phone         && { ec1_phone:         profile.ec1_phone         }),
    ...(profile.ec2_name          && { ec2_name:          profile.ec2_name          }),
    ...(profile.ec2_relationship  && { ec2_relationship:  profile.ec2_relationship  }),
    ...(profile.ec2_phone         && { ec2_phone:         profile.ec2_phone         }),
    ...(profile.allergies         && { allergies:         profile.allergies         }),
    ...(profile.medications       && { medications:       profile.medications       }),
    ...(profile.conditions        && { conditions:        profile.conditions        }),
    ...(profile.primary_physician && { primary_physician: profile.primary_physician }),
    ...(profile.advance_directives && { advance_directives: profile.advance_directives }),
  };

  const { data: newProfile, error: profileErr } = await supabase
    .from('profiles')
    .insert(profileRow)
    .select('id')
    .single();

  if (profileErr) {
    console.error('/admin/provision: profile insert failed:', profileErr.message);
    // Clean up the member row to avoid orphans
    await supabase.from('members').delete().eq('id', member.id);
    return res.status(500).json({ error: 'Failed to create profile' });
  }

  console.log(`/admin/provision: provisioned ${email} — CODE: ${code} — status: ${memberStatus}`);

  // Email
  if (!skipEmail) {
    if (hasProfileData) {
      // Migration path — member already knows their CODE+PIN
      // Send a dashboard login link so they can review and update their profile
      const token    = generateSessionToken(member.id, email.toLowerCase().trim());
      const loginUrl = `${SITE_URL}/dashboard.html?session=${token}`;
      const msg = {
        to:      email,
        from:    { email: FROM_EMAIL, name: 'Helper-ID' },
        subject: 'Your Helper-ID profile is ready',
        html: `
          <div style="font-family:Georgia,serif;max-width:600px;margin:0 auto;color:#1A1A1A;">
            <div style="background:#D0312D;padding:14px 24px;">
              <span style="color:white;font-weight:700;font-size:1.1rem;letter-spacing:-0.3px;">Helper-ID</span>
            </div>
            <div style="padding:28px 24px;">
              <h2 style="font-size:1.3rem;margin-bottom:8px;">Your profile has been moved over.</h2>
              <p style="color:#666;margin-bottom:16px;">
                Your Helper-ID profile is live on our new platform. Your CODE and PIN are unchanged —
                first responders can still access your profile the same way.
              </p>
              <div style="background:#F4F4F4;border:1.5px solid #E0E0E0;border-radius:8px;padding:16px 20px;margin-bottom:24px;">
                <div style="margin-bottom:12px;">
                  <div style="font-size:0.72rem;font-weight:700;letter-spacing:0.12em;text-transform:uppercase;color:#D0312D;margin-bottom:4px;">Your CODE</div>
                  <div style="font-family:monospace;font-size:1.8rem;font-weight:700;letter-spacing:0.15em;">${code}</div>
                </div>
                <div>
                  <div style="font-size:0.72rem;font-weight:700;letter-spacing:0.12em;text-transform:uppercase;color:#D0312D;margin-bottom:4px;">Your PIN</div>
                  <div style="font-family:monospace;font-size:1.8rem;font-weight:700;letter-spacing:0.15em;">${rawPin}</div>
                </div>
              </div>
              <p style="color:#666;font-size:0.9rem;margin-bottom:16px;">
                Click below to open your dashboard — review your profile, update any information, and see who has accessed it.
              </p>
              <a href="${loginUrl}"
                 style="display:inline-block;background:#D0312D;color:white;padding:12px 24px;border-radius:8px;text-decoration:none;font-weight:700;font-size:0.95rem;">
                Open My Dashboard →
              </a>
              <p style="margin-top:24px;font-size:0.8rem;color:#999;">
                This login link is valid for 30 days. Questions? Reply to this email.
              </p>
            </div>
            <div style="background:#1A1A1A;padding:16px 24px;text-align:center;">
              <p style="color:#999;font-size:0.75rem;margin:0;">
                Helper-ID &nbsp;·&nbsp;
                <a href="${emailLink('/', 'profile-ready')}" style="color:#ccc;">helper-id.com</a>
              </p>
            </div>
          </div>
        `,
      };
      try { await sgMail.send(msg); }
      catch (err) { console.error('Migration email failed:', err.response?.body || err.message); }
    } else {
      // Fresh provision — send standard setup email
      const token    = generateSetupToken(member.id, rawPin);
      const setupUrl = `${SITE_URL}/setup.html?token=${token}`;
      await sendWelcomeEmail({ email, code, pin: rawPin, setupUrl, plan });
    }
  }

  return res.json({ memberId: member.id, profileId: newProfile.id, code, pin: rawPin });
});

// ============================================================
// ---- POST /nfc/revoke ----
// ============================================================
// Member-authenticated. Member can only revoke tokens belonging
// to their own profiles. Idempotent — revoking an already-revoked
// token returns success.

app.post('/nfc/revoke', async (req, res) => {
  const { session, token } = req.body;
  if (!session || !token) return res.status(400).json({ error: 'Missing session or token' });

  let payload;
  try { payload = validateSessionToken(session); }
  catch (err) { return res.status(401).json({ error: err.message }); }

  // Look up token + verify it belongs to this member via profile ownership
  const { data: nfcToken, error: tokenErr } = await supabase
    .from('nfc_tokens')
    .select('id, status, profile_id')
    .eq('token', token.trim())
    .maybeSingle();

  if (tokenErr || !nfcToken) return res.status(404).json({ error: 'Token not found' });

  // Confirm the profile belongs to the requesting member
  const { data: profile } = await supabase
    .from('profiles')
    .select('id, member_id')
    .eq('id', nfcToken.profile_id)
    .eq('member_id', payload.memberId)
    .maybeSingle();

  if (!profile) return res.status(403).json({ error: 'Access denied' });

  // Already revoked — idempotent success
  if (nfcToken.status === 'revoked') return res.json({ success: true });

  // Revoke it
  const { error: revokeErr } = await supabase
    .from('nfc_tokens')
    .update({ status: 'revoked', revoked_at: new Date().toISOString() })
    .eq('id', nfcToken.id);

  if (revokeErr) return res.status(500).json({ error: 'Revocation failed' });

  return res.json({ success: true });
});

// ============================================================
// ---- ADMIN ROUTES ----
// ============================================================
// All admin routes require a valid session token for a member
// with is_admin = true. Auth is checked via requireAdmin middleware.

async function requireAdmin(req, res, next) {
  const { session } = req.body;
  if (!session) return res.status(401).json({ error: 'Missing session' });

  let payload;
  try { payload = validateSessionToken(session); }
  catch (err) { return res.status(401).json({ error: err.message }); }

  const { data: member } = await supabase
    .from('members')
    .select('id, email, is_admin')
    .eq('id', payload.memberId)
    .maybeSingle();

  if (!member || !member.is_admin) {
    return res.status(403).json({ error: 'Access denied' });
  }

  req.adminMember = member;
  next();
}

// ---- POST /admin/nfc/provision ----
// Generates a token for a profile and returns the NFC-ready URL.
// Admin only. A profile can have multiple tokens (one per physical tag).
app.post('/admin/nfc/provision', requireAdmin, async (req, res) => {
  const { profileId, label } = req.body;
  if (!profileId) return res.status(400).json({ error: 'Missing profileId' });

  // Verify profile exists
  const { data: profile } = await supabase
    .from('profiles')
    .select('id')
    .eq('id', profileId)
    .maybeSingle();

  if (!profile) return res.status(404).json({ error: 'Profile not found' });

  // Generate unique 12-char alphanumeric token
  let token;
  let attempts = 0;
  while (attempts < 10) {
    const raw = crypto.randomBytes(9).toString('base64url').slice(0, 12).toUpperCase();
    const { data: existing } = await supabase
      .from('nfc_tokens')
      .select('id')
      .eq('token', raw)
      .maybeSingle();
    if (!existing) { token = raw; break; }
    attempts++;
  }

  if (!token) return res.status(500).json({ error: 'Failed to generate unique token' });

  const { error: insertErr } = await supabase
    .from('nfc_tokens')
    .insert({
      profile_id: profileId,
      token,
      label:  label || null,
      status: 'active',
    });

  if (insertErr) {
    console.error('/admin/nfc/provision insert failed:', insertErr.message);
    return res.status(500).json({ error: 'Failed to provision token' });
  }

  const url = `https://helper-id.com/reader.html?token=${token}`;
  console.log(`/admin/nfc/provision: token ${token} provisioned for profile ${profileId}`);
  return res.json({ token, url, label: label || null });
});

// ---- POST /admin/stats ----
// Platform overview: member counts, profile counts, lookup activity, revenue breakdown.
app.post('/admin/stats', requireAdmin, async (req, res) => {
  const [
    { count: totalMembers },
    { count: activeMembers },
    { count: pendingMembers },
    { count: activeProfiles },
    { count: lookups7d },
    { count: lookups30d },
    { count: failedAttempts7d },
    { count: pdfSends7d },
    { count: pdfSends30d },
    { count: kitOrdersTotal },
    { count: kitOrders30d },
  ] = await Promise.all([
    supabase.from('members').select('*', { count: 'exact', head: true }),
    supabase.from('members').select('*', { count: 'exact', head: true }).eq('status', 'active'),
    supabase.from('members').select('*', { count: 'exact', head: true }).eq('status', 'pending'),
    supabase.from('profiles').select('*', { count: 'exact', head: true }).eq('status', 'active'),
    supabase.from('access_logs').select('*', { count: 'exact', head: true })
      .eq('failed_attempt', false)
      .gte('accessed_at', new Date(Date.now() - 7  * 86400000).toISOString()),
    supabase.from('access_logs').select('*', { count: 'exact', head: true })
      .eq('failed_attempt', false)
      .gte('accessed_at', new Date(Date.now() - 30 * 86400000).toISOString()),
    supabase.from('access_logs').select('*', { count: 'exact', head: true })
      .eq('failed_attempt', true)
      .gte('accessed_at', new Date(Date.now() - 7  * 86400000).toISOString()),
    supabase.from('pdf_sends').select('*', { count: 'exact', head: true })
      .gte('sent_at', new Date(Date.now() - 7  * 86400000).toISOString()),
    supabase.from('pdf_sends').select('*', { count: 'exact', head: true })
      .gte('sent_at', new Date(Date.now() - 30 * 86400000).toISOString()),
    supabase.from('one_time_orders').select('*', { count: 'exact', head: true }),
    supabase.from('one_time_orders').select('*', { count: 'exact', head: true })
      .gte('created_at', new Date(Date.now() - 30 * 86400000).toISOString()),
  ]);

  return res.json({
    members:   { total: totalMembers, active: activeMembers, pending: pendingMembers },
    profiles:  { active: activeProfiles },
    lookups:   { last7d: lookups7d, last30d: lookups30d },
    security:  { failedAttempts7d },
    pdfSends:  { last7d: pdfSends7d, last30d: pdfSends30d },
    kitOrders: { total: kitOrdersTotal, last30d: kitOrders30d },
  });
});

// ---- POST /admin/pdf-sends ----
app.post('/admin/pdf-sends', requireAdmin, async (req, res) => {
  const { data } = await supabase
    .from('pdf_sends')
    .select('id, email, type, sent_at')
    .order('sent_at', { ascending: false })
    .limit(100);
  return res.json({ sends: data || [] });
});

// ---- POST /admin/waitlist ----
app.post('/admin/waitlist', requireAdmin, async (req, res) => {
  const { data } = await supabase
    .from('membership_waitlist')
    .select('id, email, plan, source, created_at')
    .order('created_at', { ascending: false })
    .limit(500);
  return res.json({ signups: data || [] });
});

// ---- POST /admin/kit-orders ----
app.post('/admin/kit-orders', requireAdmin, async (req, res) => {
  const { data } = await supabase
    .from('one_time_orders')
    .select('id, email, used, membership_interest, source, amount_paid, expires_at, created_at')
    .order('created_at', { ascending: false })
    .limit(100);
  return res.json({ orders: data || [] });
});

// ---- POST /admin/kit-orders/reopen ----
// Customers can't resubmit a kit form; Shelton reopens it when they report a mistake.
app.post('/admin/kit-orders/reopen', requireAdmin, async (req, res) => {
  const { orderId } = req.body;
  if (!orderId) return res.status(400).json({ error: 'Missing orderId' });

  const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString();
  const { data: order } = await supabase
    .from('one_time_orders')
    .update({ used: false, expires_at: expiresAt })
    .eq('id', orderId)
    .select('email, token')
    .maybeSingle();
  if (!order) return res.status(404).json({ error: 'Order not found' });

  const formUrl = `${SITE_URL}/fill.html?token=${order.token}`;
  try {
    await sgMail.send({
      to:   order.email,
      from: { email: FROM_EMAIL, name: 'Helper-ID' },
      subject: 'Your Helper-ID form is open again',
      html: `
        <div style="font-family:Georgia,serif;max-width:600px;margin:0 auto;color:#1A1A1A;">
          <div style="background:#D0312D;padding:14px 24px;">
            <span style="color:white;font-weight:700;font-size:1.1rem;letter-spacing:-0.3px;">Helper-ID</span>
          </div>
          <div style="padding:28px 24px;">
            <h2 style="font-size:1.3rem;margin-bottom:8px;">Your form is open again.</h2>
            <p style="color:#666;margin-bottom:24px;line-height:1.7;">
              Fill it out again with your corrections and submit. We'll email you a fresh set of PDFs.
              This link works for 7 days.
            </p>
            <a href="${formUrl}"
               style="display:inline-block;background:#D0312D;color:white;padding:14px 28px;border-radius:8px;text-decoration:none;font-weight:700;font-size:1rem;">
              Fill Out My Form →
            </a>
          </div>
          <div style="background:#1A1A1A;padding:16px 24px;text-align:center;">
            <p style="color:#999;font-size:0.75rem;margin:0;">
              Helper-ID &nbsp;·&nbsp;
              <a href="${emailLink('/', 'form-reopened')}" style="color:#ccc;">helper-id.com</a>
            </p>
          </div>
        </div>`,
    });
  } catch (err) {
    console.error('/admin/kit-orders/reopen email failed:', err.message);
    return res.status(502).json({ error: 'Form reopened, but the email failed to send' });
  }

  return res.json({ ok: true });
});

// ---- POST /admin/members ----
// Full member list with profile status and flags.
app.post('/admin/members', requireAdmin, async (req, res) => {
  const { data: members } = await supabase
    .from('members')
    .select('id, email, plan, status, is_admin, created_at')
    .order('created_at', { ascending: false });

  const { data: profiles } = await supabase
    .from('profiles')
    .select('member_id, first_name, last_name, code, status, headshot_url');

  const profileMap = {};
  (profiles || []).forEach(p => { profileMap[p.member_id] = p; });

  const result = (members || []).map(m => ({
    ...m,
    profile:         profileMap[m.id] || null,
    hasHeadshot:     !!(profileMap[m.id]?.headshot_url),
    isTempEmail:     m.email.startsWith('shelton+'),
    profileStatus:   profileMap[m.id]?.status || 'none',
  }));

  return res.json({ members: result });
});

// ---- POST /admin/update-email ----
// Update a member's email address.
// Sends a confirmation + magic login link to individual members and household guardians.
// Skips email for household dependents (they have no independent login).
app.post('/admin/update-email', requireAdmin, async (req, res) => {
  const { memberId, newEmail } = req.body;
  if (!memberId || !newEmail) return res.status(400).json({ error: 'Missing memberId or newEmail' });

  const cleanEmail = newEmail.toLowerCase().trim();

  const { error } = await supabase
    .from('members')
    .update({ email: cleanEmail })
    .eq('id', memberId);

  if (error) return res.status(500).json({ error: 'Update failed' });

  // Determine if this member has an active login (individual or household guardian).
  // Dependents are linked to a household but are NOT the admin_member_id — skip email for them.
  const { data: guardianHousehold } = await supabase
    .from('households')
    .select('id')
    .eq('admin_member_id', memberId)
    .maybeSingle();

  let isDependent = false;
  if (!guardianHousehold) {
    const { data: profile } = await supabase
      .from('profiles')
      .select('household_id')
      .eq('member_id', memberId)
      .maybeSingle();
    isDependent = !!(profile?.household_id);
  }

  if (!isDependent) {
    const token    = generateSessionToken(memberId, cleanEmail);
    const loginUrl = `${SITE_URL}/dashboard.html?session=${token}`;
    await sgMail.send({
      to:      cleanEmail,
      from:    { email: FROM_EMAIL, name: 'Helper-ID' },
      subject: 'Your Helper-ID account email has been updated',
      html: `
        <div style="font-family:Georgia,serif;max-width:600px;margin:0 auto;color:#1A1A1A;">
          <div style="background:#D0312D;padding:14px 24px;">
            <span style="color:white;font-weight:700;font-size:1.1rem;letter-spacing:-0.3px;">Helper-ID</span>
          </div>
          <div style="padding:28px 24px;">
            <h2 style="font-size:1.3rem;margin-bottom:8px;">Your email address has been updated.</h2>
            <p style="color:#666;margin-bottom:24px;">
              Your Helper-ID account is now associated with this email address.
              Use the link below to access your dashboard.
            </p>
            <a href="${loginUrl}"
               style="display:inline-block;background:#D0312D;color:white;padding:12px 24px;border-radius:8px;text-decoration:none;font-weight:700;font-size:0.95rem;">
              Open My Dashboard →
            </a>
            <p style="margin-top:24px;font-size:0.8rem;color:#999;">
              Didn't expect this change? Reply to this email and we'll help.
            </p>
          </div>
          <div style="background:#1A1A1A;padding:16px 24px;text-align:center;">
            <p style="color:#999;font-size:0.75rem;margin:0;">
              Helper-ID &nbsp;·&nbsp;
              <a href="${emailLink('/', 'email-updated')}" style="color:#ccc;">helper-id.com</a>
            </p>
          </div>
        </div>`,
    });
    return res.json({ success: true, emailSent: true });
  }

  return res.json({ success: true, emailSent: false });
});

// ---- POST /admin/resend-setup ----
// Resend setup link to a pending member.
app.post('/admin/resend-setup', requireAdmin, async (req, res) => {
  const { memberId } = req.body;
  if (!memberId) return res.status(400).json({ error: 'Missing memberId' });

  const { data: member } = await supabase
    .from('members')
    .select('id, email, status')
    .eq('id', memberId)
    .maybeSingle();

  if (!member) return res.status(404).json({ error: 'Member not found' });

  const { data: profile } = await supabase
    .from('profiles')
    .select('code, pin_hash')
    .eq('member_id', memberId)
    .maybeSingle();

  if (!profile) return res.status(404).json({ error: 'Profile not found' });

  const token    = generateSetupToken(member.id, '000-000'); // placeholder — member sets PIN on setup
  const setupUrl = `${SITE_URL}/setup.html?token=${token}`;

  await sendWelcomeEmail({ email: member.email, code: profile.code, pin: '—', setupUrl, plan: 'individual' });
  return res.json({ success: true });
});

// ---- POST /admin/logs ----
// Recent access logs across all profiles.
app.post('/admin/logs', requireAdmin, async (req, res) => {
  const { data: logs } = await supabase
    .from('access_logs')
    .select('id, profile_id, access_method, ip_address, failed_attempt, accessed_at')
    .order('accessed_at', { ascending: false })
    .limit(50);

  // Enrich with profile name
  const profileIds = [...new Set((logs || []).map(l => l.profile_id))];
  const { data: profiles } = await supabase
    .from('profiles')
    .select('id, first_name, last_name, code')
    .in('id', profileIds);

  const profileMap = {};
  (profiles || []).forEach(p => { profileMap[p.id] = p; });

  const enriched = (logs || []).map(l => ({
    ...l,
    profile: profileMap[l.profile_id] || null,
  }));

  return res.json({ logs: enriched });
});

// ============================================================
// ---- Drip email templates (EMAIL-04) ----
// Returns { subject, html } for each step in the 3-email sequence.
// Called by /cron/drip (EMAIL-03).
// ============================================================

function getDripEmail(step) {
  const header = `
    <div style="background:#D0312D;padding:14px 24px;display:flex;align-items:center;justify-content:space-between;">
      <span style="color:white;font-weight:700;font-size:1.1rem;letter-spacing:-0.3px;">Helper-ID</span>
      <span style="color:rgba(255,255,255,0.8);font-size:0.8rem;">Your Emergency Profile</span>
    </div>`;

  const footer = `
    <div style="background:#1A1A1A;padding:16px 24px;text-align:center;">
      <p style="color:#999;font-size:0.75rem;margin:0;">
        Helper-ID &nbsp;·&nbsp;
        <a href="${emailLink('/', `drip-${step}`)}" style="color:#ccc;">helper-id.com</a>
        &nbsp;·&nbsp; Questions? Reply to this email.
      </p>
      <p style="color:#666;font-size:0.7rem;margin:8px 0 0;">
        You're receiving this because you opted in when you created your free PDF.
      </p>
    </div>`;

  const wrap = (body) =>
    `<div style="font-family:Georgia,serif;max-width:600px;margin:0 auto;color:#1A1A1A;">${header}<div style="padding:28px 24px;">${body}</div>${footer}</div>`;

  if (step === 1) {
    return {
      subject: 'Did you put your Helper-ID PDF somewhere useful?',
      html: wrap(`
        <h2 style="font-size:1.3rem;margin-bottom:8px;color:#1A1A1A;">Quick check-in on your profile.</h2>
        <p style="color:#444;line-height:1.7;margin-bottom:16px;">
          You filled out your Helper-ID profile — that's the important part. But if your PDF is still only
          sitting in your inbox, it can't do much in an actual emergency.
        </p>
        <p style="color:#444;line-height:1.7;margin-bottom:16px;">
          Take two minutes and put it somewhere it can actually help:
        </p>
        <ul style="color:#444;font-size:0.95rem;line-height:2;padding-left:20px;margin-bottom:20px;">
          <li><strong>Print it</strong> and tape it inside a kitchen cabinet or on the fridge</li>
          <li><strong>Screenshot it</strong> and save it to your phone's camera roll</li>
          <li><strong>Share it</strong> to a family group chat so others have a copy too</li>
        </ul>
        <div style="background:#F4F4F4;border-left:4px solid #D0312D;padding:14px 18px;border-radius:0 8px 8px 0;margin-bottom:20px;">
          <p style="margin:0;font-size:0.9rem;color:#444;line-height:1.6;">
            First responders look for physical information — in a wallet, on a fridge, in a bag.
            An inbox is the last place they'd check.
          </p>
        </div>
        <p style="color:#666;font-size:0.9rem;line-height:1.6;">
          That's the whole tip. One step and your profile is actually working for you.
        </p>
      `),
    };
  }

  if (step === 2) {
    return {
      subject: 'Who else knows your Helper-ID exists?',
      html: wrap(`
        <h2 style="font-size:1.3rem;margin-bottom:8px;color:#1A1A1A;">One more step to make it count.</h2>
        <p style="color:#444;line-height:1.7;margin-bottom:16px;">
          Here's something most people don't think about: first responders aren't always the first
          ones on the scene. A family member, a neighbor, a coworker — someone who knows you —
          might be the first person who needs your information.
        </p>
        <p style="color:#444;line-height:1.7;margin-bottom:16px;">
          Take 30 seconds and share your profile with one person you trust:
        </p>
        <ul style="color:#444;font-size:0.95rem;line-height:2;padding-left:20px;margin-bottom:20px;">
          <li>Text them the link or a photo of your printed copy</li>
          <li>Tell them where your physical copy lives</li>
          <li>Let them know your emergency contacts by name</li>
        </ul>
        <div style="background:#F4F4F4;border-left:4px solid #D0312D;padding:14px 18px;border-radius:0 8px 8px 0;margin-bottom:20px;">
          <p style="margin:0;font-size:0.9rem;color:#444;line-height:1.6;">
            Preparedness isn't just about having the information — it's about making sure
            the right people know where to find it.
          </p>
        </div>
        <p style="color:#666;font-size:0.9rem;line-height:1.6;">
          The more people who know it exists, the more useful it is.
        </p>
      `),
    };
  }

  if (step === 3) {
    return {
      subject: 'The one thing your Helper-ID PDF can\'t do',
      html: wrap(`
        <h2 style="font-size:1.3rem;margin-bottom:8px;color:#1A1A1A;">Your PDF is a snapshot in time.</h2>
        <p style="color:#444;line-height:1.7;margin-bottom:16px;">
          It captures exactly what you entered on the day you made it. That's genuinely useful —
          but it has one real limitation.
        </p>
        <p style="color:#444;line-height:1.7;margin-bottom:16px;">
          What happens when your medications change? Or you get a new doctor? Or your
          emergency contact moves? Your PDF doesn't update itself. Every change means
          reprinting and redistributing.
        </p>
        <div style="background:#FDECEA;border:1px solid #FCA5A5;border-radius:8px;padding:16px 18px;margin-bottom:20px;">
          <p style="margin:0 0 6px;font-size:0.85rem;font-weight:700;color:#A82320;text-transform:uppercase;letter-spacing:0.08em;">What a Helper-ID tag does differently</p>
          <p style="margin:0;font-size:0.9rem;color:#444;line-height:1.7;">
            A Helper-ID NFC tag links to a <em>live</em> profile. Anyone who taps it with
            their phone always sees your current information — no printing, no re-sending,
            no outdated copies floating around.
          </p>
        </div>
        <p style="color:#444;line-height:1.7;margin-bottom:24px;">
          Memberships are opening soon. Get on the list and we'll email you the moment they're ready.
        </p>
        <a href="${emailLink('/membership.html#pricing', 'drip-3-waitlist')}"
           style="display:inline-block;background:#D0312D;color:white;padding:12px 24px;border-radius:8px;text-decoration:none;font-weight:700;font-size:0.95rem;">
          Get on the Membership List →
        </a>
        <p style="margin-top:20px;font-size:0.8rem;color:#999;line-height:1.6;">
          No pressure — your free profile stays yours either way. This is the last email
          we'll send unless you reach out.
        </p>
      `),
    };
  }

  return null;
}

// ============================================================
// ---- POST /cron/drip ----
// Called on a schedule (Render cron job) to fire drip emails.
// Protected by x-cron-secret header matching CRON_SECRET env var.
//
// Schedule: step 0→1 after 3 days (set at /email-pdf upsert)
//           step 1→2 after 7 more days
//           step 2→3 after 11 more days
//           step 3  → mark completed, no further emails
// ============================================================
app.post('/cron/drip', async (req, res) => {
  if (!CRON_SECRET || req.headers['x-cron-secret'] !== CRON_SECRET) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  try {
    const now = new Date().toISOString();
    const { data: leads, error } = await supabase
      .from('leads')
      .select('id, email, sequence_step')
      .eq('consent', true)
      .eq('completed', false)
      .lt('sequence_step', 3)
      .lte('next_send_at', now);

    if (error) throw error;
    if (!leads || leads.length === 0) {
      return res.json({ processed: 0, leads: [] });
    }

    const results = [];
    for (const lead of leads) {
      const nextStep = lead.sequence_step + 1;
      const template = getDripEmail(nextStep);
      if (!template) continue;

      try {
        await sgMail.send({
          to:      lead.email,
          from:    { email: FROM_EMAIL, name: 'Helper-ID' },
          subject: template.subject,
          html:    template.html,
        });

        const isLast    = nextStep >= 3;
        const daysUntilNext = nextStep === 1 ? 7 : 11;
        const nextSendAt = isLast
          ? null
          : new Date(Date.now() + daysUntilNext * 24 * 60 * 60 * 1000).toISOString();

        await supabase
          .from('leads')
          .update({ sequence_step: nextStep, next_send_at: nextSendAt, completed: isLast })
          .eq('id', lead.id);

        results.push({ email: lead.email, step: nextStep, ok: true });
      } catch (sendErr) {
        console.error('drip send error:', lead.email, sendErr.message);
        results.push({ email: lead.email, step: nextStep, ok: false, error: sendErr.message });
      }
    }

    return res.json({ processed: results.length, leads: results });

  } catch (err) {
    console.error('/cron/drip error:', err.message);
    return res.status(500).json({ error: 'Drip job failed.' });
  }
});

// ============================================================
// ---- generateSharePdf(profile) ----
// ============================================================
// Produces a portrait Letter PDF with all profile fields laid out
// for phone viewing and sharing. No AcroForm template — drawn
// programmatically with pdf-lib so layout is fully controlled.
// ============================================================
// Parsed from the string, not new Date(), so a UTC midnight date can't slip back a month.
function bornLine(dob) {
  const [y, m] = (dob || '').split('-').map(Number);
  if (!y || !m) return '';
  return ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'][m - 1] + ' ' + y;
}

function vitalsLine(profile) {
  return [
    profile.bt && `Blood type: ${profile.bt}`,
    profile.ht && `Height: ${profile.ht}`,
    profile.wt && `Weight: ${profile.wt}`,
  ].filter(Boolean).join(' · ');
}

async function generateSharePdf(profile) {
  const RED       = rgb(0.816, 0.192, 0.176);
  const BLACK     = rgb(0.102, 0.102, 0.102);
  const GRAY      = rgb(0.4,   0.4,   0.4);
  const LIGHT     = rgb(0.96,  0.96,  0.96);
  const WHITE     = rgb(1,     1,     1);
  const PAGE_W    = PageSizes.Letter[0];  // 612
  const PAGE_H    = PageSizes.Letter[1];  // 792
  const MARGIN    = 48;
  const COL_W     = PAGE_W - MARGIN * 2;  // 516

  const pdfDoc = await PDFDocument.create();
  const page   = pdfDoc.addPage([PAGE_W, PAGE_H]);

  const bold  = await pdfDoc.embedFont(StandardFonts.HelveticaBold);
  const reg   = await pdfDoc.embedFont(StandardFonts.Helvetica);

  // Word-wrap helper
  function wrap(text, font, size, maxW) {
    const words = (text || '').split(' ');
    const lines = [];
    let cur = '';
    for (const w of words) {
      const test = cur ? `${cur} ${w}` : w;
      if (font.widthOfTextAtSize(test, size) <= maxW) { cur = test; }
      else { if (cur) lines.push(cur); cur = w; }
    }
    if (cur) lines.push(cur);
    return lines.length ? lines : [''];
  }

  let y = PAGE_H;

  // ── Red header bar ──
  page.drawRectangle({ x: 0, y: PAGE_H - 44, width: PAGE_W, height: 44, color: RED });
  page.drawText('HELPER-ID', { x: MARGIN, y: PAGE_H - 28, font: bold, size: 11, color: WHITE });
  page.drawText('EMERGENCY INFORMATION', { x: MARGIN + 84, y: PAGE_H - 28, font: reg, size: 9, color: rgb(1, 0.78, 0.78) });
  y = PAGE_H - 44;

  // ── Name block ──
  y -= 28;
  const fullName = [profile.fn, profile.ln].filter(Boolean).join(' ') || 'No name provided';
  page.drawText(fullName, { x: MARGIN, y, font: bold, size: 22, color: BLACK });
  y -= 18;

  const vitals = [];
  if (profile.dob) {
    const dob   = new Date(profile.dob);
    const today = new Date();
    let age = today.getFullYear() - dob.getFullYear();
    const m = today.getMonth() - dob.getMonth();
    if (m < 0 || (m === 0 && today.getDate() < dob.getDate())) age--;
    if (age > 0) vitals.push(`Age ${age}`);
  }
  if (profile.bt) vitals.push(`Blood Type: ${profile.bt}`);
  if (profile.ht) vitals.push(`Height: ${profile.ht}`);
  if (profile.wt) vitals.push(`Weight: ${profile.wt}`);
  if (vitals.length) {
    page.drawText(vitals.join('   ·   '), { x: MARGIN, y, font: reg, size: 10, color: GRAY });
    y -= 14;
  }

  y -= 10;
  page.drawLine({ start: { x: MARGIN, y }, end: { x: PAGE_W - MARGIN, y }, thickness: 1, color: rgb(0.88, 0.88, 0.88) });

  // ── Section helper ──
  function drawSection(label, lines) {
    if (!lines.length) return;
    y -= 18;
    // Label pill background
    const lw = bold.widthOfTextAtSize(label, 7.5) + 12;
    page.drawRectangle({ x: MARGIN, y: y - 3, width: lw, height: 14, color: RED, borderRadius: 3 });
    page.drawText(label, { x: MARGIN + 6, y, font: bold, size: 7.5, color: WHITE });
    y -= 16;
    for (const line of lines) {
      if (y < 80) break;
      page.drawText(line.value || '', { x: MARGIN + (line.indent || 0), y, font: line.bold ? bold : reg, size: line.size || 10, color: line.color || BLACK });
      y -= (line.gap || 14);
    }
    y -= 4;
    page.drawLine({ start: { x: MARGIN, y }, end: { x: PAGE_W - MARGIN, y }, thickness: 0.5, color: rgb(0.91, 0.91, 0.91) });
  }

  // ── Emergency Contacts ──
  const contacts = profile.contacts || [];
  if (contacts.length) {
    const contactLines = [];
    contacts.forEach((c, i) => {
      if (!c.n && !c.p) return;
      const label = c.r ? `${c.n} (${c.r})` : c.n;
      contactLines.push({ value: label || '', bold: true, size: 10 });
      if (c.p) contactLines.push({ value: c.p, indent: 0, size: 10, color: GRAY, gap: 16 });
    });
    if (contactLines.length) drawSection('EMERGENCY CONTACTS', contactLines);
  }

  // ── Medical ──
  const medLines = [];
  if (profile.al)   { medLines.push({ value: 'Allergies', bold: true, size: 9, color: GRAY, gap: 12 }); wrap(profile.al, reg, 10, COL_W).forEach(l => medLines.push({ value: l, size: 10 })); medLines.push({ value: '', gap: 6 }); }
  if (profile.cond) { medLines.push({ value: 'Conditions', bold: true, size: 9, color: GRAY, gap: 12 }); wrap(profile.cond, reg, 10, COL_W).forEach(l => medLines.push({ value: l, size: 10 })); medLines.push({ value: '', gap: 6 }); }
  if (profile.med)  { medLines.push({ value: 'Medications', bold: true, size: 9, color: GRAY, gap: 12 }); wrap(profile.med, reg, 10, COL_W).forEach(l => medLines.push({ value: l, size: 10 })); }
  if (medLines.length) drawSection('MEDICAL', medLines);

  // ── Physician ──
  if (profile.doc) {
    const docParts = profile.doc.split(/ — | · /);
    const docLines = [{ value: docParts[0], bold: true, size: 10 }];
    if (docParts[1]) docLines.push({ value: docParts[1], size: 10, color: GRAY });
    drawSection('PRIMARY PHYSICIAN', docLines);
  }

  // ── Insurance ──
  if (profile.ins?.prov || profile.ins?.mid) {
    const insLines = [];
    if (profile.ins.prov) insLines.push({ value: profile.ins.prov, bold: true, size: 10 });
    if (profile.ins.mid)  insLines.push({ value: `Member ID: ${profile.ins.mid}`, size: 10, color: GRAY });
    if (profile.ins.grp)  insLines.push({ value: `Group: ${profile.ins.grp}`, size: 10, color: GRAY });
    if (profile.ins.ph)   insLines.push({ value: `Phone: ${profile.ins.ph}`, size: 10, color: GRAY });
    drawSection('INSURANCE', insLines);
  }

  // ── Notes ──
  if (profile.notes) {
    const noteLines = wrap(profile.notes, reg, 10, COL_W).map(l => ({ value: l, size: 10 }));
    drawSection('NOTES', noteLines);
  }

  // ── Footer ──
  page.drawRectangle({ x: 0, y: 0, width: PAGE_W, height: 36, color: BLACK });
  page.drawText('helper-id.com', { x: PAGE_W / 2 - bold.widthOfTextAtSize('helper-id.com', 9) / 2, y: 13, font: bold, size: 9, color: rgb(0.6, 0.6, 0.6) });

  return pdfDoc.save();
}

// ============================================================
// ---- Kit PDF Product (issue #82) ----
// ============================================================

// GET /kit-token-status — called by fill.html on load to validate token
app.get('/kit-token-status', async (req, res) => {
  const { token } = req.query;
  if (!token) return res.status(400).json({ error: 'Missing token' });

  const { data } = await supabase
    .from('one_time_orders')
    .select('used, expires_at')
    .eq('token', token)
    .maybeSingle();

  if (!data)     return res.json({ valid: false, reason: 'not_found' });
  if (data.used) return res.json({ valid: false, reason: 'used' });
  if (new Date(data.expires_at) < new Date()) return res.json({ valid: false, reason: 'expired' });
  return res.json({ valid: true });
});

// POST /one-time-submit — validate token, generate both PDFs, email bundle, mark used
app.post('/one-time-submit', async (req, res) => {
  const { token, profile, membershipInterest } = req.body;
  if (!token || !profile) return res.status(400).json({ error: 'Missing required fields' });

  const { data: order } = await supabase
    .from('one_time_orders')
    .select('id, email, used, expires_at')
    .eq('token', token)
    .maybeSingle();

  if (!order)    return res.status(404).json({ error: 'Invalid link. Please check your email for the correct link.' });
  if (order.used) return res.status(409).json({ error: 'This form has already been submitted. Check your email for your PDFs.' });
  if (new Date(order.expires_at) < new Date()) return res.status(410).json({ error: 'This link has expired. Visit /resend.html to get a new one.' });

  try {
    // Wallet card PDF
    const cardTemplateBytes = fs.readFileSync(path.join(__dirname, 'card-template.pdf'));
    const cardPdf  = await PDFDocument.load(cardTemplateBytes);
    const cardForm = cardPdf.getForm();
    const setCard  = (n, v) => { try { cardForm.getTextField(n).setText(v || ''); } catch (_) {} };

    setCard('first_name',         profile.fn);
    setCard('last_name',          profile.ln);
    setCard('blood_type',         profile.bt);
    setCard('allergies',          profile.al);
    setCard('medical_conditions', profile.cond);
    setCard('medications',        profile.med);
    setCard('born',               bornLine(profile.dob));
    setCard('height',             profile.ht);
    setCard('weight',             profile.wt);
    setCard('contact1_name',      profile.contacts?.[0]?.n);
    setCard('contact1_phone',     profile.contacts?.[0]?.p);
    setCard('contact2_name',      profile.contacts?.[1]?.n);
    setCard('contact2_phone',     profile.contacts?.[1]?.p);
    setCard('insurance_carrier',  profile.ins?.prov);
    setCard('insurance_number',   profile.ins?.mid);

    cardForm.getFields().forEach(f => f.acroField.setDefaultAppearance(CARD_FIELD_APPEARANCE));
    const cardCourier = await cardPdf.embedFont(StandardFonts.Courier);
    cardForm.updateFieldAppearances(cardCourier);
    cardForm.flatten();
    const cardBytes = await cardPdf.save();

    // Full profile PDF
    const profileTemplateBytes = fs.readFileSync(path.join(__dirname, 'template.pdf'));
    const profilePdf  = await PDFDocument.load(profileTemplateBytes);
    const profileForm = profilePdf.getForm();
    const setProf     = (n, v) => { try { profileForm.getTextField(n).setText(v || ''); } catch (_) {} };

    setProf('First Name', profile.fn);
    setProf('Last name',  profile.ln);
    setProf('Blood type height weight etc', vitalsLine(profile));
    setProf('Medication animal environmental etc', profile.al);
    setProf('Medical conditions', profile.cond);
    setProf('Medications',        profile.med);

    const docParts = (profile.doc || '').split(/ — | · /);
    setProf('Primary physician name',         docParts[0] || '');
    setProf('Primary physician phone number', docParts[1] || '');

    if (profile.ins) {
      setProf('Insurance company name', profile.ins.prov);
      const groupStr = [profile.ins.mid, profile.ins.grp].filter(Boolean).join(' · ');
      setProf('Group policy andor control number', groupStr);
    }

    const c = profile.contacts || [];
    if (c[0]) { setProf('Full name', c[0].n); setProf('Phone number', c[0].p); setProf('Relationship', c[0].r); }
    if (c[1]) { setProf('Full name_2', c[1].n); setProf('Phone number_2', c[1].p); setProf('Relationship_2', c[1].r); }

    const profCourier = await profilePdf.embedFont(StandardFonts.Courier);
    profileForm.updateFieldAppearances(profCourier);
    profileForm.flatten();
    const profBytes = await profilePdf.save();

    // Share sheet PDF
    const shareBytes = await generateSharePdf(profile);

    // Mark token used before sending — prevents double-send on retry
    await supabase.from('one_time_orders').update({ used: true, membership_interest: membershipInterest === true }).eq('id', order.id);

    await sgMail.send({
      to:   order.email,
      from: { email: FROM_EMAIL, name: 'Helper-ID' },
      subject: 'Your Helper-ID Emergency Kit',
      html: `
        <div style="font-family:Georgia,serif;max-width:600px;margin:0 auto;color:#1A1A1A;">
          <div style="background:#D0312D;padding:14px 24px;">
            <span style="color:white;font-weight:700;font-size:1.1rem;letter-spacing:-0.3px;">Helper-ID</span>
          </div>
          <div style="padding:28px 24px;">
            <h2 style="font-size:1.3rem;margin-bottom:8px;">Your emergency kit is attached.</h2>
            <p style="color:#666;margin-bottom:16px;line-height:1.7;">
              Three files are attached: your folded wallet card, your full emergency profile sheet,
              and a phone-friendly share sheet. Print the first two. Save the share sheet to your
              phone for quick reference when filling out medical or emergency contact forms.
            </p>
            <div style="background:#FDECEA;border:1px solid #FCA5A5;border-radius:8px;padding:14px 16px;font-size:0.85rem;color:#A82320;margin-bottom:24px;">
              <strong>Tip:</strong> Store a physical copy somewhere accessible — a wallet, fridge, or go-bag.
              An inbox is the last place a first responder would look.
            </div>
            <p style="color:#666;margin-bottom:16px;line-height:1.7;">
              <strong style="color:#1A1A1A;">Share it with your helpers.</strong> Forward this email to the people
              who'd get the call: family, a neighbor, a close friend. If you filled this out for a parent,
              send it to them and to everyone around them.
            </p>
          </div>
          <div style="background:#1A1A1A;padding:16px 24px;text-align:center;">
            <p style="color:#999;font-size:0.75rem;margin:0;">
              Helper-ID &nbsp;·&nbsp;
              <a href="${emailLink('/', 'kit-delivered')}" style="color:#ccc;">helper-id.com</a>
            </p>
          </div>
        </div>`,
      attachments: [
        {
          content:     Buffer.from(cardBytes).toString('base64'),
          filename:    pdfName(profile.fn, profile.ln, 'helper-id-wallet-card.pdf'),
          type:        'application/pdf',
          disposition: 'attachment',
        },
        {
          content:     Buffer.from(profBytes).toString('base64'),
          filename:    pdfName(profile.fn, profile.ln, 'helper-id-emergency-profile.pdf'),
          type:        'application/pdf',
          disposition: 'attachment',
        },
        {
          content:     Buffer.from(shareBytes).toString('base64'),
          filename:    pdfName(profile.fn, profile.ln, 'helper-id-share.pdf'),
          type:        'application/pdf',
          disposition: 'attachment',
        },
      ],
    });

    return res.json({ ok: true });
  } catch (err) {
    console.error('/one-time-submit:', err.message);
    return res.status(500).json({ error: 'Failed to generate PDFs. Please try again.' });
  }
});

// POST /waitlist — public signup for paused memberships
app.post('/waitlist', waitlistLimiter, async (req, res) => {
  const { email, plan, source } = req.body;
  if (!email || !email.includes('@')) return res.status(400).json({ error: 'Please enter a valid email address.' });
  if (!['individual', 'family'].includes(plan)) return res.status(400).json({ error: 'Invalid plan.' });

  const { error } = await supabase.from('membership_waitlist').upsert(
    { email: email.toLowerCase().trim(), plan, source: typeof source === 'string' ? source.slice(0, 64) : null },
    { onConflict: 'email' }
  );
  if (error) {
    console.error('/waitlist:', error.message);
    return res.status(500).json({ error: 'Something went wrong. Please try again.' });
  }
  return res.json({ ok: true });
});

// POST /resend-token — buyer requests a new form link by email
app.post('/resend-token', async (req, res) => {
  const { email } = req.body;
  if (!email || !email.includes('@')) return res.status(400).json({ error: 'Valid email required' });

  const { data: order } = await supabase
    .from('one_time_orders')
    .select('id, token, used, expires_at, created_at')
    .eq('email', email.toLowerCase().trim())
    .eq('used', false)
    .order('created_at', { ascending: false })
    .limit(1)
    .maybeSingle();

  // Always return success — prevents email enumeration
  if (!order) return res.json({ ok: true });

  // Don't resend for orders older than 30 days
  const thirtyDaysAgo = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
  if (new Date(order.created_at) < thirtyDaysAgo) return res.json({ ok: true });

  const newExpiry = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString();
  await supabase.from('one_time_orders').update({ expires_at: newExpiry }).eq('id', order.id);

  const formUrl = `${SITE_URL}/fill.html?token=${order.token}`;
  try {
    await sgMail.send({
      to:   email,
      from: { email: FROM_EMAIL, name: 'Helper-ID' },
      subject: 'Your Helper-ID form link',
      html: `
        <div style="font-family:Georgia,serif;max-width:600px;margin:0 auto;color:#1A1A1A;">
          <div style="background:#D0312D;padding:14px 24px;">
            <span style="color:white;font-weight:700;font-size:1.1rem;letter-spacing:-0.3px;">Helper-ID</span>
          </div>
          <div style="padding:28px 24px;">
            <h2 style="font-size:1.3rem;margin-bottom:8px;">Here's your form link.</h2>
            <p style="color:#666;margin-bottom:24px;line-height:1.7;">
              Your link has been extended 7 days from today.
            </p>
            <a href="${formUrl}"
               style="display:inline-block;background:#D0312D;color:white;padding:14px 28px;border-radius:8px;text-decoration:none;font-weight:700;font-size:1rem;">
              Fill Out My Form →
            </a>
          </div>
          <div style="background:#1A1A1A;padding:16px 24px;text-align:center;">
            <p style="color:#999;font-size:0.75rem;margin:0;">
              Helper-ID &nbsp;·&nbsp;
              <a href="${emailLink('/', 'form-link-resend')}" style="color:#ccc;">helper-id.com</a>
            </p>
          </div>
        </div>`,
    });
  } catch (err) {
    console.error('/resend-token email failed:', err.message);
  }

  return res.json({ ok: true });
});

// ============================================================
// ---- NFC Tag System (NFC-10) ----
// ============================================================

// Format: HID-[6 alphanumeric uppercase], no I/O/0/1
function generateTagId() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let id = 'HID-';
  for (let i = 0; i < 6; i++) {
    id += chars[Math.floor(Math.random() * chars.length)];
  }
  return id;
}

// Shared token provisioning for a profile — creates one nfc_token if none exists.
// Returns the token string or null on failure.
async function ensureNfcToken(profileId) {
  const { data: existing } = await supabase
    .from('nfc_tokens')
    .select('token')
    .eq('profile_id', profileId)
    .eq('status', 'active')
    .maybeSingle();

  if (existing) return existing.token;

  let token;
  for (let attempt = 0; attempt < 10; attempt++) {
    const raw = crypto.randomBytes(9).toString('base64url').slice(0, 12).toUpperCase();
    const { data: taken } = await supabase
      .from('nfc_tokens').select('id').eq('token', raw).maybeSingle();
    if (!taken) { token = raw; break; }
  }
  if (!token) return null;

  const { error } = await supabase
    .from('nfc_tokens')
    .insert({ profile_id: profileId, token, status: 'active', label: 'pre-programmed tag' });

  return error ? null : token;
}

// ---- POST /tag-resolve ----
// Called by t.html to resolve a tag_id to its current state.
// Returns JSON — t.html handles client-side navigation.
app.post('/tag-resolve', lookupLimiter, async (req, res) => {
  const { tagId } = req.body;
  if (!tagId) return res.status(400).json({ error: 'Missing tagId' });

  const norm = tagId.toUpperCase().trim();

  const { data: tag } = await supabase
    .from('nfc_tags')
    .select('id, tag_id, member_id, status')
    .eq('tag_id', norm)
    .maybeSingle();

  if (!tag) return res.json({ status: 'not_found' });
  if (tag.status === 'pending') return res.json({ status: 'pending', tagId: norm });
  if (tag.status === 'revoked') return res.json({ status: 'revoked' });

  const { data: profile } = await supabase
    .from('profiles')
    .select('id')
    .eq('member_id', tag.member_id)
    .eq('status', 'active')
    .maybeSingle();

  if (!profile) return res.json({ status: 'profile_inactive' });

  const token = await ensureNfcToken(profile.id);
  if (!token) return res.status(500).json({ error: 'Could not resolve tag' });

  supabase.from('access_logs').insert({
    profile_id:    profile.id,
    access_method: 'nfc',
    ip_address:    req.headers['x-forwarded-for'] || req.ip || null,
    failed_attempt: false,
  }).then(() => {}).catch(err => console.error('tag access_log failed:', err.message));

  return res.json({ status: 'active', token });
});

// ---- POST /tag/activate ----
// Validate CODE+PIN, link a pending tag to the member's account.
app.post('/tag/activate', lookupLimiter, async (req, res) => {
  const { tagId, code, pin } = req.body;
  if (!tagId || !code || !pin) return res.status(400).json({ error: 'Missing tagId, code, or pin' });

  const tagNorm  = tagId.toUpperCase().trim();
  const codeNorm = code.trim().toUpperCase();

  const { data: tag } = await supabase
    .from('nfc_tags')
    .select('id, member_id, status')
    .eq('tag_id', tagNorm)
    .maybeSingle();

  if (!tag) return res.status(404).json({ error: 'Tag not found' });
  if (tag.status === 'revoked') return res.status(400).json({ error: 'This tag has been deactivated' });

  if (isCodeLocked(codeNorm)) {
    return res.status(429).json({ error: 'Too many failed attempts. Please try again in 15 minutes.' });
  }

  const { data: profile } = await supabase
    .from('profiles')
    .select('id, pin_hash, member_id')
    .eq('code', codeNorm)
    .eq('status', 'active')
    .maybeSingle();

  if (!profile) {
    recordCodeFailure(codeNorm);
    return res.status(401).json({ error: 'Invalid code or PIN' });
  }

  const pinValid = await bcrypt.compare(pin.trim(), profile.pin_hash);
  if (!pinValid) {
    recordCodeFailure(codeNorm);
    await supabase.from('access_logs').insert({
      profile_id:    profile.id,
      access_method: 'cp',
      ip_address:    req.headers['x-forwarded-for'] || req.ip || null,
      failed_attempt: true,
    });
    return res.status(401).json({ error: 'Invalid code or PIN' });
  }

  clearCodeFailures(codeNorm);

  if (tag.status === 'active' && tag.member_id === profile.member_id) {
    return res.json({ success: true, tagId: tagNorm });
  }

  const { error: updateErr } = await supabase
    .from('nfc_tags')
    .update({ member_id: profile.member_id, status: 'active', activated_at: new Date().toISOString() })
    .eq('id', tag.id);

  if (updateErr) {
    console.error('/tag/activate update failed:', updateErr.message);
    return res.status(500).json({ error: 'Activation failed' });
  }

  await ensureNfcToken(profile.id);

  console.log(`/tag/activate: ${tagNorm} linked to member ${profile.member_id}`);
  return res.json({ success: true, tagId: tagNorm });
});

// ---- POST /tag/mine ----
// Returns nfc_tags linked to the authenticated member.
app.post('/tag/mine', async (req, res) => {
  const { session } = req.body;
  if (!session) return res.status(401).json({ error: 'Missing session' });

  let payload;
  try { payload = validateSessionToken(session); }
  catch (err) { return res.status(401).json({ error: err.message }); }

  const { data: tags } = await supabase
    .from('nfc_tags')
    .select('id, tag_id, status, activated_at, revoked_at')
    .eq('member_id', payload.memberId)
    .order('activated_at', { ascending: false });

  return res.json({ tags: tags || [] });
});

// ---- POST /tag/deactivate ----
// Member revokes one of their own tags.
app.post('/tag/deactivate', async (req, res) => {
  const { session, tagId } = req.body;
  if (!session || !tagId) return res.status(400).json({ error: 'Missing session or tagId' });

  let payload;
  try { payload = validateSessionToken(session); }
  catch (err) { return res.status(401).json({ error: err.message }); }

  const { data: tag } = await supabase
    .from('nfc_tags')
    .select('id, member_id, status')
    .eq('tag_id', tagId.toUpperCase().trim())
    .maybeSingle();

  if (!tag) return res.status(404).json({ error: 'Tag not found' });
  if (tag.member_id !== payload.memberId) return res.status(403).json({ error: 'Access denied' });
  if (tag.status === 'revoked') return res.json({ success: true });

  const { error } = await supabase
    .from('nfc_tags')
    .update({ status: 'revoked', revoked_at: new Date().toISOString() })
    .eq('id', tag.id);

  if (error) return res.status(500).json({ error: 'Deactivation failed' });
  return res.json({ success: true });
});

// ---- POST /admin/tags ----
// Admin: all nfc_tags with member info.
app.post('/admin/tags', requireAdmin, async (req, res) => {
  const { data: tags } = await supabase
    .from('nfc_tags')
    .select('id, tag_id, member_id, status, created_at, activated_at, revoked_at')
    .order('created_at', { ascending: false });

  const memberIds = [...new Set((tags || []).filter(t => t.member_id).map(t => t.member_id))];
  const memberMap  = {};
  const profileMap = {};

  if (memberIds.length) {
    const { data: members } = await supabase
      .from('members').select('id, email').in('id', memberIds);
    (members || []).forEach(m => { memberMap[m.id] = m; });

    const { data: profiles } = await supabase
      .from('profiles').select('member_id, first_name, last_name').in('member_id', memberIds);
    (profiles || []).forEach(p => { profileMap[p.member_id] = p; });
  }

  const enriched = (tags || []).map(t => ({
    ...t,
    member_email: t.member_id ? (memberMap[t.member_id]?.email || null) : null,
    member_name:  t.member_id
      ? (profileMap[t.member_id]
          ? `${profileMap[t.member_id].first_name} ${profileMap[t.member_id].last_name}`.trim()
          : null)
      : null,
  }));

  return res.json({ tags: enriched });
});

// ---- POST /admin/tags/generate ----
// Admin: generate a batch of pending tag IDs.
app.post('/admin/tags/generate', requireAdmin, async (req, res) => {
  const count = Math.min(Math.max(parseInt(req.body.count) || 1, 1), 100);
  const generated = [];

  for (let i = 0; i < count; i++) {
    let tagId;
    for (let attempt = 0; attempt < 20; attempt++) {
      const candidate = generateTagId();
      const { data: exists } = await supabase
        .from('nfc_tags').select('id').eq('tag_id', candidate).maybeSingle();
      if (!exists) { tagId = candidate; break; }
    }
    if (!tagId) break;

    const { error } = await supabase.from('nfc_tags').insert({ tag_id: tagId, status: 'pending' });
    if (!error) generated.push(tagId);
  }

  const urls = generated.map(id => ({ tag_id: id, url: `${SITE_URL}/t.html?id=${id}` }));
  return res.json({ generated: urls, count: generated.length });
});

// ---- POST /admin/tags/revoke ----
// Admin: force-revoke any tag regardless of owner.
app.post('/admin/tags/revoke', requireAdmin, async (req, res) => {
  const { tagId } = req.body;
  if (!tagId) return res.status(400).json({ error: 'Missing tagId' });

  const { data: tag } = await supabase
    .from('nfc_tags')
    .select('id, status')
    .eq('tag_id', tagId.toUpperCase().trim())
    .maybeSingle();

  if (!tag) return res.status(404).json({ error: 'Tag not found' });
  if (tag.status === 'revoked') return res.json({ success: true });

  const { error } = await supabase
    .from('nfc_tags')
    .update({ status: 'revoked', revoked_at: new Date().toISOString() })
    .eq('id', tag.id);

  if (error) return res.status(500).json({ error: 'Revoke failed' });
  return res.json({ success: true });
});

// ---- 404 catch-all ----
app.use((req, res) => {
  res.status(404).json({ error: 'Not found' });
});

// ---- Start ----
app.listen(PORT, () => {
  console.log(`Helper-ID API running on port ${PORT}`);
});
