const crypto = require('crypto');
const path = require('path');
const express = require('express');
const dbLayer = require('./database');

const app = express();
const PORT = Number(process.env.PORT) || 3000;

function normalizeTeamDomain(raw) {
  if (!raw || typeof raw !== 'string') return '';
  let domain = raw.trim().replace(/^https?:\/\//i, '').replace(/\/+$/, '');
  if (domain && !domain.includes('.')) {
    domain = `${domain}.cloudflareaccess.com`;
  }
  return domain.toLowerCase();
}

const CF_TEAM_DOMAIN = normalizeTeamDomain(process.env.CF_ACCESS_TEAM_DOMAIN);
const CF_AUD = (process.env.CF_ACCESS_AUD || '').trim();

if (Boolean(CF_TEAM_DOMAIN) !== Boolean(CF_AUD)) {
  throw new Error('Both CF_ACCESS_TEAM_DOMAIN and CF_ACCESS_AUD must be set together (or both left empty for local dev).');
}

const CF_AUTH_ENABLED = Boolean(CF_TEAM_DOMAIN && CF_AUD);
const CF_ISSUER = CF_AUTH_ENABLED ? `https://${CF_TEAM_DOMAIN}` : '';
const CF_CERTS_URL = CF_AUTH_ENABLED ? `${CF_ISSUER}/cdn-cgi/access/certs` : '';
const CF_CACHE_TTL_MS = 60 * 60 * 1000; // 1 hour
const CF_MIN_REFRESH_INTERVAL_MS = 60 * 1000; // 1 minute anti-flood on unknown kid

let cachedKeysByKid = new Map();
let cacheExpiresAt = 0;
let lastRefreshAt = 0;
let inflightKeyFetch = null;

async function fetchCloudflarePublicKeys(forceRefresh = false) {
  const now = Date.now();
  if (!forceRefresh && cachedKeysByKid.size > 0 && now < cacheExpiresAt) {
    return cachedKeysByKid;
  }
  if (forceRefresh && cachedKeysByKid.size > 0 && now - lastRefreshAt < CF_MIN_REFRESH_INTERVAL_MS) {
    return cachedKeysByKid;
  }
  if (inflightKeyFetch) {
    return inflightKeyFetch;
  }

  inflightKeyFetch = (async () => {
    const res = await fetch(CF_CERTS_URL, {
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(5000)
    });
    if (!res.ok) {
      throw new Error(`Failed to fetch Cloudflare Access certs (${res.status})`);
    }
    const body = await res.json();
    const nextMap = new Map();

    if (Array.isArray(body.keys)) {
      for (const jwk of body.keys) {
        if (jwk && jwk.kid && jwk.kty === 'RSA') {
          nextMap.set(jwk.kid, crypto.createPublicKey({ key: jwk, format: 'jwk' }));
        }
      }
    }
    if (Array.isArray(body.public_certs)) {
      for (const entry of body.public_certs) {
        if (entry && entry.kid && entry.cert && !nextMap.has(entry.kid)) {
          nextMap.set(entry.kid, crypto.createPublicKey(entry.cert));
        }
      }
    }
    if (nextMap.size === 0) {
      throw new Error('No usable signing keys returned by Cloudflare Access certs endpoint');
    }

    cachedKeysByKid = nextMap;
    lastRefreshAt = Date.now();
    cacheExpiresAt = lastRefreshAt + CF_CACHE_TTL_MS;
    return cachedKeysByKid;
  })();

  try {
    return await inflightKeyFetch;
  } finally {
    inflightKeyFetch = null;
  }
}

function decodeJwtSegment(segment) {
  const json = Buffer.from(segment, 'base64url').toString('utf8');
  return JSON.parse(json);
}

async function verifyCloudflareJwt(token) {
  if (!token || typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 3 || !parts[0] || !parts[1] || !parts[2]) return null;

  let header;
  let payload;
  try {
    header = decodeJwtSegment(parts[0]);
    payload = decodeJwtSegment(parts[1]);
  } catch {
    return null;
  }

  if (!header || header.alg !== 'RS256' || typeof header.kid !== 'string' || !header.kid) {
    return null;
  }

  if (!payload || payload.iss !== CF_ISSUER) {
    return null;
  }

  const audMatch = Array.isArray(payload.aud)
    ? payload.aud.includes(CF_AUD)
    : payload.aud === CF_AUD;
  if (!audMatch) {
    return null;
  }

  const nowSec = Math.floor(Date.now() / 1000);
  const clockSkewSec = 60;
  if (typeof payload.exp !== 'number' || nowSec >= payload.exp + clockSkewSec) {
    return null;
  }
  if (typeof payload.nbf === 'number' && nowSec < payload.nbf - clockSkewSec) {
    return null;
  }

  let keys = await fetchCloudflarePublicKeys(false);
  let publicKey = keys.get(header.kid);
  if (!publicKey) {
    keys = await fetchCloudflarePublicKeys(true);
    publicKey = keys.get(header.kid);
  }
  if (!publicKey) {
    return null;
  }

  const signingInput = Buffer.from(`${parts[0]}.${parts[1]}`, 'utf8');
  const signature = Buffer.from(parts[2], 'base64url');
  const valid = crypto.verify('RSA-SHA256', signingInput, publicKey, signature);
  return valid ? payload : null;
}

// Internal healthcheck endpoint (before auth middleware for Docker healthchecks)
app.get('/healthz', (req, res) => {
  res.json({ ok: true });
});

if (CF_AUTH_ENABLED) {
  console.log(`Cloudflare Access JWT verification enabled (issuer: ${CF_ISSUER})`);
  app.use(async (req, res, next) => {
    try {
      const token = req.get('Cf-Access-Jwt-Assertion');
      const claims = await verifyCloudflareJwt(token);
      if (!claims) {
        return res.status(401).json({ error: 'Unauthorized' });
      }
      req.cfAccessClaims = claims;
      return next();
    } catch (err) {
      console.error('Cloudflare Access verification error:', err.message);
      return res.status(401).json({ error: 'Unauthorized' });
    }
  });
} else {
  console.log('Cloudflare Access JWT verification disabled (local dev mode)');
}

app.use(express.json());

// Validate hex color (#RGB or #RRGGBB)
function normalizeColor(color) {
  if (typeof color !== 'string') return '#3b82f6';
  const trimmed = color.trim();
  if (/^#[0-9a-fA-F]{6}$/.test(trimmed)) return trimmed.toLowerCase();
  if (/^#[0-9a-fA-F]{3}$/.test(trimmed)) {
    const r = trimmed[1];
    const g = trimmed[2];
    const b = trimmed[3];
    return `#${r}${r}${g}${g}${b}${b}`.toLowerCase();
  }
  return null;
}

// 1. GET /api/projects
app.get('/api/projects', (req, res) => {
  try {
    const clientNow = req.get('X-Client-Now');
    const includeInactive = req.query.include_inactive === '1' || req.query.all === 'true';
    const result = dbLayer.getProjectsWithCurrentLedger(clientNow, includeInactive);
    const projects = result.projects.map((p) => ({
      ...p,
      current_year: result.current_week.year,
      current_week: result.current_week.week
    }));
    res.json(projects);
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message || 'Internal server error' });
  }
});

// 5a. POST /api/projects
app.post('/api/projects', (req, res) => {
  try {
    const clientNow = req.get('X-Client-Now');
    const { name, default_weekly_goal_minutes, color, is_active } = req.body || {};

    if (!name || typeof name !== 'string' || !name.trim()) {
      return res.status(400).json({ error: 'Project name is required' });
    }

    const goalMinutes = Number(default_weekly_goal_minutes);
    if (!Number.isInteger(goalMinutes) || goalMinutes < 0) {
      return res.status(400).json({ error: 'default_weekly_goal_minutes must be a non-negative integer' });
    }

    const normalizedColor = color ? normalizeColor(color) : '#3b82f6';
    if (!normalizedColor) {
      return res.status(400).json({ error: 'Invalid hex color format (expected #RRGGBB)' });
    }

    const created = dbLayer.createProject(
      {
        name: name.trim(),
        default_weekly_goal_minutes: goalMinutes,
        color: normalizedColor,
        is_active: is_active !== undefined ? Boolean(is_active) : true
      },
      clientNow
    );

    res.status(201).json(created);
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message || 'Internal server error' });
  }
});

// 5b. PUT /api/projects and PUT /api/projects/:id
function handleUpdateProject(req, res) {
  try {
    const clientNow = req.get('X-Client-Now');
    const id = Number(req.params.id || (req.body && req.body.id));
    if (!Number.isInteger(id) || id <= 0) {
      return res.status(400).json({ error: 'Valid project id is required' });
    }

    const { name, default_weekly_goal_minutes, color, is_active } = req.body || {};
    const payload = {};

    if (name !== undefined) {
      if (typeof name !== 'string' || !name.trim()) {
        return res.status(400).json({ error: 'Project name cannot be empty' });
      }
      payload.name = name.trim();
    }

    if (default_weekly_goal_minutes !== undefined) {
      const goalMinutes = Number(default_weekly_goal_minutes);
      if (!Number.isInteger(goalMinutes) || goalMinutes < 0) {
        return res.status(400).json({ error: 'default_weekly_goal_minutes must be a non-negative integer' });
      }
      payload.default_weekly_goal_minutes = goalMinutes;
    }

    if (color !== undefined) {
      const normalizedColor = normalizeColor(color);
      if (!normalizedColor) {
        return res.status(400).json({ error: 'Invalid hex color format (expected #RRGGBB)' });
      }
      payload.color = normalizedColor;
    }

    if (is_active !== undefined) {
      payload.is_active = Boolean(is_active);
    }

    const updated = dbLayer.updateProject(id, payload, clientNow);
    if (!updated) {
      return res.status(404).json({ error: 'Project not found' });
    }

    res.json(updated);
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message || 'Internal server error' });
  }
}

app.put('/api/projects/:id', handleUpdateProject);
app.put('/api/projects', handleUpdateProject);

// GET /api/entries (for Settings Database Table View)
app.get('/api/entries', (req, res) => {
  try {
    const entries = dbLayer.getAllTimeEntries();
    res.json(entries);
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message || 'Internal server error' });
  }
});

// 2. POST /api/entries
app.post('/api/entries', (req, res) => {
  try {
    const clientNow = req.get('X-Client-Now');
    const { project_id, start_time, end_time, notes } = req.body || {};

    const projectId = Number(project_id);
    if (!Number.isInteger(projectId) || projectId <= 0) {
      return res.status(400).json({ error: 'Valid project_id is required' });
    }
    if (!start_time || typeof start_time !== 'string' || !start_time.trim()) {
      return res.status(400).json({ error: 'start_time is required' });
    }

    const created = dbLayer.createTimeEntry(
      {
        project_id: projectId,
        start_time,
        end_time,
        notes
      },
      clientNow
    );

    res.status(201).json(created);
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message || 'Internal server error' });
  }
});

// 6a. PUT /api/entries/:id
app.put('/api/entries/:id', (req, res) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      return res.status(400).json({ error: 'Valid entry id is required' });
    }

    const { project_id, start_time, end_time, notes } = req.body || {};
    const updated = dbLayer.updateTimeEntry(id, {
      project_id,
      start_time,
      end_time,
      notes
    });

    if (!updated) {
      return res.status(404).json({ error: 'Time entry not found' });
    }

    res.json(updated);
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message || 'Internal server error' });
  }
});

// 6b. DELETE /api/entries/:id
app.delete('/api/entries/:id', (req, res) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      return res.status(400).json({ error: 'Valid entry id is required' });
    }

    const deleted = dbLayer.deleteTimeEntry(id);
    if (!deleted) {
      return res.status(404).json({ error: 'Time entry not found' });
    }

    res.json({ success: true, id });
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message || 'Internal server error' });
  }
});

// 3. GET /api/week/:year/:week
app.get('/api/week/:year/:week', (req, res) => {
  try {
    const clientNow = req.get('X-Client-Now');
    const year = Number(req.params.year);
    const week = Number(req.params.week);

    const data = dbLayer.getWeeklyData(year, week, clientNow);
    if (!data) {
      return res.status(400).json({ error: 'Invalid year or week number' });
    }

    res.json(data);
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message || 'Internal server error' });
  }
});

// 4. GET /api/month/:year/:month
app.get('/api/month/:year/:month', (req, res) => {
  try {
    const year = Number(req.params.year);
    const month = Number(req.params.month);

    const data = dbLayer.getMonthlyData(year, month);
    if (!data) {
      return res.status(400).json({ error: 'Invalid year or month' });
    }

    res.json(data);
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message || 'Internal server error' });
  }
});

// Serve static frontend files
const frontendDir = path.join(__dirname, '..', 'frontend');
app.use(express.static(frontendDir));

app.get('/month', (req, res) => {
  res.sendFile(path.join(frontendDir, 'month.html'));
});

app.get('/settings', (req, res) => {
  res.sendFile(path.join(frontendDir, 'settings.html'));
});

const server = app.listen(PORT, '0.0.0.0', () => {
  console.log(`ChronoLedger server listening on http://0.0.0.0:${PORT}`);
});

function shutdown() {
  server.close(() => {
    dbLayer.db.close();
    process.exit(0);
  });
}

process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
