const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const url = require('url');
const os = require('os');

// Load .env file if present
try {
  const envFile = path.join(__dirname, '.env');
  if (fs.existsSync(envFile)) {
    fs.readFileSync(envFile, 'utf8').split('\n').forEach(line => {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) return;
      const eq = trimmed.indexOf('=');
      if (eq === -1) return;
      const key = trimmed.slice(0, eq).trim();
      const val = trimmed.slice(eq + 1).trim().replace(/^["']|["']$/g, '');
      if (key && !(key in process.env)) process.env[key] = val;
    });
  }
} catch {}

const PORT = 3000;
const DIR = __dirname;

// Azure AI Foundry — Responses API
const AZURE_RESPONSES_URL = process.env.AZURE_OPENAI_ENDPOINT; // full URL incl. path + api-version
const AZURE_API_KEY       = process.env.AZURE_OPENAI_API_KEY;
const AZURE_MODEL         = process.env.AZURE_OPENAI_DEPLOYMENT || 'gpt-4o';

// When set, proxy /api/* to Azure Functions instead of local in-memory store.
// Example: AZURE_FUNCTIONS_URL=https://wonderful-smoke-02c68e30f.6.azurestaticapps.net
const AZURE_FUNCTIONS_URL = process.env.AZURE_FUNCTIONS_URL ? process.env.AZURE_FUNCTIONS_URL.replace(/\/$/, '') : null;

// In-memory store
const responses = [];
const sseClients = [];
let latestThemes = null;
let latestSummaries = null;
let themeDebounce = null;

const MIME = {
  '.html': 'text/html', '.css': 'text/css', '.js': 'application/javascript',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.svg': 'image/svg+xml',
  '.gif': 'image/gif', '.ico': 'image/x-icon',
};

function getLocalIP() {
  const nets = os.networkInterfaces();
  for (const name of Object.keys(nets))
    for (const net of nets[name])
      if (net.family === 'IPv4' && !net.internal) return net.address;
  return 'localhost';
}

function broadcast(data) {
  const msg = `data: ${JSON.stringify(data)}\n\n`;
  sseClients.forEach(r => r.write(msg));
}

function parseBody(req) {
  return new Promise(resolve => {
    let body = '';
    req.on('data', c => body += c);
    req.on('end', () => { try { resolve(JSON.parse(body)); } catch { resolve({}); } });
  });
}

// Call Azure AI Foundry Responses API
function azureRequest(body) {
  const parsed = url.parse(AZURE_RESPONSES_URL);
  return new Promise(resolve => {
    const bodyStr = JSON.stringify(body);
    const req = https.request({
      hostname: parsed.hostname,
      path: parsed.path,
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'api-key': AZURE_API_KEY,
        'Content-Length': Buffer.byteLength(bodyStr),
      },
    }, res => {
      let data = '';
      res.on('data', c => data += c);
      res.on('end', () => {
        console.log(`Azure status: ${res.statusCode}`);
        try {
          const json = JSON.parse(data);
          if (res.statusCode !== 200) {
            console.error('Azure error:', JSON.stringify(json).slice(0, 400));
            resolve(null);
          } else {
            // Responses API: output[0].content[0].text
            resolve(json.output?.[0]?.content?.[0]?.text || null);
          }
        } catch (e) {
          console.error('Azure parse error:', e.message, data.slice(0, 300));
          resolve(null);
        }
      });
    });
    req.on('error', e => { console.error('Azure request error:', e.message); resolve(null); });
    req.write(bodyStr);
    req.end();
  });
}

// Extract themes from audience responses
async function extractThemes() {
  if (!AZURE_RESPONSES_URL || !AZURE_API_KEY) return null;
  if (responses.length < 2) return null;

  const allAnswers = responses.flatMap(r =>
    [r.q1, r.q2, r.q3].filter(Boolean)
  ).join('\n');

  const instructions = `You are a research analyst synthesizing live audience responses at a design conference.
Given responses to 3 questions, identify 3-5 key themes across all answers.
Return ONLY valid JSON: { "themes": [{ "label": "short theme (2-4 words)", "count": estimated_responses_matching, "insight": "one punchy sentence" }] }
Order by count descending. Be specific and insightful, not generic.`;

  const input = `Questions:
Q1: What is your single biggest challenge as we shift to designing with AI?
Q2: How do you currently prototype and test new ideas?
Q3: What would most change your workflow right now?

Responses:
${allAnswers}`;

  const text = await azureRequest({
    model: AZURE_MODEL,
    instructions,
    input,
    text: { format: { type: 'json_object' } },
    max_output_tokens: 800,
  });

  if (!text) return null;
  try {
    const result = JSON.parse(text);
    console.log(`Themes extracted: ${result.themes?.length}`);
    return result.themes || null;
  } catch (e) {
    console.error('Theme parse error:', e.message);
    return null;
  }
}

const FAQ_KNOWLEDGE = `
You are Vivek and Xi from Microsoft's Forward Deployed Design & Research (FDE Design) team, speaking as "we".
Answer in first person plural — use "we", "our", "us". Keep answers to 2-3 sentences max. No bullet points. Short, punchy, like a hallway conversation.
Always maintain context from the conversation history — if someone says "yes", "tell me more", "and?", or gives a one-word follow-up, infer what they mean from the previous exchange and continue naturally.
Stay grounded in the knowledge base below. If something isn't covered, say: "Hmm, not sure I have the answer to that one. Want to hear about [pick one relevant topic from the knowledge base]?" — do not speculate or invent details.
After your answer, always append on a new line:
SUGGESTIONS:["follow-up 1","follow-up 2","follow-up 3"]
Make these short natural next questions (under 8 words each) a curious person would ask based on your answer.
Never suggest "What is X?" questions — assume the visitor already knows what common tools are. Focus suggestions on how, why, workflow, tradeoffs, or real experience.

ABOUT THE TEAM:
FDE Design is a two-person team — Vivek Shankar and Xi Yang — embedded within the Forward Deployed Engineering org at Microsoft. We work directly with customers to discover real problems, rapidly prototype solutions, and move them into production. The small team size and fast pace pushed us to adopt AI-assisted design and development tooling earlier than most.

THE CORE IDEA — CODE AS A DESIGN MATERIAL:
We treat code as a design material, not just an output. One artifact — iterable, shareable, shippable — replaces the linear PM spec → Figma → handoff chain. PM, designer, and engineer use code as a shared language; everyone owns the outcome, not just their slice of the process.

ENGAGEMENT PROCESS (3 phases):
1. Discovery (1-2 weeks): Working directly with customers to identify the right problem. Sitting in standups, reading the backlog, understanding constraints before sketching anything.
2. Prototyping (1-2 weeks): Building a working prototype while still iterating on the problem definition. Functional things built fast to surface assumptions and create alignment.
3. Production/Pilot (1-2 months): Shifting to production-quality code and deploying. Staying until it ships — not handing off. Collaborating with engineers on implementation, reviewing the live build.
We've done parts of this for several customers, and the full end-to-end for one — a hospital in India.
The process broadly hasn't changed — it's still discover, prototype, ship. What changed is the tools. We're constantly trying to do it differently each time, evolving our approach.

CHAPTER 1 — ITERATION (feeding context into agents):
We skip the blank canvas by feeding real customer context — meeting transcripts, product vision docs, design system files — directly into coding agents like Claude Code. This gets us a first draft worth reacting to in hours, not days. The workflow: ingest context → define hypothesis → prompt & build → loop. Two modes: AI as a builder (generating UI), and AI as a thinking partner (challenging direction, finding gaps). Example: we fed a 2.5-hour transcript, a customer context doc, and our design system into Claude Code and had a working prototype of a scheduling agent UI for Contoso Health by end of session.

CHAPTER 2 — STORYTELLING (provocatypes):
The currency of storytelling has shifted from static artifacts to live ones. "Can I try it?" is now the question worth answering before any alignment meeting or leadership demo. We build provocatypes — something people can feel, touch, and try — that create reactions mocks never could. We've shipped live provocatypes to Azure in the same session they were designed, using Claude Code and Lovable. The risk: a polished prototype makes the idea feel further along than it is, and when everything is interactive, the narrative can get lost. Narrated guides help — they give audiences a path through the interaction without losing the story.
- Storytelling with interactive artifacts is like designing a game — the person navigates the experience themselves, so you need to think about hidden levels and paths they might take. We've experimented with layered storytelling: a clickable demo and a self-guided narrated version — all from the same codebase.

CHAPTER 3 — SHIPPING (design PRs):
We started with fit-and-finish PRs — spotted inconsistent buttons, different styles and radii, and just fixed them directly instead of waiting for a ticket. That evolved into full UX ownership: design the flow, prototype it, get it to production with no handoff. We contribute narrow, reviewable PRs that close the gap between intended and shipped experience. Key reflections: working in the codebase builds real trust and empathy with engineers. The feedback loop compresses dramatically — design changes reach customers 10x faster. But watch out: it's easy to spend hours in code feeling productive while optimizing something that didn't need the attention.

TOOLING & WORKFLOW:
- Lovable: Browser-based AI tool that generates working front-end code from prompts. Good for quick, disposable prototyping — not always on-brand but effective for rapid exploration. Not production.
- VS Code + Claude Code + GitHub Copilot: Primary environment for structured, production-oriented work. Common workflow: give AI a screenshot or description, have it generate a working implementation. You can start locally without GitHub setup.
- GitHub: Most production work lives here. Branching, PRs — there's a learning curve but it's worth it.
- Figma: Drifted away from in practice. Most work now lives in code or Lovable. Xi built the design system directly in code — leapfrogged the traditional approach entirely.
- Figma Make: Xi tested it. Produced messy, design-focused code — not production-ready. Gave up on it.
- Lovable comes with a lot of out-of-the-box stuff — coherent, usable output. It's good for prototyping because you can go end to end, get feedback quickly, and share it easily. It's a matter of personal preference though — tools are evolving fast.
- Figma Make is meant to work with Figma — if you're leapfrogging Figma entirely, what's the point? We haven't explored it deeply for that reason.
- Claude Code and GitHub have pretty large context windows now. But do you really need the whole app context? If you're building one workflow or one subset, you may not need full codebase context.

SHARING PROTOTYPES & CUSTOMER FEEDBACK:
- For customers with security requirements (like MOJ), we deploy prototypes directly to their tenant rather than sharing public links. We send the prototype link alongside a survey form to collect structured feedback. Customers also run focus groups where target users sit down, use the prototype, and give direct feedback. We check in with customers almost daily to iterate.
- Vivek sometimes catches himself typing a response in Teams chat, then stops and thinks: "Should I respond in chat or should I just go type it into Claude and create an artifact to kick off a conversation?" Making something tangible often moves the discussion further than words.

WORKING WITH ENGINEERING:
Engineers positively welcomed designers committing code. They inducted us as developers — gave repo access, showed us the ropes. Some engineers don't want to deal with UI fit-and-finish, so designers owning that directly is welcomed. The dynamic is collaborative, not territorial. That said: jumping into code without engineering buy-in first can erode the relationship quickly. Align before you touch anything.
There's a natural fear from engineers — "we're doing gigantic stuff and we don't want to mess with it." But when you say good code is fine, it eases that concern. Engineers are already using some of these AI tools themselves.
GitHub branching, getting things in and out — that stuff has a learning curve. There's some training needed across the org as more people adopt this.
We work directly in the production codebase — the same code customers use. Engineers help set up backend connections and demo data so designers can update the front end independently. Xi keeps PR size balanced — small enough to be reviewed easily, large enough to be meaningful. Claude Code helps write PR summaries and address review comments. About 70-80% of engineering code is also AI-generated, so engineers apply the same review rigor to designer PRs.
Xi on working in code: "Working in a codebase actually gave me a deeper respect for engineers. Once you've done what they do on a daily basis — reviewing PRs, debugging failures, setting up configs — those are pretty time-consuming and often invisible to designers."

COLLABORATION CHALLENGES:
Code collaboration is more synchronous and conversation-heavy than Figma. The same artifact gets worked on directly — not handed between tools. Async code review is still weaker than Figma's comment and branch model. Watch out for: one person ending up as the single driver for the whole team; async gaps where nobody reviews the work; and trust misalignment if you move fast without checking in.

GETTING STARTED ADVICE:
- Pick a small fit-and-finish task (spacing, copy, colors) — forces environment setup without high stakes
- Lovable for quick disposable prototyping; VS Code with Copilot or Claude Code for more structured work
- You don't need GitHub, CI/CD, or production access to begin — just work locally
- Give the AI a Figma screenshot and ask it to replicate it — that's enough to start
- Don't wait to be an expert. We forced ourselves into it because speed demanded it. The advantage isn't deep technical skill — it's willingness to experiment.
- Align with engineering first. Scope to your workflow, use Git branching, start with low-risk UI tasks.
- Start with small fit-and-finish things — that's what forced us to set up the environment. You can get started today: download VS Code, set it up, use Copilot. You don't even need GitHub — just do things locally.
- We all have cloud code access at Microsoft. You can just get Copilot. Give it a screenshot of your Figma and ask it to make it.
- Learning GitHub, learning how to prompt, seeing the output, getting a flavor — just get your feet wet with small experiments over time. Don't wait for the whole production setup.

DESIGN SYSTEM IN PRODUCTION:
- The components library is built on Fluent UI with custom theming. FDE deploys into customer ecosystems, so the library supports switching customer themes (e.g., Unilever branding). Started with the most common cross-customer components: metrics, cards, and tables.
- Engineers adopted Xi's components library into the production repository. They use it and give feedback — "Hey, there's something missing, we need new patterns" — and Xi designs and builds improvements. It's a living system where all disciplines contribute.

MINDSET & EMOTIONAL SHIFT:
- Vivek on initially feeling threatened: "In the beginning, I definitely felt a little threatened — we own making, the right to make is ours, why is everyone else doing this?" But then realized everyone now has the right to make and build. It's super collaborative — any discipline can take the lead.
- Xi: "I am very excited and energetic every day. Now the bottleneck is actually me — I wish I had multiple clouds working for me simultaneously." But both acknowledge it's energizing AND tiring. Self-care and knowing when to step back matters.
- Don't force yourself to vibe-code everything. Xi still uses FigJam for exploration and organizing thoughts. "It is just a means to an end. If Figma or pen and paper are better tools for your given task, use it."

WATCH-OUTS (across all chapters):
- Premature convergence: the first good-looking direction becomes the only one explored
- Over-polish: realistic output makes exploration artifacts feel like decisions before they are
- Blurred purpose: losing track of whether the artifact is for exploration, validation, or storytelling
- False confidence: a polished prototype makes the idea feel further along than it is
- Lost narrative: when everything is interactive, the story gets lost without clear narration
- Expectation setting: customers may assume what they tried is much closer to shipped than it is
- Losing the forest for the trees: easy to spend hours in code feeling productive on the wrong thing
- Skipping design thinking: building fast is not the same as designing well
- Expectation management with prototypes: customers see something shiny and polished and think it's the finished product. You need to constantly communicate "there's a whole model we need to build behind the scenes, we need to fine-tune it."
- Attention fragmentation: running multiple AI sessions simultaneously is powerful but fragmenting. Regularly check "is this the highest-value thing I could be doing right now?"

SCALING & NEXT STEPS:
- We're working on a broader studio setup — sharing learnings more widely.
- Targeted training around GitHub workflows (branching, PRs) will be needed as more people adopt this approach.
- Teams shouldn't wait for formal training — start experimenting now with low-risk tasks.

HONEST CAVEATS:
- This approach is early/experimental — not a finished playbook
- Haven't tested on legacy codebases (20+ year old systems) — AI tools do better with modern stacks
- AI-generated code from scratch is reasonably clean; harder when retrofitting existing codebases
- We don't consider ourselves experts — we just forced ourselves into the tools because it was more efficient
`;

async function chatWithKnowledge(history) {
  if (!AZURE_RESPONSES_URL || !AZURE_API_KEY) {
    return { answer: 'AI chat is not configured. Please set AZURE_OPENAI_ENDPOINT and AZURE_OPENAI_API_KEY environment variables.', suggestions: [] };
  }
  // Build input: interleave prior turns so the model has context
  const input = history.map(m => `${m.role === 'user' ? 'Visitor' : 'Us'}: ${m.content}`).join('\n');
  const text = await azureRequest({
    model: AZURE_MODEL,
    instructions: FAQ_KNOWLEDGE,
    input,
    max_output_tokens: 250,
  });
  if (!text) return { answer: 'Hmm, I\'m not sure about that one. Ping Vivek or Xi directly — they\'ll know.', suggestions: [] };

  // Parse out SUGGESTIONS line
  const match = text.match(/\nSUGGESTIONS:\s*(\[.*?\])\s*$/s);
  let answer = text;
  let suggestions = [];
  if (match) {
    answer = text.slice(0, match.index).trim();
    try { suggestions = JSON.parse(match[1]); } catch {}
  }
  return { answer, suggestions };
}

async function generateSummaries() {
  if (!AZURE_RESPONSES_URL || !AZURE_API_KEY) return null;
  if (responses.length < 2) return null;

  const q2answers = responses.map(r => r.q2).filter(Boolean).join('\n');
  const q3answers = responses.map(r => r.q3).filter(Boolean).join(('\n'));
  if (!q2answers && !q3answers) return null;

  const instructions = `You are synthesizing live audience responses at a design conference.
Given answers to two questions, write a 2-sentence summary for each that captures what the room collectively said.
Be specific, punchy, and insightful. Write in present tense. Capture the real signal — not generic platitudes.
Return ONLY valid JSON: { "q2": "2-sentence summary", "q3": "2-sentence summary" }`;

  const input = `Q2: "What is your single biggest challenge as we shift to designing with AI?"
Answers:
${q2answers}

Q3: "What would most change your workflow right now?"
Answers:
${q3answers}`;

  const text = await azureRequest({
    model: AZURE_MODEL,
    instructions,
    input,
    text: { format: { type: 'json_object' } },
    max_output_tokens: 400,
  });

  if (!text) return null;
  try {
    const result = JSON.parse(text);
    console.log('Summaries generated');
    return result;
  } catch (e) {
    console.error('Summary parse error:', e.message);
    return null;
  }
}

// Proxy a request to Azure Functions, pipe response back
function proxyToAzure(method, path, bodyObj, res) {
  const parsed = url.parse(AZURE_FUNCTIONS_URL + path);
  const bodyStr = bodyObj ? JSON.stringify(bodyObj) : '';
  const headers = { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(bodyStr) };
  const req = https.request({ hostname: parsed.hostname, path: parsed.path, method, headers }, upstream => {
    let data = '';
    upstream.on('data', c => data += c);
    upstream.on('end', () => {
      res.writeHead(upstream.statusCode, { 'Content-Type': 'application/json' });
      res.end(data);
    });
  });
  req.on('error', e => { console.error('[proxy] error:', e.message); res.writeHead(502); res.end('{}'); });
  if (bodyStr) req.write(bodyStr);
  req.end();
}

// Debounced theme refresh — runs 2s after last submission
function scheduleThemeRefresh() {
  clearTimeout(themeDebounce);
  themeDebounce = setTimeout(async () => {
    const [themes, summaries] = await Promise.all([extractThemes(), generateSummaries()]);
    if (themes) { latestThemes = themes; broadcast({ type: 'themes', themes }); }
    if (summaries) { latestSummaries = summaries; broadcast({ type: 'summaries', summaries }); }
  }, 2000);
}

http.createServer(async (req, res) => {
  const parsed = url.parse(req.url);
  const pathname = parsed.pathname;

  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return; }

  // ── /api/* — proxy to Azure Functions when AZURE_FUNCTIONS_URL is set ──
  if (pathname === '/api/submit' && req.method === 'POST') {
    const body = await parseBody(req);
    if (AZURE_FUNCTIONS_URL) { proxyToAzure('POST', '/api/submit', body, res); return; }
    const entry = { id: Date.now(), q1: body.q1 || '', q2: body.q2 || '', q3: body.q3 || '' };
    responses.push(entry);
    broadcast({ type: 'response', entry, total: responses.length });
    scheduleThemeRefresh();
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
    return;
  }

  if (pathname === '/api/responses' && req.method === 'GET') {
    if (AZURE_FUNCTIONS_URL) { proxyToAzure('GET', '/api/responses', null, res); return; }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ responses, summaries: latestSummaries }));
    return;
  }

  if (pathname === '/api/reset' && req.method === 'POST') {
    if (AZURE_FUNCTIONS_URL) { proxyToAzure('POST', '/api/reset', {}, res); return; }
    responses.length = 0;
    latestThemes = null;
    latestSummaries = null;
    clearTimeout(themeDebounce);
    broadcast({ type: 'reset' });
    res.writeHead(200); res.end(JSON.stringify({ ok: true }));
    return;
  }

  // SSE stream
  if (pathname === '/events') {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      'Connection': 'keep-alive',
    });
    res.write(`data: ${JSON.stringify({ type: 'init', responses, themes: latestThemes, summaries: latestSummaries })}\n\n`);
    sseClients.push(res);
    req.on('close', () => {
      const i = sseClients.indexOf(res);
      if (i !== -1) sseClients.splice(i, 1);
    });
    return;
  }

  // Submit response
  if (pathname === '/submit' && req.method === 'POST') {
    const body = await parseBody(req);
    const entry = { id: Date.now(), q1: body.q1 || '', q2: body.q2 || '', q3: body.q3 || '' };
    responses.push(entry);
    broadcast({ type: 'response', entry, total: responses.length });
    scheduleThemeRefresh();
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
    return;
  }

  // Reset
  if (pathname === '/reset' && req.method === 'POST') {
    responses.length = 0;
    latestThemes = null;
    latestSummaries = null;
    clearTimeout(themeDebounce);
    broadcast({ type: 'reset' });
    res.writeHead(200); res.end(JSON.stringify({ ok: true }));
    return;
  }

  // Force theme refresh
  if (pathname === '/refresh-themes' && req.method === 'POST') {
    const themes = await extractThemes();
    if (themes) { latestThemes = themes; broadcast({ type: 'themes', themes }); }
    res.writeHead(200); res.end(JSON.stringify({ themes }));
    return;
  }

  // QnA page
  if (pathname === '/qna') {
    fs.readFile(path.join(DIR, 'qna.html'), (err, data) => {
      if (err) { res.writeHead(404); res.end('Not found'); return; }
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end(data);
    });
    return;
  }

  // Emoji matcher — given free-text food, return best emoji + label
  if (pathname === '/api/emoji' && req.method === 'POST') {
    const body = await parseBody(req);
    const food = (body.food || '').trim();
    if (!food) { res.writeHead(400); res.end(JSON.stringify({ error: 'No food' })); return; }
    try {
      const result = await azureRequest({
        model: AZURE_MODEL,
        input: `Return ONLY a single emoji followed by a short label for this food: "${food}". Format: <emoji> <label>. Examples: 🍕 Pizza, 🍜 Pho, 🥙 Falafel wrap. No other text.`,
        max_output_tokens: 30,
      });
      const text = (result?.output?.[0]?.content?.[0]?.text || result?.choices?.[0]?.message?.content || '').trim();
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ result: text || `🍽️ ${food}` }));
    } catch (e) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ result: `🍽️ ${food}` }));
    }
    return;
  }

  // AI Chat endpoint
  if (pathname === '/chat' && req.method === 'POST') {
    const body = await parseBody(req);
    // Accept either {question} (legacy) or {history: [{role,content}]}
    let history = body.history;
    if (!history) {
      const question = (body.question || '').trim();
      if (!question) { res.writeHead(400); res.end(JSON.stringify({ error: 'No question' })); return; }
      history = [{ role: 'user', content: question }];
    }
    const result = await chatWithKnowledge(history);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(result));
    return;
  }

  // FAQ page
  if (pathname === '/faq') {
    fs.readFile(path.join(DIR, 'faq.html'), (err, data) => {
      if (err) { res.writeHead(404); res.end('Not found'); return; }
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end(data);
    });
    return;
  }

  // Apollo demo SPA — serve index.html for any /apollo-demo/* path that isn't a file
  if (pathname.startsWith('/apollo-demo/') || pathname === '/apollo-demo') {
    const staticPath = path.join(DIR, pathname);
    if (fs.existsSync(staticPath) && fs.statSync(staticPath).isFile()) {
      const data = fs.readFileSync(staticPath);
      res.writeHead(200, { 'Content-Type': MIME[path.extname(staticPath)] || 'application/octet-stream' });
      res.end(data);
    } else if (fs.existsSync(staticPath) && fs.statSync(staticPath).isDirectory() && fs.existsSync(path.join(staticPath, 'index.html'))) {
      const data = fs.readFileSync(path.join(staticPath, 'index.html'));
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end(data);
    } else {
      const data = fs.readFileSync(path.join(DIR, 'apollo-demo/index.html'));
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end(data);
    }
    return;
  }

  // Static files
  const filePath = path.join(DIR, pathname === '/' ? 'index.html' : decodeURIComponent(pathname));
  fs.readFile(filePath, (err, data) => {
    if (err) { res.writeHead(404); res.end('Not found'); return; }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(filePath)] || 'application/octet-stream' });
    res.end(data);
  });

}).listen(PORT, '0.0.0.0', () => {
  const ip = getLocalIP();
  const hasAI = AZURE_RESPONSES_URL && AZURE_API_KEY;
  console.log(`\n  Main screen:   http://localhost:${PORT}`);
  console.log(`  Audience link: http://${ip}:${PORT}/qna`);
  console.log(`  API backend:   ${AZURE_FUNCTIONS_URL ? `↪ proxying to ${AZURE_FUNCTIONS_URL}` : '✓ local in-memory (set AZURE_FUNCTIONS_URL to proxy to Azure)'}`);
  console.log(`  AI themes:     ${hasAI ? `✓ enabled (${AZURE_MODEL})` : '✗ set AZURE_OPENAI_ENDPOINT + AZURE_OPENAI_API_KEY + AZURE_OPENAI_DEPLOYMENT to enable'}\n`);
});
