'use strict';
const store = require('../store');

module.exports = async function (context, req) {
  if (req.method === 'OPTIONS') {
    context.res = { status: 204, body: '' };
    return;
  }
  const body = req.body || {};
  const entry = {
    id: Date.now().toString(),
    q1: body.q1 || '',
    q2: body.q2 || '',
    q3: body.q3 || '',
  };
  await store.addResponse(entry);
  context.res = {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ok: true }),
  };
};
