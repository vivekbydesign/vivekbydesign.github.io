'use strict';
const https = require('https');
const url = require('url');

// ── Storage backend ──────────────────────────────────────────────────────────
// When AZURE_STORAGE_CONNECTION_STRING is set: Azure Table Storage (durable,
// concurrent-safe, survives function restarts and scale-out).
// Otherwise: in-memory (suitable for local dev via server.cjs).

const CONN  = process.env.AZURE_STORAGE_CONNECTION_STRING;
const TABLE = 'fdepreso';

// Shared cache for summaries (regenerated after each submission batch)
let cachedSummaries = null;
let summaryTimer    = null;

// In-memory fallback state
const mem = { responses: [] };

// ── Table Storage helpers ─────────────────────────────────────────────────────
let _client = null;
async function getClient() {
  if (_client) return _client;
  const { TableClient } = require('@azure/data-tables');
  _client = TableClient.fromConnectionString(CONN, TABLE);
  try { await _client.createTable(); } catch {}
  return _client;
}

// ── Public API ────────────────────────────────────────────────────────────────
module.exports = {

  async getAll() {
    let responses;
    if (CONN) {
      const client = await getClient();
      const rows = [];
      for await (const e of client.listEntities({ queryOptions: { filter: "PartitionKey eq 'preso'" } })) {
        rows.push({ id: e.rowKey, q1: e.q1 || '', q2: e.q2 || '', q3: e.q3 || '' });
      }
      rows.sort((a, b) => a.id.localeCompare(b.id));
      responses = rows;
    } else {
      responses = mem.responses;
    }
    return { responses, summaries: cachedSummaries };
  },

  async addResponse(entry) {
    if (CONN) {
      const client = await getClient();
      await client.upsertEntity({
        partitionKey: 'preso',
        rowKey: entry.id,
        q1: entry.q1,
        q2: entry.q2,
        q3: entry.q3,
      });
    } else {
      mem.responses.push(entry);
    }
    scheduleSummaries(entry);
  },

  async reset() {
    cachedSummaries = null;
    clearTimeout(summaryTimer);
    summaryTimer = null;
    if (CONN) {
      const client = await getClient();
      const toDelete = [];
      for await (const e of client.listEntities({ queryOptions: { filter: "PartitionKey eq 'preso'" } })) {
        toDelete.push([e.partitionKey, e.rowKey]);
      }
      await Promise.all(toDelete.map(([pk, rk]) => client.deleteEntity(pk, rk)));
    } else {
      mem.responses = [];
    }
  },
};

// ── AI summary generation (optional) ─────────────────────────────────────────
function scheduleSummaries() {
  const endpoint = process.env.AZURE_OPENAI_ENDPOINT;
  const apiKey   = process.env.AZURE_OPENAI_API_KEY;
  const model    = process.env.AZURE_OPENAI_DEPLOYMENT || 'gpt-4o';
  if (!endpoint || !apiKey) return;

  clearTimeout(summaryTimer);
  summaryTimer = setTimeout(async () => {
    try {
      const { responses } = await module.exports.getAll();
      if (responses.length < 2) return;
      const q2 = responses.map(r => r.q2).filter(Boolean).join('\n');
      const q3 = responses.map(r => r.q3).filter(Boolean).join('\n');
      if (!q2 && !q3) return;

      const text = await azureRequest(endpoint, apiKey, {
        model,
        instructions: `You are synthesizing live audience responses at a design conference.
Write a 2-sentence summary for each question capturing the collective signal.
Be specific and punchy. Present tense. Return ONLY valid JSON: {"q2":"...","q3":"..."}`,
        input: `Q2: "What is your single biggest challenge as we shift to designing with AI?"\n${q2}\n\nQ3: "What would most change your workflow right now?"\n${q3}`,
        text: { format: { type: 'json_object' } },
        max_output_tokens: 300,
      });
      if (text) cachedSummaries = JSON.parse(text);
    } catch (e) {
      console.error('[store] Summary failed:', e.message);
    }
  }, 3000);
}

function azureRequest(endpoint, apiKey, body) {
  const parsed = url.parse(endpoint);
  return new Promise(resolve => {
    const bodyStr = JSON.stringify(body);
    const req = https.request({
      hostname: parsed.hostname,
      path: parsed.path,
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'api-key': apiKey,
        'Content-Length': Buffer.byteLength(bodyStr),
      },
    }, res => {
      let data = '';
      res.on('data', c => data += c);
      res.on('end', () => {
        try { resolve(JSON.parse(data).output?.[0]?.content?.[0]?.text || null); }
        catch { resolve(null); }
      });
    });
    req.on('error', () => resolve(null));
    req.write(bodyStr);
    req.end();
  });
}
