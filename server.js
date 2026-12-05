require('dotenv').config();
const express = require('express');
const cors = require('cors');
const axios = require('axios');
const app = express();
app.use(cors());
app.use(express.json());
app.use(express.static('.'));

const PORT = process.env.PORT || 3000;

// Daraja Config from .env
const CONSUMER_KEY = process.env.CONSUMER_KEY;
const CONSUMER_SECRET = process.env.CONSUMER_SECRET;
const SHORTCODE = process.env.SHORTCODE || '9528434';
const TILL_NUMBER = process.env.TILL_NUMBER || '3056305';
const PASSKEY = process.env.PASSKEY;
const CALLBACK_URL = process.env.CALLBACK_URL;

// ========== GAME STATE ==========
let gameOpen = true;
let gameStarted = false;
let paidPlayers = []; // For Admin panel - history, never used for game entry
let pendingSTK = {}; // phone -> timestamp of last STK

// NEW: Payments tracked by CheckoutRequestID - this is the truth
// { checkoutId: { checkoutId, phone, amount, status: 'PENDING'|'PAID'|'USED', receipt, createdAt, paidAt } }
let payments = {};

app.get('/game-state', (req, res) => {
  res.json({ gameOpen, gameStarted, playersCount: paidPlayers.length, paidPlayers });
});

app.post('/admin/open', (req, res) => {
  gameOpen = true;
  gameStarted = false;
  console.log('GAME OPENED by Admin - Payments ALLOWED');
  res.json({ success: true, gameOpen, gameStarted });
});

app.post('/admin/close', (req, res) => {
  gameOpen = true;
  console.log('GAME CLOSE IGNORED - Game is ALWAYS OPEN');
  res.json({ success: true, gameOpen, gameStarted });
});

app.post('/admin/start', (req, res) => {
  gameStarted = true;
  gameOpen = true;
  console.log('GAME STARTED - Game stays OPEN');
  res.json({ success: true, gameOpen, gameStarted });
});

app.post('/admin/reset', (req, res) => {
  gameOpen = true;
  gameStarted = false;
  paidPlayers = [];
  pendingSTK = {};
  // NOTE: We do NOT clear payments here - old payments must stay USED so they cannot be reused
  console.log('GAME RESET by Admin - Game stays OPEN, old payments stay USED');
  res.json({ success: true, gameOpen, gameStarted });
});

// Get Daraja Access Token
async function getToken() {
  const auth = Buffer.from(`${CONSUMER_KEY}:${CONSUMER_SECRET}`).toString('base64');
  const res = await axios.get('https://api.safaricom.co.ke/oauth/v1/generate?grant_type=client_credentials', {
    headers: { Authorization: `Basic ${auth}` }
  });
  return res.data.access_token;
}

// STK Push Endpoint - called from index.html
app.post('/pay', async (req, res) => {
  // FIXED: Removed gameStarted block - Pay To Play must work anytime, not just before admin start
  // Old code blocked all payments after admin pressed Start

  try {
    const { phone, amount } = req.body;
    let cleanPhone = String(phone || '').replace(/\D/g, '');
    if (cleanPhone.startsWith('0')) cleanPhone = '254' + cleanPhone.slice(1);
    if (cleanPhone.startsWith('+')) cleanPhone = cleanPhone.slice(1);
    if (!/^254[17]\d{8}$/.test(cleanPhone)) {
      return res.status(400).json({ success: false, message: 'Invalid phone. Use 0712345678' });
    }

    const now = Date.now();
    const lastRequest = pendingSTK[cleanPhone];
    if (lastRequest && (now - lastRequest < 90000)) {
      const waitSec = Math.ceil((90000 - (now - lastRequest)) / 1000);
      return res.status(429).json({ success: false, message: `STK already sent! Check your phone. Cancel it or wait ${waitSec} seconds before trying again.` });
    }
    pendingSTK[cleanPhone] = now;

    const payAmount = Math.round(Number(amount) || 20);
    const token = await getToken();

    const d = new Date(Date.now() + 3 * 60 * 60 * 1000); // EAT = UTC+3
    const timestamp = d.getUTCFullYear().toString() +
      String(d.getUTCMonth() + 1).padStart(2, '0') +
      String(d.getUTCDate()).padStart(2, '0') +
      String(d.getUTCHours()).padStart(2, '0') +
      String(d.getUTCMinutes()).padStart(2, '0') +
      String(d.getUTCSeconds()).padStart(2, '0');

    const password = Buffer.from(SHORTCODE + PASSKEY + timestamp).toString('base64');

    const payload = {
      BusinessShortCode: SHORTCODE,
      Password: password,
      Timestamp: timestamp,
      TransactionType: 'CustomerBuyGoodsOnline',
      Amount: payAmount,
      PartyA: cleanPhone,
      PartyB: TILL_NUMBER,
      PhoneNumber: cleanPhone,
      CallBackURL: CALLBACK_URL,
      AccountReference: 'AGENT Spot The Fake',
      TransactionDesc: 'Tournament Entry KSh ' + payAmount
    };

    console.log('STK Push to:', cleanPhone, 'Amount:', payAmount);
    const response = await axios.post('https://api.safaricom.co.ke/mpesa/stkpush/v1/processrequest', payload, {
      headers: { Authorization: `Bearer ${token}` }
    });
    console.log('Daraja Response:', response.data);

    if (response.data.ResponseCode !== '0' && response.data.ResponseCode !== 0) {
      delete pendingSTK[cleanPhone];
      return res.json({ success: false, message: response.data.ResponseDescription || 'STK rejected by Daraja', data: response.data });
    }

    const checkoutId = response.data.CheckoutRequestID;

    // FIXED: Save PENDING payment by CheckoutRequestID - frontend polls THIS id only
    payments[checkoutId] = {
      checkoutId: checkoutId,
      phone: cleanPhone,
      amount: payAmount,
      status: 'PENDING',
      receipt: '',
      createdAt: new Date().toISOString(),
      paidAt: null,
      merchantRequestId: response.data.MerchantRequestID || ''
    };

    // FIXED: Return CheckoutRequestID at TOP level - frontend expects this
    res.json({
      success: true,
      CheckoutRequestID: checkoutId,
      checkoutId: checkoutId,
      MerchantRequestID: response.data.MerchantRequestID,
      data: response.data
    });
  } catch (err) {
    console.error('STK Error:', err.response?.data || err.message);
    try {
      let p = String(req.body.phone || '').replace(/\D/g, '');
      if (p.startsWith('0')) p = '254' + p.slice(1);
      delete pendingSTK[p];
    } catch (e) {}
    res.status(500).json({ success: false, message: 'STK failed', error: err.response?.data || err.message });
  }
});

// Callback from Safaricom
app.post('/callback', (req, res) => {
  console.log('=== CALLBACK RECEIVED ===');
  console.log(JSON.stringify(req.body, null, 2));

  try {
    const body = req.body.Body?.stkCallback;
    if (body) {
      const resultCode = body.ResultCode;
      const checkoutId = body.CheckoutRequestID;
      const metadata = body.CallbackMetadata?.Item || [];
      const getVal = (name) => {
        const item = metadata.find(i => i.Name === name);
        return item ? item.Value : null;
      };
      const phone = getVal('PhoneNumber');
      const amount = getVal('Amount');
      const receipt = getVal('MpesaReceiptNumber');

      if (phone) delete pendingSTK[String(phone)];

      if (resultCode === 0) {
        console.log(`PAYMENT SUCCESS: ${phone} paid ${amount} Receipt: ${receipt} Checkout: ${checkoutId}`);
        // FIXED: Mark THIS CheckoutRequestID as PAID - not just push to phone list
        if (checkoutId && payments[checkoutId]) {
          payments[checkoutId].status = 'PAID';
          payments[checkoutId].receipt = receipt || '';
          payments[checkoutId].phone = String(phone || payments[checkoutId].phone);
          payments[checkoutId].amount = Number(amount) || payments[checkoutId].amount;
          payments[checkoutId].paidAt = new Date().toISOString();
        } else if (checkoutId) {
          // Callback arrived but /pay record missing (server restarted) - recreate it as PAID
          payments[checkoutId] = {
            checkoutId: checkoutId,
            phone: String(phone || ''),
            amount: Number(amount) || 20,
            status: 'PAID',
            receipt: receipt || '',
            createdAt: new Date().toISOString(),
            paidAt: new Date().toISOString(),
            merchantRequestId: body.MerchantRequestID || ''
          };
        }
        if (phone) {
          paidPlayers.push({
            phone: String(phone),
            amount: Number(amount) || 20,
            receipt: receipt || '',
            checkoutId: checkoutId || '',
            time: new Date().toISOString()
          });
          console.log(`Total entries now: ${paidPlayers.length}`);
        }
      } else {
        console.log(`PAYMENT FAILED/CANCELLED: ${phone} ResultCode: ${resultCode} Desc: ${body.ResultDesc} Checkout: ${checkoutId}`);
        // FIXED: Mark as FAILED so frontend stops waiting and can retry
        if (checkoutId && payments[checkoutId]) {
          payments[checkoutId].status = 'FAILED';
        }
      }
    }
  } catch (e) {
    console.log('Callback parse error:', e.message);
  }

  res.json({ ResultCode: 0, ResultDesc: 'Accepted' });
});

app.get('/', (req, res) => res.send('AGENT Spot The Fake - Till Server Running'));

// FIXED: Check payment by CheckoutRequestID - NOT by phone
// Frontend polls /check-payment/<CheckoutRequestID> only
// Old code checked by phone and returned OLD payment -> game started before PIN
app.get('/check-payment/:id', (req, res) => {
  const id = String(req.params.id || '').trim();

  // 1. If id is a CheckoutRequestID (ws_... or long) - return THAT payment only
  if (payments[id]) {
    const p = payments[id];
    return res.json({
      paid: p.status === 'PAID',
      success: p.status === 'PAID',
      status: p.status,
      CheckoutRequestID: p.checkoutId,
      checkoutId: p.checkoutId,
      phone: p.phone,
      amount: p.amount,
      receipt: p.receipt,
      MpesaReceiptNumber: p.receipt,
      time: p.paidAt || p.createdAt,
      createdAt: p.createdAt,
      paidAt: p.paidAt,
      used: p.status === 'USED',
      alreadyUsed: p.status === 'USED'
    });
  }

  // 2. If id looks like a phone - DO NOT return old payment
  // Return paid:false so frontend never starts on old payment
  // Frontend now uses CheckoutRequestID only, this is just for backwards compat / admin debug
  let p = id.replace(/\D/g, '');
  if (p.startsWith('0')) p = '254' + p.slice(1);
  if (/^254[17]\d{8}$/.test(p)) {
    // Find latest PAID + NOT USED payment for this phone, but only if it is very fresh (last 120s)
    // This prevents old payment from yesterday starting a new game
    const fresh = Object.values(payments)
      .filter(x => x.phone === p && x.status === 'PAID')
      .sort((a,b) => new Date(b.paidAt || b.createdAt) - new Date(a.paidAt || a.createdAt))[0];
    if (fresh) {
      const age = Date.now() - new Date(fresh.paidAt || fresh.createdAt).getTime();
      if (age < 120000) {
        return res.json({ paid: true, success: true, status: 'PAID', CheckoutRequestID: fresh.checkoutId, checkoutId: fresh.checkoutId, phone: fresh.phone, amount: fresh.amount, receipt: fresh.receipt, MpesaReceiptNumber: fresh.receipt, time: fresh.paidAt, createdAt: fresh.createdAt, paidAt: fresh.paidAt, used: false });
      }
    }
    return res.json({ paid: false, status: 'NOT_FOUND', message: 'Use CheckoutRequestID, not phone' });
  }

  // 3. Unknown CheckoutRequestID - not paid yet (still PENDING or never existed)
  return res.json({ paid: false, status: 'PENDING' });
});

// NEW: Mark payment as USED - called by frontend right before starting game
// 1 Payment = 1 Play. Second call with same CheckoutRequestID will be rejected
app.post('/use-payment', (req, res) => {
  const checkoutId = req.body.checkoutId || req.body.CheckoutRequestID || req.body.checkoutID;
  const phone = req.body.phone || '';
  if (!checkoutId) return res.status(400).json({ success: false, message: 'checkoutId required' });
  const p = payments[checkoutId];
  if (!p) return res.status(404).json({ success: false, message: 'Payment not found' });
  if (p.status === 'USED') return res.status(409).json({ success: false, used: true, message: 'This payment was already used for a game' });
  if (p.status !== 'PAID') return res.status(400).json({ success: false, message: 'Payment not PAID yet, status: ' + p.status });
  p.status = 'USED';
  console.log(`Payment USED: ${checkoutId} Phone: ${p.phone} Receipt: ${p.receipt}`);
  res.json({ success: true, used: true, CheckoutRequestID: checkoutId });
});

// NEW: Verify payment can start a game - called by frontend in startLevel(4)
app.post('/verify-play', (req, res) => {
  const checkoutId = req.body.checkoutId || req.body.CheckoutRequestID;
  if (!checkoutId) return res.json({ allowed: false, used: true, message: 'No checkoutId' });
  const p = payments[checkoutId];
  if (!p) return res.json({ allowed: false, used: false, message: 'Payment not found' });
  if (p.status === 'USED') return res.json({ allowed: false, used: true, message: 'Already used' });
  if (p.status === 'PAID') return res.json({ allowed: true, used: false, status: 'PAID' });
  return res.json({ allowed: false, used: false, status: p.status });
});

// List all paid players - for Admin panel
app.get('/players', (req, res) => {
  const total = paidPlayers.reduce((sum, p) => sum + (Number(p.amount) || 20), 0);
  res.json({
    count: paidPlayers.length,
    total: total,
    prizePool: Math.floor(total * 0.4),
    players: paidPlayers,
    payments: Object.values(payments)
  });
});

// Debug - see all payments by CheckoutRequestID
app.get('/payments', (req, res) => {
  res.json(Object.values(payments));
});

app.listen(PORT, () => console.log(`Till Payment Server running on port ${PORT}`));
