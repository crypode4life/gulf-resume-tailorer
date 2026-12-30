// P06: AI generation. SWITCHED OFF unless every activation setting in _generation-safeguards.js is present.
const { createHandler } = require('./_generation-safeguards.js');
const generate = createHandler();

module.exports = async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  if (process.env.P06_GENERATION_ENABLED !== 'true') {
    // No licence, quota-store or model-provider calls while suspended.
    return res.status(503).json({
      error: 'generation_suspended',
      message: 'AI generation and new purchases are temporarily paused. Existing licences are preserved. Contact crypode4life@gmail.com for help.'
    });
  }
  return generate(req, res);
};
