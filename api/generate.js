// P06 temporary suspension: no licence, quota-store or model-provider calls.
// Re-enabling generation requires an independently reviewed release.
module.exports = async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  return res.status(503).json({
    error: 'generation_suspended',
    message: 'AI generation and new purchases are temporarily paused. Existing licences are preserved. Contact crypode4life@gmail.com for help.'
  });
};
