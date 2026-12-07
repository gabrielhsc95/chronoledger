import crypto, { type JsonWebKey, type KeyObject } from 'crypto';
import path from 'path';
import express, { type NextFunction, type Request, type Response } from 'express';
import * as dbLayer from './database';
import type { ProjectWithCurrentWeek, UpdateProjectInput } from '../shared/types';

export interface CloudflareJwtHeader {
  alg?: string;
  kid?: string;
  typ?: string;
}

export interface CloudflareJwtPayload {
  iss?: string;
  aud?: string | string[];
  exp?: number;
  nbf?: number;
  sub?: string;
  email?: string;
  [key: string]: unknown;
}

interface CloudflareCertsResponse {
  keys?: Array<JsonWebKey & { kid?: string; kty?: string }>;
  public_certs?: Array<{ kid?: string; cert?: string }>;
}

declare global {
  namespace Express {
    interface Request {
      cfAccessClaims?: CloudflareJwtPayload;
    }
  }
}

const app = express();
const PORT = Number(process.env.PORT) || 3000;

function normalizeTeamDomain(raw: string | undefined): string {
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

let cachedKeysByKid = new Map<string, KeyObject>();
let cacheExpiresAt = 0;
let lastRefreshAt = 0;
let inflightKeyFetch: Promise<Map<string, KeyObject>> | null = null;

async function fetchCloudflarePublicKeys(forceRefresh = false): Promise<Map<string, KeyObject>> {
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
    const body = (await res.json()) as CloudflareCertsResponse;
    const nextMap = new Map<string, KeyObject>();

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

function decodeJwtSegment<T>(segment: string): T {
  const json = Buffer.from(segment, 'base64url').toString('utf8');
  return JSON.parse(json) as T;
}

async function verifyCloudflareJwt(token: string | undefined): Promise<CloudflareJwtPayload | null> {
  if (!token || typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 3 || !parts[0] || !parts[1] || !parts[2]) return null;

  let header: CloudflareJwtHeader;
  let payload: CloudflareJwtPayload;
  try {
    header = decodeJwtSegment<CloudflareJwtHeader>(parts[0]);
    payload = decodeJwtSegment<CloudflareJwtPayload>(parts[1]);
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

function sendRouteError(res: Response, err: unknown): void {
  if (err instanceof dbLayer.HttpError) {
    res.status(err.status).json({ error: err.message });
    return;
  }
  const status = typeof (err as { status?: unknown })?.status === 'number'
    ? (err as { status: number }).status
    : 500;
  const message = err instanceof Error && err.message ? err.message : 'Internal server error';
  res.status(status).json({ error: message });
}

// Internal healthcheck endpoint (before auth middleware for Docker healthchecks)
app.get('/healthz', (_req: Request, res: Response) => {
  res.json({ ok: true });
});

if (CF_AUTH_ENABLED) {
  console.log(`Cloudflare Access JWT verification enabled (issuer: ${CF_ISSUER})`);
  app.use(async (req: Request, res: Response, next: NextFunction) => {
    try {
      const token = req.get('Cf-Access-Jwt-Assertion');
      const claims = await verifyCloudflareJwt(token);
      if (!claims) {
        res.status(401).json({ error: 'Unauthorized' });
        return;
      }
      req.cfAccessClaims = claims;
      next();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error('Cloudflare Access verification error:', msg);
      res.status(401).json({ error: 'Unauthorized' });
    }
  });
} else {
  console.log('Cloudflare Access JWT verification disabled (local dev mode)');
}

app.use(express.json());

// Validate hex color (#RGB or #RRGGBB)
function normalizeColor(color: unknown): string | null {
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
app.get('/api/projects', (req: Request, res: Response) => {
  try {
    const clientNow = req.get('X-Client-Now');
    const includeInactive = req.query.include_inactive === '1' || req.query.all === 'true';
    const result = dbLayer.getProjectsWithCurrentLedger(clientNow, includeInactive);
    const projects: ProjectWithCurrentWeek[] = result.projects.map((p) => ({
      ...p,
      current_year: result.current_week.year,
      current_week: result.current_week.week
    }));
    res.json(projects);
  } catch (err) {
    sendRouteError(res, err);
  }
});

// 5a. POST /api/projects
app.post('/api/projects', (req: Request, res: Response) => {
  try {
    const clientNow = req.get('X-Client-Now');
    const { name, default_weekly_goal_minutes, color, is_active } = (req.body ?? {}) as Record<string, unknown>;

    if (!name || typeof name !== 'string' || !name.trim()) {
      res.status(400).json({ error: 'Project name is required' });
      return;
    }

    const goalMinutes = Number(default_weekly_goal_minutes);
    if (!Number.isInteger(goalMinutes) || goalMinutes < 0) {
      res.status(400).json({ error: 'default_weekly_goal_minutes must be a non-negative integer' });
      return;
    }

    const normalizedColor = color ? normalizeColor(color) : '#3b82f6';
    if (!normalizedColor) {
      res.status(400).json({ error: 'Invalid hex color format (expected #RRGGBB)' });
      return;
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
    sendRouteError(res, err);
  }
});

// 5b. PUT /api/projects and PUT /api/projects/:id
function handleUpdateProject(req: Request, res: Response): void {
  try {
    const clientNow = req.get('X-Client-Now');
    const body = (req.body ?? {}) as Record<string, unknown>;
    const id = Number(req.params.id || body.id);
    if (!Number.isInteger(id) || id <= 0) {
      res.status(400).json({ error: 'Valid project id is required' });
      return;
    }

    const { name, default_weekly_goal_minutes, color, is_active } = body;
    const payload: UpdateProjectInput = {};

    if (name !== undefined) {
      if (typeof name !== 'string' || !name.trim()) {
        res.status(400).json({ error: 'Project name cannot be empty' });
        return;
      }
      payload.name = name.trim();
    }

    if (default_weekly_goal_minutes !== undefined) {
      const goalMinutes = Number(default_weekly_goal_minutes);
      if (!Number.isInteger(goalMinutes) || goalMinutes < 0) {
        res.status(400).json({ error: 'default_weekly_goal_minutes must be a non-negative integer' });
        return;
      }
      payload.default_weekly_goal_minutes = goalMinutes;
    }

    if (color !== undefined) {
      const normalizedColor = normalizeColor(color);
      if (!normalizedColor) {
        res.status(400).json({ error: 'Invalid hex color format (expected #RRGGBB)' });
        return;
      }
      payload.color = normalizedColor;
    }

    if (is_active !== undefined) {
      payload.is_active = Boolean(is_active);
    }

    const updated = dbLayer.updateProject(id, payload, clientNow);
    if (!updated) {
      res.status(404).json({ error: 'Project not found' });
      return;
    }

    res.json(updated);
  } catch (err) {
    sendRouteError(res, err);
  }
}

app.put('/api/projects/:id', handleUpdateProject);
app.put('/api/projects', handleUpdateProject);

// GET /api/entries (for Settings Database Table View)
app.get('/api/entries', (_req: Request, res: Response) => {
  try {
    const entries = dbLayer.getAllTimeEntries();
    res.json(entries);
  } catch (err) {
    sendRouteError(res, err);
  }
});

// 2. POST /api/entries
app.post('/api/entries', (req: Request, res: Response) => {
  try {
    const clientNow = req.get('X-Client-Now');
    const { project_id, start_time, end_time, notes } = (req.body ?? {}) as Record<string, unknown>;

    const projectId = Number(project_id);
    if (!Number.isInteger(projectId) || projectId <= 0) {
      res.status(400).json({ error: 'Valid project_id is required' });
      return;
    }
    if (!start_time || typeof start_time !== 'string' || !start_time.trim()) {
      res.status(400).json({ error: 'start_time is required' });
      return;
    }

    const created = dbLayer.createTimeEntry(
      {
        project_id: projectId,
        start_time,
        end_time: typeof end_time === 'string' ? end_time : undefined,
        notes: notes !== undefined && notes !== null ? String(notes) : undefined
      },
      clientNow
    );

    res.status(201).json(created);
  } catch (err) {
    sendRouteError(res, err);
  }
});

// 6a. PUT /api/entries/:id
app.put('/api/entries/:id', (req: Request, res: Response) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      res.status(400).json({ error: 'Valid entry id is required' });
      return;
    }

    const { project_id, start_time, end_time, notes } = (req.body ?? {}) as Record<string, unknown>;
    const updated = dbLayer.updateTimeEntry(id, {
      project_id: project_id !== undefined ? Number(project_id) : undefined,
      start_time: start_time !== undefined ? String(start_time) : undefined,
      end_time: end_time !== undefined ? String(end_time) : undefined,
      notes: notes !== undefined ? String(notes ?? '') : undefined
    });

    if (!updated) {
      res.status(404).json({ error: 'Time entry not found' });
      return;
    }

    res.json(updated);
  } catch (err) {
    sendRouteError(res, err);
  }
});

// 6b. DELETE /api/entries/:id
app.delete('/api/entries/:id', (req: Request, res: Response) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      res.status(400).json({ error: 'Valid entry id is required' });
      return;
    }

    const deleted = dbLayer.deleteTimeEntry(id);
    if (!deleted) {
      res.status(404).json({ error: 'Time entry not found' });
      return;
    }

    res.json({ success: true, id });
  } catch (err) {
    sendRouteError(res, err);
  }
});

// 3. GET /api/week/:year/:week
app.get('/api/week/:year/:week', (req: Request, res: Response) => {
  try {
    const clientNow = req.get('X-Client-Now');
    const year = Number(req.params.year);
    const week = Number(req.params.week);

    const data = dbLayer.getWeeklyData(year, week, clientNow);
    if (!data) {
      res.status(400).json({ error: 'Invalid year or week number' });
      return;
    }

    res.json(data);
  } catch (err) {
    sendRouteError(res, err);
  }
});

// 4. GET /api/month/:year/:month
app.get('/api/month/:year/:month', (req: Request, res: Response) => {
  try {
    const year = Number(req.params.year);
    const month = Number(req.params.month);

    const data = dbLayer.getMonthlyData(year, month);
    if (!data) {
      res.status(400).json({ error: 'Invalid year or month' });
      return;
    }

    res.json(data);
  } catch (err) {
    sendRouteError(res, err);
  }
});

// Serve compiled frontend JS from dist/frontend and static HTML/CSS from frontend
const frontendDistDir = path.join(dbLayer.projectRoot, 'dist', 'frontend');
const frontendStaticDir = path.join(dbLayer.projectRoot, 'frontend');

app.use(express.static(frontendDistDir));
app.use(express.static(frontendStaticDir));

app.get('/month', (_req: Request, res: Response) => {
  res.sendFile(path.join(frontendStaticDir, 'month.html'));
});

app.get('/settings', (_req: Request, res: Response) => {
  res.sendFile(path.join(frontendStaticDir, 'settings.html'));
});

const server = app.listen(PORT, '0.0.0.0', () => {
  console.log(`ChronoLedger server listening on http://0.0.0.0:${PORT}`);
});

function shutdown(): void {
  server.close(() => {
    dbLayer.db.close();
    process.exit(0);
  });
}

process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
