// api/paypal-order.js: create a PayPal order, then confirm it and issue a licence key
// POST { action: 'create' }            -> { id }
// POST { action: 'capture', orderID }  -> { license, email, uses?, expires? }   (safe to repeat until it succeeds)
const { cfg, redis, paypal, newKey, maskEmail } = require('./_lib.js');
const { salesReady } = require('./_generation-safeguards.js');
const { OFFER, orderMark, readMark, newTerms, savedTerms } = require('./_offer.js');

// PayPal refused the buyer's payment method: certainly not charged.
const DECLINED = ['INSTRUMENT_DECLINED', 'TRANSACTION_REFUSED', 'PAYER_CANNOT_PAY', 'PAYER_ACCOUNT_RESTRICTED', 'PAYER_ACCOUNT_LOCKED_OR_CLOSED', 'CARD_EXPIRED'];

// Saves the licence BEFORE linking the order to it, so an order can never point at a missing licence.
// Returns whichever key the order ends up with, also when two requests race.
const ISSUE_SCRIPT = `
local current=redis.call('GET',KEYS[1])
if current and current~=ARGV[1] then return current end
if not redis.call('GET',KEYS[2]) then redis.call('SET',KEYS[2],ARGV[2]) end
redis.call('SET',KEYS[1],ARGV[1])
return ARGV[1]
`;

const issuedReply = (key, record) => ({ license: key, email: maskEmail(record.email), ...savedTerms(record) });
const refuse = (res, status, error, message) => res.status(status).json({ error, message });

module.exports = async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });
  const { action, orderID } = req.body || {};
  const c = cfg();

  try {
    if (action === 'create') {
      if (!await salesReady()) return refuse(res, 503, 'sales_suspended', 'New purchases are temporarily paused. Existing payment recovery remains available.');
      // The price setting must match the offer the page describes.
      if (!c.product || c.price !== OFFER.price) return res.status(500).json({ error: 'Product not configured' });
      const r = await paypal('/v2/checkout/orders', 'POST', {
        intent: 'CAPTURE',
        purchase_units: [{
          reference_id: c.product,
          custom_id: orderMark(c.product),
          description: `${c.productName.slice(0, 80)} – ${OFFER.uses} uses, valid ${OFFER.months} months`,
          amount: { currency_code: 'USD', value: c.price }
        }],
        application_context: { brand_name: 'Crypode', shipping_preference: 'NO_SHIPPING', user_action: 'PAY_NOW' }
      });
      if (!r.ok || !r.data.id) { console.error('Create order failed', r.status); return res.status(502).json({ error: 'Could not start payment' }); }
      return res.status(200).json({ id: r.data.id });
    }

    if (action === 'capture') {
      if (typeof orderID !== 'string' || !/^[A-Z0-9]{5,40}$/.test(orderID)) return res.status(400).json({ error: 'Invalid order' });

      // Already issued for this order? Return the same key.
      const linked = await redis('GET', 'order:' + orderID);
      if (linked) {
        const raw = await redis('GET', 'license:' + linked);
        if (raw) return res.status(200).json(issuedReply(linked, JSON.parse(raw)));
        // Linked but never saved (an old failure): rebuild it below under the same key.
      }

      // Ask PayPal what this order is before taking any money.
      const path = `/v2/checkout/orders/${orderID}`;
      let order = await paypal(path, 'GET');
      if (order.status === 404) return refuse(res, 404, 'order_not_found', 'PayPal does not recognise this payment reference.');
      if (!order.ok) throw new Error('PayPal lookup ' + order.status);

      const unit = (order.data.purchase_units || [])[0] || {};
      const payments = (unit.payments || {}).captures || [];
      const sold = readMark(unit.custom_id || unit.reference_id, c.product, order.data.create_time || (payments[0] || {}).create_time);
      if (!sold) return refuse(res, 402, 'wrong_product', 'This payment is for a different product.');
      const fullPrice = a => !!a && a.currency_code === 'USD' && Number(c.price) > 0 && Number(a.value) >= Number(c.price);
      if (!fullPrice(unit.amount)) return refuse(res, 402, 'amount_mismatch', 'The payment amount does not match. Please contact crypode4life@gmail.com.');

      if (order.data.status === 'APPROVED') {
        // Approved but not charged yet. Do not take new money for a paused tool.
        if (!await salesReady()) return refuse(res, 503, 'sales_suspended', 'New purchases are paused. This payment was not taken and you have not been charged.');
        const cap = await paypal(path + '/capture', 'POST', {});
        const issues = ((cap.data || {}).details || []).map(d => d.issue);
        order = await paypal(path, 'GET');   // read back the final state instead of trusting one reply
        if (!order.ok) throw new Error('PayPal lookup ' + order.status);
        if (!cap.ok && order.data.status !== 'COMPLETED') {
          // Say "not charged" only when PayPal named a refusal. Anything else may still be in progress in another tab.
          if (issues.some(i => DECLINED.includes(i))) return refuse(res, 402, 'payment_declined', 'The payment was not completed.');
          throw new Error('PayPal capture ' + cap.status);
        }
      }

      const paid = ((((order.data.purchase_units || [])[0] || {}).payments || {}).captures || [])[0] || {};
      if (paid.status === 'PENDING') return refuse(res, 402, 'payment_pending', 'PayPal is still reviewing this payment. Please try again later.');
      if (['DECLINED', 'FAILED'].includes(paid.status)) return refuse(res, 402, 'payment_declined', 'The payment was not completed.');
      if (order.data.status !== 'COMPLETED' || paid.status !== 'COMPLETED') return refuse(res, 402, 'payment_not_completed', 'PayPal does not show a completed payment for this reference.');
      if (!fullPrice(paid.amount)) return refuse(res, 402, 'amount_mismatch', 'The payment amount does not match. Please contact crypode4life@gmail.com.');

      const email = (order.data.payer && order.data.payer.email_address) || '';
      // Date the licence from the payment, so a late recovery keeps the terms the customer bought.
      const paidAt = Date.parse(paid.create_time);
      const created = new Date(Number.isFinite(paidAt) ? paidAt : Date.now()).toISOString();
      const record = {
        product: c.product, orderId: orderID, captureId: paid.id || '', email,
        amount: paid.amount.value, currency: paid.amount.currency_code, env: c.env,
        created, revoked: false, ...newTerms(sold.offer, created)
      };
      const key = linked || newKey(c.product);
      const issued = await redis('EVAL', ISSUE_SCRIPT, 2, 'order:' + orderID, 'license:' + key, key, JSON.stringify(record));
      if (typeof issued !== 'string' || !issued) throw new Error('Licence not confirmed');
      // The email index is a convenience; losing it must not hide a paid licence from the customer.
      if (email) { try { await redis('SADD', 'email:' + email.toLowerCase(), issued); } catch (e) { console.error('Email index not updated'); } }
      return res.status(200).json(issuedReply(issued, record));
    }

    return res.status(400).json({ error: 'Unknown action' });
  } catch (e) {
    console.error('paypal-order error:', e && e.message);
    return refuse(res, 503, 'try_again', 'We could not finish confirming this payment. It is safe to try again. If it keeps failing, contact crypode4life@gmail.com with your PayPal receipt.');
  }
};
