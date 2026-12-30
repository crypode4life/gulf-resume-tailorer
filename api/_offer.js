'use strict';
// What a new purchase includes. The terms are saved in each licence, so changing this never alters one already sold.
const OFFER = { id: '60u12m', price: '15.00', uses: 60, months: 12 };
// Offers that a payment may claim. Keep old entries here when the offer changes.
const OFFERS = { [OFFER.id]: OFFER };
// The old checkout did not mark its orders and was already paused by this date.
// Unmarked orders created earlier keep the old terms; later ones cannot be genuine old sales.
const MARKED_FROM = Date.parse('2026-12-30T00:00:00Z');

const orderMark = product => product + ':' + OFFER.id;

// Returns null if the order is not for this product or claims an unknown offer.
// Otherwise { offer }, where offer is null for a purchase made under the old terms.
function readMark(mark, product, orderedAt) {
  const [name, id, extra] = String(mark || '').split(':');
  if (!product || name !== product || extra !== undefined) return null;
  if (id !== undefined) return Object.hasOwn(OFFERS, id) ? { offer: OFFERS[id] } : null;
  return { offer: Date.parse(orderedAt) < MARKED_FROM ? null : OFFER };
}

function newTerms(offer, created) {
  if (!offer) return {};
  const end = new Date(created);
  end.setUTCMonth(end.getUTCMonth() + offer.months);
  return { offer: offer.id, uses: offer.uses, expires: end.toISOString() };
}

// Terms saved in a licence record: null for older licences, which have none. Damaged terms throw.
function savedTerms(record) {
  if (record.uses === undefined && record.expires === undefined && record.offer === undefined) return null;
  const { uses, expires } = record;
  if (!Number.isSafeInteger(uses) || uses < 1 || typeof expires !== 'string' || !/^\d{4}-\d{2}-\d{2}T/.test(expires) || !Number.isFinite(Date.parse(expires))) {
    throw Object.assign(new Error('entitlement_unknown'), { code: 'entitlement_unknown' });
  }
  return { uses, expires };
}
const ended = (terms, now) => !!terms && now.getTime() >= Date.parse(terms.expires);

module.exports = { OFFER, orderMark, readMark, newTerms, savedTerms, ended };
