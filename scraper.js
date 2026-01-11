#!/usr/bin/env node

// Requirements:
//   npm install playwright dotenv
//   npx playwright install chromium
//
// Mudslide CLI (manual auth first):
//   npx mudslide@latest login --cache $WHATSAPP_SESSION_PATH
// Per news item this script now runs (text only):
//   npx mudslide@latest send $WHATSAPP_RECIPIENT "<message>" --cache $WHATSAPP_SESSION_PATH

const fs = require('fs/promises');
const path = require('path');
const { chromium, errors: { TimeoutError } = {} } = require('playwright');
const { spawn } = require('child_process');
require('dotenv').config();

// ---- CONFIG (env-only) ----
const CONFIG = {
  websiteUrl: process.env.WEBSITE_URL,
  recipient: process.env.WHATSAPP_RECIPIENT,
  sessionPath: process.env.WHATSAPP_SESSION_PATH,
  lastNewsFile: process.env.LAST_NEWS_FILE,
  initRequest: process.env.INIT_REQUEST,
  timeoutMs: 45000,
  timeoutRetries: 10,
};

function requireEnv(name) {
  if (!CONFIG[name]) throw new Error(`Missing required env var: ${name}`);
}
['websiteUrl', 'recipient', 'sessionPath', 'lastNewsFile', 'initRequest'].forEach(requireEnv);

function log(msg) {
  console.log(`[${new Date().toISOString()}] ${msg}`);
}

function isTimeoutError(err) {
  if (!err) return false;
  if (TimeoutError && err instanceof TimeoutError) return true;
  return typeof err.message === 'string' && err.message.toLowerCase().includes('timeout');
}

async function retryOnTimeout(action, label) {
  const maxAttempts = (CONFIG.timeoutRetries || 0) + 1;
  let attempt = 0;
  while (attempt < maxAttempts) {
    attempt += 1;
    try {
      return await action();
    } catch (err) {
      if (!isTimeoutError(err) || attempt >= maxAttempts) throw err;
      log(`Timeout during ${label} (attempt ${attempt}/${maxAttempts}); retrying...`);
    }
  }
}

// Read saved last id if present; return '' otherwise
async function getSavedLastId(filePath) {
  try {
    const data = await fs.readFile(filePath, 'utf8');
    return data.trim();
  } catch (err) {
    if (err.code === 'ENOENT') {
      log(`last_news file not found (will create after send): ${filePath}`);
      return '';
    }
    throw err;
  }
}

// Save last id (creates file if needed)
async function saveLastId(filePath, id) {
  log(`Saving last id to ${filePath}: "${id}"`);
  await fs.writeFile(filePath, String(id).trim(), 'utf8');
}

// Sanitize HTML-ish text: remove tags, extract href URLs
function sanitizeText(htmlish) {
  if (!htmlish) return '';
  const hrefs = [];
  const hrefRegex = /href\s*=\s*["']([^"']+)["']/gi;
  let m;
  while ((m = hrefRegex.exec(htmlish))) {
    hrefs.push(m[1]);
  }
  const noTags = htmlish.replace(/<[^>]+>/g, '');
  if (hrefs.length) {
    return `${noTags}\n${hrefs.map((u) => u.trim()).join('\n')}`.trim();
  }
  return noTags.trim();
}

// Build caption for one news item (text only)
function buildCaption(item) {
  const paragraphs = [];
  if (Array.isArray(item.contentSi)) {
    item.contentSi.forEach((c) => {
      if (c.type === 'text' && c.data) {
        const clean = sanitizeText(c.data);
        if (clean) paragraphs.push(clean);
      } else if (c.type === 'image' && c.data) {
        const clean = sanitizeText(c.data);
        if (clean) paragraphs.push(`🖼️ ${clean}`);
      }
    });
  }

  const reactions = item.reactions || {};
  const reactionLine = `👍: ${reactions.like || 0}, ♥: ${reactions.love || 0}, 😂: ${reactions.haha || 0}, 😲: ${reactions.wow || 0}, 😡: ${reactions.angry || 0}`;

  const lines = [];
  lines.push(`📰 *${item.titleSi || 'ප්‍රවෘත්තිය'}* 📰`);
  if (paragraphs.length) {
    lines.push('');
    lines.push(...paragraphs);
  }
  lines.push('');
  lines.push(reactionLine);
  if (item.published) {
    lines.push(`ප්‍රකාශිත: ${item.published}`);
  }

  return lines.join('\n').trim();
}

// Send text via mudslide CLI
async function sendTextWithCLI(message, contextLabel = '') {
  return new Promise((resolve, reject) => {
    const args = [
      'mudslide@latest',
      'send',
      CONFIG.recipient,
      message,
      '--cache',
      CONFIG.sessionPath,
    ];

    log(`Sending text via mudslide CLI ${contextLabel ? `(${contextLabel})` : ''}...`);
    const child = spawn('npx', args, { stdio: 'inherit' });

    child.on('error', (err) => {
      log(`mudslide CLI error ${contextLabel ? `(${contextLabel})` : ''}: ${err.message}`);
      reject(err);
    });
    child.on('exit', (code) => {
      if (code === 0) {
        log(`mudslide CLI completed ${contextLabel ? `(${contextLabel})` : ''} with exit code 0`);
        return resolve();
      }
      reject(new Error(`mudslide CLI exited with code ${code} ${contextLabel ? `(${contextLabel})` : ''}`));
    });
  });
}

// Get news JSON by intercepting INIT_REQUEST POST
async function fetchNewsJSON(page) {
  log('Waiting for INIT_REQUEST response...');
  const resp = await retryOnTimeout(
    () => page.waitForResponse(
      (r) => r.request().method() === 'POST' && r.url().includes(CONFIG.initRequest),
      { timeout: CONFIG.timeoutMs }
    ),
    'INIT_REQUEST response'
  );
  log(`INIT_REQUEST captured: ${resp.url()}`);
  const json = await resp.json();
  return json;
}

// Determine indices to process (bottom→top) based on saved id, scanning top→bottom first
function computeProcessIndices(newsArr, savedLastId) {
  const indices = [];
  if (!newsArr.length) return indices;

  let matchIndex = -1;
  if (savedLastId) {
    matchIndex = newsArr.findIndex((n) => String(n.id) === String(savedLastId));
  }

  if (matchIndex > 0) {
    // process from the item just before the match up to the top (older->newer: bottom->top)
    for (let i = matchIndex - 1; i >= 0; i--) indices.push(i);
  } else if (matchIndex === 0) {
    // saved id is already the top item: nothing new
    return indices; // empty
  } else {
    // not found or no saved id: process whole array bottom->top
    for (let i = newsArr.length - 1; i >= 0; i--) indices.push(i);
  }

  return indices;
}

// Main workflow
async function main() {
  log('Launching browser');
  const browser = await chromium.launch({
    headless: true,
    args: ['--no-sandbox', '--disable-setuid-sandbox'],
  });
  const context = await browser.newContext({
    userAgent: 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Safari/537.36',
  });
  const page = await context.newPage();

  try {
    log('Reading saved last id');
    const savedLastId = await getSavedLastId(CONFIG.lastNewsFile);
    log(`Saved last id: "${savedLastId}"`);

    log(`Navigating to ${CONFIG.websiteUrl}`);
    await retryOnTimeout(
      () => page.goto(CONFIG.websiteUrl, { waitUntil: 'domcontentloaded', timeout: CONFIG.timeoutMs }),
      `page.goto ${CONFIG.websiteUrl}`
    );

    const data = await fetchNewsJSON(page);
    const newsArr = data?.verticalNews?.NEWS || [];
    log(`Fetched ${newsArr.length} news items from API`);

    if (!newsArr.length) {
      log('No news items found; exiting');
      await browser.close();
      return;
    }

    const processIndices = computeProcessIndices(newsArr, savedLastId);
    if (!processIndices.length) {
      log('No new items to process; exiting.');
      await saveLastId(CONFIG.lastNewsFile, newsArr[0].id); // ensure file exists with current top
      await browser.close();
      return;
    }

    log(`Processing ${processIndices.length} news items (oldest to newest)`);

    for (const idx of processIndices) {
      const item = newsArr[idx];
      if (!item || !item.titleSi) {
        log(`Skipping index ${idx} due to missing title`);
        continue;
      }

      const caption = buildCaption(item);
      log(`Built text for id ${item.id} (len ${caption.length})`);

      await sendTextWithCLI(caption, `id ${item.id}`);
    }

    // After processing, save the current top-most id
    if (newsArr[0]?.id) {
      await saveLastId(CONFIG.lastNewsFile, newsArr[0].id);
    }

    log('All done.');
  } catch (err) {
    console.error('Error:', err);
    process.exitCode = 1;
  } finally {
    log('Closing browser');
    await browser.close();
  }
}

// Run
if (require.main === module) {
  main();
}