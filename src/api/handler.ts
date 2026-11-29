import { and, desc, eq, inArray, like, notLike, or, sql } from 'drizzle-orm';
import { randomUUID } from 'crypto';
import { existsSync, readFileSync, writeFileSync, mkdirSync, unlinkSync, renameSync } from 'fs';
import { join, extname } from 'path';
import { homedir } from 'os';
import type { KitchenPluginContext } from './types-kitchen';
import { initializeDatabase, encryptCredentials, decryptCredentials } from '../db';
import * as schema from '../db/schema';
import { createAllDrivers, createDriver, getPlatforms, type BackendSources, type PostContent } from '../drivers';
import { getPostizIntegrations, postizDeletePost, postizListPosts } from '../drivers/postiz-backend';
import { shouldCascadeToPostiz } from './postiz-cascade-policy';
import { buildAuditRow, diffFields, parseActor, recordAudit } from './post-audit';
import { selectNextBasePhotos, getRotationStatus } from './base-photo-rotation';
import { mediaResponseFields } from './media-response';
import { startGenerationJob, startPromptGenerationJob, getJob } from '../generation/runner';
import type { GenerationRequest } from '../generation/types';
import { syncPostMetrics, syncPostsBatch } from '../analytics/sync';
import { ensureThumb, thumbPath, thumbStat } from '../lib/thumbnails';
import { normalizeCropPreset, optimizeImageForSocial, webSafeMediaUrl, webDerivativePath, MediaTooLargeError } from '../lib/image-fit';
import type {
  ApiError,
  PaginatedResponse,
  PostCreateRequest,
  PostResponse,
  SocialAccountCreateRequest,
  SocialAccountResponse,
} from '../types';

export type PluginRequest = {
  method: string;
  path: string;
  query: Record<string, string | undefined>;
  headers: Record<string, string | undefined>;
  body: unknown;
};

export type PluginResponse = {
  status?: number;
  headers?: Record<string, string>;
  data?: unknown;
};

function apiError(status: number, error: string, message: string, details?: unknown): PluginResponse {
  const payload: ApiError = { error, message, details };
  return { status, data: payload };
}

function parsePagination(query: Record<string, string | undefined>) {
  const limit = Math.min(parseInt(query.limit || '20', 10) || 20, 100);
  const offset = parseInt(query.offset || '0', 10) || 0;
  return { limit, offset };
}

function getTeamId(req: PluginRequest): string {
  return req.query.team || req.query.teamId || req.headers['x-team-id'] || 'default';
}

function getUserId(req: PluginRequest): string {
  return req.headers['x-user-id'] || 'system';
}

/* ================================================================== */
/*  Backend sources — build from request context                       */
/* ================================================================== */

async function getBackendSources(req: PluginRequest, teamId: string): Promise<BackendSources> {
  const sources: BackendSources = {};

  // Kitchen base URL for resolving local media paths during Postiz uploads.
  // Derive it from the request/proxy headers, not process env.
  const proto = req.headers['x-forwarded-proto'] || 'http';
  const host = req.headers['x-forwarded-host'] || req.headers['host'] || 'localhost:7777';
  sources.kitchenBaseUrl = `${proto}://${host}`;

  // Postiz — check header first, then fall back to DB-stored config
  const postizKey = req.query.postizApiKey || req.headers['x-postiz-api-key'];
  if (postizKey) {
    const baseUrl = req.query.postizBaseUrl || req.headers['x-postiz-base-url'] || 'https://api.postiz.com/public/v1';
    sources.postiz = { apiKey: postizKey, baseUrl: baseUrl.replace(/\/+$/, '') };
  } else {
    // Fall back to DB-stored Postiz config (set via Accounts tab "Save & Detect")
    try {
      const { db } = initializeDatabase(teamId);
      const rows = db
        .select()
        .from(schema.pluginConfig)
        .where(and(eq(schema.pluginConfig.teamId, teamId), eq(schema.pluginConfig.key, 'postiz')))
        .all();
      if (rows.length > 0) {
        const parsed = JSON.parse(rows[0].value);
        if (parsed.apiKey) {
          sources.postiz = {
            apiKey: String(parsed.apiKey),
            baseUrl: String(parsed.baseUrl || 'https://api.postiz.com/public/v1').replace(/\/+$/, ''),
          };
        }
      }
    } catch { /* ignore DB read failures */ }
  }

  // Gateway channels
  try {
    const configPath = join(homedir(), '.openclaw', 'openclaw.json');
    const configPath5 = join(homedir(), '.openclaw', 'openclaw.json5');
    const actualPath = existsSync(configPath) ? configPath : existsSync(configPath5) ? configPath5 : null;
    if (actualPath) {
      const raw = readFileSync(actualPath, 'utf8');
      // Try plain JSON first; only strip comments (string-safe) if that fails
      let cfg: any;
      try {
        cfg = JSON.parse(raw);
      } catch {
        // Strip line comments only when NOT inside a JSON string.
        // Walk char by char to respect quoted regions.
        let cleaned = '';
        let inStr = false;
        let escape = false;
        for (let i = 0; i < raw.length; i++) {
          const ch = raw[i];
          if (escape) { cleaned += ch; escape = false; continue; }
          if (inStr) {
            if (ch === '\\') { escape = true; cleaned += ch; continue; }
            if (ch === '"') inStr = false;
            cleaned += ch;
            continue;
          }
          if (ch === '"') { inStr = true; cleaned += ch; continue; }
          if (ch === '/' && raw[i + 1] === '/') {
            // Skip to end of line
            while (i < raw.length && raw[i] !== '\n') i++;
            cleaned += '\n';
            continue;
          }
          if (ch === '/' && raw[i + 1] === '*') {
            i += 2;
            while (i < raw.length && !(raw[i] === '*' && raw[i + 1] === '/')) i++;
            i++; // skip the closing '/'
            continue;
          }
          cleaned += ch;
        }
        cfg = JSON.parse(cleaned);
      }
      const plugins = cfg?.plugins?.entries || {};
      const channels: string[] = [];
      if (plugins.discord?.enabled) channels.push('discord');
      if (plugins.telegram?.enabled) channels.push('telegram');
      sources.gatewayChannels = channels;
    }
  } catch { /* ignore */ }

  // Stored accounts (decrypt credentials)
  try {
    const { db } = initializeDatabase(teamId);
    const accounts = db
      .select()
      .from(schema.socialAccounts)
      .where(and(eq(schema.socialAccounts.teamId, teamId), eq(schema.socialAccounts.isActive, true)))
      .all();

    sources.storedAccounts = accounts.map((a) => ({
      platform: a.platform,
      credentials: decryptCredentials(a.credentials) as any,
    }));
  } catch { /* ignore */ }

  // Pre-fetch Postiz integrations so createAllDrivers can create per-account drivers
  if (sources.postiz) {
    try {
      sources._postizIntegrations = await getPostizIntegrations(sources.postiz);
    } catch { /* ignore — drivers will fall back to lazy fetch */ }
  }

  return sources;
}

/* ================================================================== */
/*  Request router                                                     */
/* ================================================================== */

export async function handleRequest(req: PluginRequest, ctx: KitchenPluginContext): Promise<PluginResponse> {
  const teamId = getTeamId(req);

  // ---- /drivers (list all platform drivers with status) ----
  if (req.path === '/drivers' && req.method === 'GET') {
    try {
      const sources = await getBackendSources(req, teamId);
      const drivers = createAllDrivers(sources);

      const results = await Promise.all(
        drivers.map(async (d) => {
          const status = await d.getStatus();
          const caps = d.getCapabilities();
          return {
            platform: d.platform,
            label: d.label,
            icon: d.icon,
            ...status,
            capabilities: caps,
          };
        })
      );

      return { status: 200, data: { drivers: results } };
    } catch (error: any) {
      return apiError(500, 'DRIVER_ERROR', error?.message || 'Failed to load drivers');
    }
  }

  // ---- /drivers/:platform/status ----
  if (req.path.match(/^\/drivers\/([^/]+)\/status$/) && req.method === 'GET') {
    const platform = req.path.split('/')[2];
    const sources = await getBackendSources(req, teamId);
    const driver = createDriver(platform, {
      postiz: sources.postiz,
      gateway: sources.gatewayChannels?.includes(platform) ? { channel: platform } : undefined,
      direct: sources.storedAccounts?.find((a) => a.platform === platform)?.credentials as any,
    });
    if (!driver) return apiError(404, 'NOT_FOUND', `No driver for platform: ${platform}`);

    const status = await driver.getStatus();
    const caps = driver.getCapabilities();
    return { status: 200, data: { platform, ...status, capabilities: caps } };
  }

  // ---- /publish (unified multi-platform publish) ----
  if (req.path === '/publish' && req.method === 'POST') {
    const body = req.body as {
      content: string;
      platforms: string[];
      mediaUrls?: string[];
      scheduledAt?: string;
      integrationId?: string; // optional: target a specific Postiz integration
      settings?: Record<string, Record<string, unknown>>; // per-platform settings
      postId?: string;
    };

    if (!body?.content || !body?.platforms?.length) {
      return apiError(400, 'VALIDATION_ERROR', 'content and platforms[] are required');
    }

    const sources = await getBackendSources(req, teamId);
    const results: Array<{ platform: string; success: boolean; postId?: string; error?: string; backend?: string; integrationId?: string }> = [];

    // Layer 2 — never send an over-cap image to Postiz. Swap our own oversized
    // media for a cached web derivative; non-our-media urls pass through.
    const { db: pubResolveDb } = initializeDatabase(teamId);
    let safeMediaUrls: string[] = body.mediaUrls || [];
    try {
      safeMediaUrls = await Promise.all((body.mediaUrls || []).map(async (u) => {
        const m = String(u).match(/\/media\/([a-f0-9-]+)\/file/);
        if (!m) return u;
        const [row] = pubResolveDb.select().from(schema.media)
          .where(and(eq(schema.media.id, m[1]), eq(schema.media.teamId, teamId))).all();
        if (!row?.url) return u;
        return webSafeMediaUrl(teamId, { id: row.id, filename: row.filename, url: row.url });
      }));
    } catch (e: any) {
      if (e instanceof MediaTooLargeError) {
        return { status: 207, data: { results: body.platforms.map((p) => ({ platform: p, success: false, error: e.message, backend: 'postiz' })) } };
      }
      throw e;
    }

    for (const platform of body.platforms) {
      // If caller pinned an integrationId, create a driver that targets it directly
      let driverConfig: import('../drivers').DriverConfig = {
        postiz: sources.postiz
          ? {
              apiKey: sources.postiz.apiKey,
              baseUrl: sources.postiz.baseUrl,
              integrationId: body.integrationId || undefined,
            }
          : undefined,
        gateway: sources.gatewayChannels?.includes(platform) ? { channel: platform } : undefined,
        direct: sources.storedAccounts?.find((a) => a.platform === platform)?.credentials as any,
      };
      const driver = createDriver(platform, driverConfig);

      if (!driver) {
        results.push({ platform, success: false, error: `No driver for ${platform}` });
        continue;
      }

      const status = await driver.getStatus();
      if (!status.connected) {
        results.push({ platform, success: false, error: `Not connected`, backend: status.backend });
        continue;
      }

      const postContent: PostContent = {
        text: body.content,
        mediaUrls: safeMediaUrls,
        scheduledAt: body.scheduledAt,
        settings: body.settings?.[platform],
      };

      const result = await driver.publish(postContent);
      results.push({
        platform,
        success: result.success,
        postId: result.postId,
        error: result.error,
        backend: status.backend,
        integrationId: status.integrationId,
      });
      // Record publish history if we have an internal post ID and Postiz returned a post ID
      if (body.postId && result.success && result.postId) {
        try {
          const { db: pubDb } = initializeDatabase(teamId);
          const now = new Date().toISOString();
          pubDb.insert(schema.postPlatformPublishes).values({
            id: randomUUID(),
            teamId,
            postId: body.postId,
            platform,
            externalId: result.postId,
            integrationId: status.integrationId || null,
            publishedAt: body.scheduledAt || now,
            syncedAt: null,
            createdAt: now,
          }).run();
        } catch { /* non-fatal */ }
      }
    }

    const allOk = results.every((r) => r.success);
    return { status: allOk ? 201 : 207, data: { results } };
  }

  // ---- /platforms (list available platforms) ----
  if (req.path === '/platforms' && req.method === 'GET') {
    const sources = await getBackendSources(req, teamId);
    const drivers = createAllDrivers(sources);
    const platforms = drivers.map((d) => ({
      platform: d.platform,
      label: d.label,
      icon: d.icon,
      capabilities: d.getCapabilities(),
    }));
    return { status: 200, data: { platforms } };
  }

  // ---- LEGACY /providers (keep for backward compat) ----
  if (req.path === '/providers' && req.method === 'GET') {
    try {
      const sources = await getBackendSources(req, teamId);
      const drivers = createAllDrivers(sources);
      const providers = await Promise.all(
        drivers.map(async (d) => {
          const status = await d.getStatus();
          if (!status.connected) return null;
          return {
            id: `${status.backend}:${d.platform}`,
            type: status.backend,
            platform: d.platform,
            displayName: status.displayName,
            username: status.username,
            avatar: status.avatar,
            isActive: status.connected,
            capabilities: status.backend === 'postiz' ? ['post', 'schedule'] : ['post'],
            meta: { integrationId: status.integrationId },
          };
        })
      );
      return { status: 200, data: { providers: providers.filter(Boolean) } };
    } catch (error: any) {
      return apiError(500, 'DETECT_ERROR', error?.message || 'Failed to detect providers');
    }
  }

  // ---- /posts (local drafts) ----
  if (req.path === '/posts' && req.method === 'GET') {
    try {
      const { db } = initializeDatabase(teamId);
      const { limit, offset } = parsePagination(req.query);

      const conditions = [eq(schema.posts.teamId, teamId)];
      if (req.query.status) conditions.push(eq(schema.posts.status, String(req.query.status)));
      if (req.query.platform) conditions.push(like(schema.posts.platforms, `%"${req.query.platform}"%`));
      if (req.query.tag) {
        const tag = String(req.query.tag);
        if (tag.includes('"')) {
          return apiError(400, 'VALIDATION_ERROR', 'tag must not contain double quotes');
        }
        conditions.push(like(schema.posts.tags, `%"${tag}"%`));
      }

      const totalResult = await db
        .select({ count: sql<number>`count(*)` })
        .from(schema.posts)
        .where(and(...conditions));
      const total = totalResult[0]?.count ?? 0;

      const posts = await db
        .select()
        .from(schema.posts)
        .where(and(...conditions))
        .orderBy(desc(schema.posts.createdAt))
        .limit(limit)
        .offset(offset);

      // External publish records for this page, in ONE query rather than per
      // post. A local status of `scheduled` is a claim; these rows are the
      // evidence that something actually reached Postiz. Consumers that space
      // posts apart need to tell an approved-and-booked post from one that only
      // says `scheduled` locally — a push can fail and leave the status behind.
      const pageIds = posts.map((p) => p.id);
      const publishesByPost = new Map<string, Array<{ platform: string; externalId: string; integrationId: string; publishedAt: string | null; syncedAt: string | null }>>();
      const metricsByPost = new Map<string, PostResponse['metrics']>();
      if (pageIds.length) {
        const [publishRows, metricRows] = await Promise.all([
          db
            .select()
            .from(schema.postPlatformPublishes)
            .where(and(
              eq(schema.postPlatformPublishes.teamId, teamId),
              inArray(schema.postPlatformPublishes.postId, pageIds),
            )),
          db
            .select()
            .from(schema.postMetrics)
            .where(inArray(schema.postMetrics.postId, pageIds)),
        ]);
        for (const row of publishRows) {
          const list = publishesByPost.get(row.postId) || [];
          list.push({
            platform: row.platform,
            externalId: row.externalId,
            integrationId: row.integrationId,
            publishedAt: row.publishedAt,
            syncedAt: row.syncedAt,
          });
          publishesByPost.set(row.postId, list);
        }
        for (const row of metricRows) {
          const list = metricsByPost.get(row.postId) || [];
          list.push({
            platform: row.platform,
            impressions: row.impressions || 0,
            likes: row.likes || 0,
            comments: row.comments || 0,
            shares: row.shares || 0,
            clicks: row.clicks || 0,
            engagementRate: row.engagementRate,
            platformDetails: row.platformDetails ? JSON.parse(row.platformDetails) : {},
            syncedAt: row.syncedAt,
          });
          metricsByPost.set(row.postId, list);
        }
      }

      const transformed: PostResponse[] = posts.map((post) => ({
        id: post.id,
        content: post.content,
        platforms: JSON.parse(post.platforms || '[]'),
        status: post.status as any,
        scheduledAt: post.scheduledAt || undefined,
        publishedAt: post.publishedAt || undefined,
        tags: JSON.parse(post.tags || '[]'),
        mediaIds: JSON.parse(post.mediaIds || '[]'),
        templateId: post.templateId || undefined,
        createdAt: post.createdAt,
        updatedAt: post.updatedAt,
        createdBy: post.createdBy,
        // Always an array (never undefined) so a consumer can distinguish
        // "nothing is booked" from "this build doesn't report bookings".
        publishes: publishesByPost.get(post.id) || [],
        // Cards can render analytics without making one request per post.
        metrics: metricsByPost.get(post.id) || [],
      }));

      const payload: PaginatedResponse<PostResponse> = {
        data: transformed,
        total,
        offset,
        limit,
        hasMore: offset + limit < total,
      };
      return { status: 200, data: payload };
    } catch (error: any) {
      return apiError(500, 'DATABASE_ERROR', error?.message || 'Unknown error');
    }
  }

  // ---- GET /audit ----
  // Who changed what, newest first. `entityId` narrows to one post's history
  // ("what happened to this post?"); `since`/`until` bound a window ("what
  // changed while I was away?") — the two questions the 2026-07-23 and
  // 2026-08-05 incidents each started from.
  if (req.path === '/audit' && req.method === 'GET') {
    try {
      const { sqlite } = initializeDatabase(teamId);
      const { limit, offset } = parsePagination(req.query);
      const where: string[] = ['team_id = ?'];
      const args: unknown[] = [teamId];
      if (req.query.entityId) { where.push('entity_id = ?'); args.push(String(req.query.entityId)); }
      if (req.query.entity) { where.push('entity = ?'); args.push(String(req.query.entity)); }
      if (req.query.action) { where.push('action = ?'); args.push(String(req.query.action)); }
      if (req.query.actorId) { where.push('actor_id = ?'); args.push(String(req.query.actorId)); }
      if (req.query.since) { where.push('at >= ?'); args.push(String(req.query.since)); }
      if (req.query.until) { where.push('at <= ?'); args.push(String(req.query.until)); }
      const clause = where.join(' AND ');

      const total = (sqlite.prepare(`SELECT count(*) AS n FROM post_audit WHERE ${clause}`).get(...args) as { n: number }).n;
      const rows = sqlite.prepare(
        `SELECT id, entity, entity_id AS entityId, action, actor_id AS actorId,
                actor_email AS actorEmail, changes, at
           FROM post_audit WHERE ${clause}
          ORDER BY at DESC, rowid DESC LIMIT ? OFFSET ?`,
      ).all(...args, limit, offset) as Array<Record<string, unknown>>;

      return {
        status: 200,
        data: {
          data: rows.map((r) => ({ ...r, changes: r.changes ? JSON.parse(String(r.changes)) : null })),
          total,
          offset,
          limit,
          hasMore: offset + limit < total,
        },
      };
    } catch (error: any) {
      return apiError(500, 'DATABASE_ERROR', error?.message || 'Failed to read audit log');
    }
  }

  // ---- POST /posts/reconcile (Postiz → local sync) ----
  // Compares local post_platform_publishes audit with Postiz's current state.
  // Any local external_id Postiz no longer has is removed from the audit, and
  // if all audit rows for a post are gone, the post's status is reset to draft.
  if (req.path === '/posts/reconcile' && req.method === 'POST') {
    try {
      const { db } = initializeDatabase(teamId);
      const sources = await getBackendSources(req, teamId);
      if (!sources.postiz) {
        return apiError(400, 'NOT_CONFIGURED', 'Postiz not configured for this team');
      }
      const body = (req.body || {}) as { startDate?: string; endDate?: string };
      const now = Date.now();
      const startDate = body.startDate || new Date(now - 30 * 24 * 60 * 60 * 1000).toISOString();
      const endDate = body.endDate || new Date(now + 90 * 24 * 60 * 60 * 1000).toISOString();

      const remote = await postizListPosts(sources.postiz, { startDate, endDate });
      const remoteById = new Map(remote.map((p) => [p.id, p]));

      const localRows = db
        .select()
        .from(schema.postPlatformPublishes)
        .where(eq(schema.postPlatformPublishes.teamId, teamId))
        .all();

      const removedAuditRows: Array<{ postId: string; platform: string; externalId: string }> = [];
      const affectedPostIds = new Set<string>();
      const maybePublishedPostIds = new Set<string>();

      for (const row of localRows) {
        if (!row.externalId) continue;
        const remotePost = remoteById.get(row.externalId);
        if (!remotePost) {
          // Postiz no longer has this external_id — drop the audit row
          db.delete(schema.postPlatformPublishes).where(eq(schema.postPlatformPublishes.id, row.id)).run();
          removedAuditRows.push({ postId: row.postId, platform: row.platform, externalId: row.externalId });
          affectedPostIds.add(row.postId);
        } else if (remotePost.publishDate && new Date(remotePost.publishDate).getTime() < Date.now()) {
          // Postiz has it with a publishDate in the past → the post has fired
          maybePublishedPostIds.add(row.postId);
        }
      }

      // If a post has no remaining audit rows, roll its status back to draft
      const revertedPosts: string[] = [];
      for (const postId of affectedPostIds) {
        const remaining = db
          .select()
          .from(schema.postPlatformPublishes)
          .where(and(
            eq(schema.postPlatformPublishes.postId, postId),
            eq(schema.postPlatformPublishes.teamId, teamId),
          ))
          .all();
        if (remaining.length === 0) {
          db.update(schema.posts)
            .set({ status: 'draft', updatedAt: new Date().toISOString() })
            .where(and(eq(schema.posts.id, postId), eq(schema.posts.teamId, teamId)))
            .run();
          revertedPosts.push(postId);
        }
      }

      // Transition scheduled → published for posts whose Postiz publishDate
      // has passed. We only promote (never demote) — a draft post manually
      // resumed won't have audit rows so won't be affected.
      const publishedPosts: Array<{ postId: string; publishedAt: string }> = [];
      for (const postId of maybePublishedPostIds) {
        const [post] = db
          .select()
          .from(schema.posts)
          .where(and(eq(schema.posts.id, postId), eq(schema.posts.teamId, teamId)))
          .all();
        if (!post || post.status === 'published' || post.status === 'failed') continue;
        // Use the earliest Postiz publishDate across this post's audit rows
        const relatedRows = db
          .select()
          .from(schema.postPlatformPublishes)
          .where(and(
            eq(schema.postPlatformPublishes.postId, postId),
            eq(schema.postPlatformPublishes.teamId, teamId),
          ))
          .all();
        let earliest = '';
        for (const r of relatedRows) {
          const rp = remoteById.get(r.externalId);
          if (rp?.publishDate && (!earliest || rp.publishDate < earliest)) earliest = rp.publishDate;
        }
        const publishedAt = earliest || new Date().toISOString();
        const nowIso = new Date().toISOString();
        db.update(schema.posts)
          .set({ status: 'published', publishedAt, updatedAt: nowIso })
          .where(and(eq(schema.posts.id, postId), eq(schema.posts.teamId, teamId)))
          .run();
        publishedPosts.push({ postId, publishedAt });
      }

      return {
        status: 200,
        data: {
          ok: true,
          startDate,
          endDate,
          remoteCount: remote.length,
          localAuditCount: localRows.length,
          removedAuditRows,
          revertedPosts,
          publishedPosts,
        },
      };
    } catch (error: any) {
      return apiError(500, 'RECONCILE_ERROR', error?.message || 'Reconcile failed');
    }
  }

  if (req.path === '/posts' && req.method === 'POST') {
    try {
      const userId = getUserId(req);
      const body = (req.body || {}) as PostCreateRequest;

      if (!body.content || !Array.isArray(body.platforms) || body.platforms.length === 0) {
        return apiError(400, 'VALIDATION_ERROR', 'Content and platforms are required');
      }

      const { db, sqlite } = initializeDatabase(teamId);
      const now = new Date().toISOString();

      const newPost = {
        id: randomUUID(),
        teamId,
        content: body.content,
        platforms: JSON.stringify(body.platforms),
        status: body.status || 'draft',
        scheduledAt: body.scheduledAt || null,
        publishedAt: null,
        tags: JSON.stringify(body.tags || []),
        mediaIds: JSON.stringify(body.mediaIds || []),
        templateId: body.templateId || null,
        createdAt: now,
        updatedAt: now,
        createdBy: userId,
      };

      await db.insert(schema.posts).values(newPost);
      // Records the fields that define the post at birth — notably `status`,
      // so a post that arrives already `scheduled` (an automation publishing
      // without approval) is visible as such from its first row.
      recordAudit(sqlite, buildAuditRow({
        teamId,
        entity: 'post',
        entityId: newPost.id,
        action: 'create',
        actor: parseActor(userId),
        changes: diffFields(null, {
          status: newPost.status,
          platforms: JSON.parse(newPost.platforms),
          scheduledAt: newPost.scheduledAt,
        }),
        at: now,
      }));

      const response: PostResponse = {
        id: newPost.id,
        content: newPost.content,
        platforms: JSON.parse(newPost.platforms),
        status: newPost.status as any,
        scheduledAt: newPost.scheduledAt || undefined,
        publishedAt: undefined,
        tags: JSON.parse(newPost.tags),
        mediaIds: JSON.parse(newPost.mediaIds),
        templateId: newPost.templateId || undefined,
        createdAt: newPost.createdAt,
        updatedAt: newPost.updatedAt,
        createdBy: newPost.createdBy,
      };

      return { status: 201, data: response };
    } catch (error: any) {
      return apiError(500, 'DATABASE_ERROR', error?.message || 'Unknown error');
    }
  }

  // ---- /accounts (local stored accounts) ----
  if (req.path === '/accounts' && req.method === 'GET') {
    try {
      const { db } = initializeDatabase(teamId);
      const accounts = await db
        .select()
        .from(schema.socialAccounts)
        .where(eq(schema.socialAccounts.teamId, teamId))
        .orderBy(desc(schema.socialAccounts.createdAt));

      const response: SocialAccountResponse[] = accounts.map((account) => ({
        id: account.id,
        platform: account.platform,
        displayName: account.displayName,
        username: account.username || undefined,
        avatar: account.avatar || undefined,
        isActive: account.isActive,
        settings: JSON.parse(account.settings || '{}'),
        lastSync: account.lastSync || undefined,
        createdAt: account.createdAt,
        updatedAt: account.updatedAt,
      }));

      return { status: 200, data: { accounts: response } };
    } catch (error: any) {
      return apiError(500, 'DATABASE_ERROR', error?.message || 'Unknown error');
    }
  }

  if (req.path === '/accounts' && req.method === 'POST') {
    try {
      const body = (req.body || {}) as SocialAccountCreateRequest;
      if (!body.platform || !body.displayName || !body.credentials) {
        return apiError(400, 'VALIDATION_ERROR', 'platform, displayName, and credentials are required');
      }

      const { db } = initializeDatabase(teamId);
      const now = new Date().toISOString();

      const newAccount = {
        id: randomUUID(),
        teamId,
        platform: body.platform,
        displayName: body.displayName,
        username: body.username || null,
        avatar: null,
        isActive: true,
        credentials: encryptCredentials(body.credentials) as any,
        settings: JSON.stringify(body.settings || {}),
        lastSync: null,
        createdAt: now,
        updatedAt: now,
      };

      await db.insert(schema.socialAccounts).values(newAccount);

      const response: SocialAccountResponse = {
        id: newAccount.id,
        platform: newAccount.platform,
        displayName: newAccount.displayName,
        username: newAccount.username || undefined,
        isActive: newAccount.isActive,
        settings: JSON.parse(newAccount.settings),
        createdAt: newAccount.createdAt,
        updatedAt: newAccount.updatedAt,
      };

      return { status: 201, data: response };
    } catch (error: any) {
      return apiError(500, 'DATABASE_ERROR', error?.message || 'Unknown error');
    }
  }

  // ---- /posts/:id (get single post) ----
  const singlePostMatch = req.path.match(/^\/posts\/([a-f0-9-]+)$/);
  if (singlePostMatch && req.method === 'GET') {
    try {
      const { db } = initializeDatabase(teamId);
      const [post] = await db
        .select()
        .from(schema.posts)
        .where(and(eq(schema.posts.id, singlePostMatch[1]), eq(schema.posts.teamId, teamId)));
      if (!post) return apiError(404, 'NOT_FOUND', 'Post not found');
      const metricsRows = await db
        .select()
        .from(schema.postMetrics)
        .where(eq(schema.postMetrics.postId, singlePostMatch[1]));
      const publishRows = await db
        .select()
        .from(schema.postPlatformPublishes)
        .where(and(
          eq(schema.postPlatformPublishes.postId, singlePostMatch[1]),
          eq(schema.postPlatformPublishes.teamId, teamId),
        ));

      return {
        status: 200,
        data: {
          ...post,
          platforms: JSON.parse(post.platforms || '[]'),
          tags: JSON.parse(post.tags || '[]'),
          mediaIds: JSON.parse(post.mediaIds || '[]'),
          metrics: metricsRows.map((m) => ({
            platform: m.platform,
            impressions: m.impressions || 0,
            likes: m.likes || 0,
            comments: m.comments || 0,
            shares: m.shares || 0,
            clicks: m.clicks || 0,
            engagementRate: m.engagementRate,
            platformDetails: m.platformDetails ? JSON.parse(m.platformDetails) : {},
            syncedAt: m.syncedAt,
          })),
          publishes: publishRows.map((p) => ({
            platform: p.platform,
            externalId: p.externalId,
            integrationId: p.integrationId,
            publishedAt: p.publishedAt,
            syncedAt: p.syncedAt,
          })),
        },
      };
    } catch (error: any) {
      return apiError(500, 'DATABASE_ERROR', error?.message || 'Unknown error');
    }
  }

  // ---- DELETE /posts/:id ----
  if (singlePostMatch && req.method === 'DELETE') {
    try {
      const { db } = initializeDatabase(teamId);
      const [post] = await db
        .select()
        .from(schema.posts)
        .where(and(eq(schema.posts.id, singlePostMatch[1]), eq(schema.posts.teamId, teamId)));
      if (!post) return apiError(404, 'NOT_FOUND', 'Post not found');

      // Cascade delete to Postiz for any recorded external publishes.
      // Postiz delete cascades by group, so a single call per external_id
      // is sufficient even when the same local post maps to multiple
      // platforms under one scheduling group.
      const postizCascade: Array<{ platform: string; external_id: string; success: boolean; error?: string }> = [];
      try {
        const sources = await getBackendSources(req, teamId);
        if (sources.postiz) {
          const publishes = db
            .select()
            .from(schema.postPlatformPublishes)
            .where(and(
              eq(schema.postPlatformPublishes.postId, singlePostMatch[1]),
              eq(schema.postPlatformPublishes.teamId, teamId),
            ))
            .all();
          const seen = new Set<string>();
          for (const pub of publishes) {
            if (!pub.externalId || seen.has(pub.externalId)) continue;
            seen.add(pub.externalId);
            const result = await postizDeletePost(sources.postiz, pub.externalId);
            postizCascade.push({
              platform: pub.platform,
              external_id: pub.externalId,
              success: result.success,
              error: result.error,
            });
          }
        }
      } catch (cascadeErr: any) {
        // Log but don't block local deletion — caller asked us to delete
        postizCascade.push({ platform: '', external_id: '', success: false, error: cascadeErr?.message || String(cascadeErr) });
      }

      // Written BEFORE the row goes, and deliberately not wrapped in a
      // try/catch: a post must never be deleted without its audit row. This is
      // the exact case that left 22 deletions unattributable on 2026-07-23.
      // The deleted row's identifying fields are kept in `changes` because
      // after this statement there is nothing left to join back to.
      {
        const { sqlite: auditSqlite } = initializeDatabase(teamId);
        recordAudit(auditSqlite, buildAuditRow({
          teamId,
          entity: 'post',
          entityId: singlePostMatch[1],
          action: 'delete',
          actor: parseActor(getUserId(req)),
          changes: {
            status: [post.status, null],
            scheduledAt: [post.scheduledAt || null, null],
            platforms: [JSON.parse(post.platforms || '[]'), null],
          },
        }));
      }

      await db.delete(schema.postPlatformPublishes).where(and(
        eq(schema.postPlatformPublishes.postId, singlePostMatch[1]),
        eq(schema.postPlatformPublishes.teamId, teamId),
      ));
      await db.delete(schema.posts).where(eq(schema.posts.id, singlePostMatch[1]));
      return { status: 200, data: { deleted: true, id: singlePostMatch[1], postizCascade } };
    } catch (error: any) {
      return apiError(500, 'DATABASE_ERROR', error?.message || 'Unknown error');
    }
  }

  // ---- PATCH /posts/:id ----
  if (singlePostMatch && req.method === 'PATCH') {
    try {
      const { db } = initializeDatabase(teamId);
      const [post] = await db
        .select()
        .from(schema.posts)
        .where(and(eq(schema.posts.id, singlePostMatch[1]), eq(schema.posts.teamId, teamId)));
      if (!post) return apiError(404, 'NOT_FOUND', 'Post not found');
      const body = (req.body || {}) as Partial<PostCreateRequest>;
      const updates: Record<string, unknown> = { updatedAt: new Date().toISOString() };

      // Detect which publish-relevant fields are actually changing — these are
      // the ones that require a Postiz cascade (delete + re-publish).
      const extractAccountTags = (tags: unknown): string[] => {
        const arr = typeof tags === 'string' ? JSON.parse(tags || '[]') : (Array.isArray(tags) ? tags : []);
        return arr.filter((t: unknown) => typeof t === 'string' && t.startsWith('workflow:account:')).sort();
      };
      const oldAccountTags = extractAccountTags(post.tags);
      const newAccountTags = body.tags !== undefined ? extractAccountTags(body.tags) : oldAccountTags;
      const accountTagsChanged = JSON.stringify(oldAccountTags) !== JSON.stringify(newAccountTags);
      const oldPlatforms = JSON.parse(post.platforms || '[]');
      const newPlatforms = body.platforms !== undefined ? body.platforms : oldPlatforms;
      const platformsChanged = JSON.stringify([...oldPlatforms].sort()) !== JSON.stringify([...newPlatforms].sort());

      // Status flipping back to draft means "pull this off Postiz" — the
      // cascade below deletes the external posts and the existing draft
      // guard at the republish step (~line 897) prevents re-publishing.
      const statusChangedToDraft = body.status === 'draft' && post.status !== 'draft';

      const publishRelevantChange =
        (body.content !== undefined && body.content !== post.content) ||
        ((body as any).mediaIds !== undefined && JSON.stringify((body as any).mediaIds) !== (post.mediaIds || '[]')) ||
        (body.scheduledAt !== undefined && (body.scheduledAt || null) !== (post.scheduledAt || null)) ||
        accountTagsChanged ||
        platformsChanged ||
        statusChangedToDraft;

      if (body.content !== undefined) updates.content = body.content;
      if (body.platforms !== undefined) updates.platforms = JSON.stringify(body.platforms);
      if (body.status !== undefined) updates.status = body.status;
      if (body.scheduledAt !== undefined) updates.scheduledAt = body.scheduledAt || null;
      if (body.tags !== undefined) updates.tags = JSON.stringify(body.tags);
      if ((body as any).mediaIds !== undefined) updates.mediaIds = JSON.stringify((body as any).mediaIds);
      await db.update(schema.posts).set(updates).where(eq(schema.posts.id, singlePostMatch[1]));

      // The write point that matters most. A status flip (draft→scheduled) is
      // how both the 2026-07-23 and 2026-08-05 incidents actually happened, and
      // neither left a trace. Compared field-by-field so a no-op PATCH — the
      // media cleanup re-touching old rows — records nothing.
      {
        const { sqlite: auditSqlite } = initializeDatabase(teamId);
        const beforeFields = {
          status: post.status,
          scheduledAt: post.scheduledAt || null,
          content: post.content,
          platforms: JSON.parse(post.platforms || '[]'),
          tags: JSON.parse(post.tags || '[]'),
          mediaIds: JSON.parse(post.mediaIds || '[]'),
        };
        const afterFields: Record<string, unknown> = {};
        if (body.status !== undefined) afterFields.status = body.status;
        if (body.scheduledAt !== undefined) afterFields.scheduledAt = body.scheduledAt || null;
        if (body.content !== undefined) afterFields.content = body.content;
        if (body.platforms !== undefined) afterFields.platforms = body.platforms;
        if (body.tags !== undefined) afterFields.tags = body.tags;
        if ((body as any).mediaIds !== undefined) afterFields.mediaIds = (body as any).mediaIds;
        const changes = diffFields(beforeFields, afterFields);
        if (Object.keys(changes).length) {
          recordAudit(auditSqlite, buildAuditRow({
            teamId,
            entity: 'post',
            entityId: singlePostMatch[1],
            action: 'update',
            actor: parseActor(getUserId(req)),
            changes,
          }));
        }
      }

      // Cascade to Postiz when publish-relevant fields changed and the post
      // already has external publishes. Delete the old scheduled posts on
      // Postiz, then re-publish with the updated content/media/schedule.
      const postizCascade: Array<{ platform: string; integrationId: string; action: string; success: boolean; error?: string; postId?: string }> = [];
      if (publishRelevantChange) {
        try {
          const existingPublishes = db
            .select()
            .from(schema.postPlatformPublishes)
            .where(and(
              eq(schema.postPlatformPublishes.postId, singlePostMatch[1]),
              eq(schema.postPlatformPublishes.teamId, teamId),
            ))
            .all();

          // Decide whether this edit may touch the third-party publisher.
          // Already-published posts are NEVER re-published or deleted (their
          // content is live) — this stops background cleanups and late edits
          // from duplicating/clobbering delivered posts. Not-yet-published
          // (draft/scheduled) posts still cascade so corrections propagate.
          const cascadeDecision = shouldCascadeToPostiz({
            currentStatus: post.status,
            nextStatus: body.status !== undefined ? body.status : post.status,
            hasExistingPublishes: existingPublishes.length > 0,
            accountTagsChanged,
            platformsChanged,
          });
          if (!cascadeDecision.cascade && cascadeDecision.reason === 'already-published') {
            postizCascade.push({
              platform: '',
              integrationId: '',
              action: 'skip-cascade',
              success: true,
              error: 'Post already published; third-party post left untouched',
            });
          }
          if (cascadeDecision.cascade) {
            const sources = await getBackendSources(req, teamId);
            if (!sources.postiz) {
              postizCascade.push({ platform: '', integrationId: '', action: 'skip', success: false, error: 'Postiz not configured' });
            } else {
              // Step 1: delete existing Postiz posts
              const seen = new Set<string>();
              for (const pub of existingPublishes) {
                if (!pub.externalId || seen.has(pub.externalId)) continue;
                seen.add(pub.externalId);
                const d = await postizDeletePost(sources.postiz, pub.externalId);
                postizCascade.push({
                  platform: pub.platform,
                  integrationId: pub.integrationId || '',
                  action: 'delete',
                  success: d.success,
                  error: d.error,
                });
              }
              // Step 2: clear local publish audit rows
              await db.delete(schema.postPlatformPublishes).where(and(
                eq(schema.postPlatformPublishes.postId, singlePostMatch[1]),
                eq(schema.postPlatformPublishes.teamId, teamId),
              ));

              // Step 3: resolve media URLs from current mediaIds, swapping any
              // over-cap original for a cached web derivative (Layer 2 backstop).
              const currentMediaIds: string[] = JSON.parse(updates.mediaIds as string || post.mediaIds || '[]');
              const resolvedMediaUrls: string[] = [];
              for (const mid of currentMediaIds) {
                const [m] = db
                  .select()
                  .from(schema.media)
                  .where(and(eq(schema.media.id, mid), eq(schema.media.teamId, teamId)))
                  .all();
                if (!m?.url) continue;
                try {
                  resolvedMediaUrls.push(await webSafeMediaUrl(teamId, { id: m.id, filename: m.filename, url: m.url }));
                } catch (e: any) {
                  if (e instanceof MediaTooLargeError) {
                    postizCascade.push({ platform: '', integrationId: '', action: 'publish', success: false, error: e.message });
                  } else {
                    throw e;
                  }
                }
              }

              // Step 4: build the NEW (platform, integrationId) pair set to
              // publish. Resolve for each updated platform using:
              //   1. newAccountTags filtered to integrations matching that canonical platform
              //   2. team defaultAccounts[platform] as fallback
              // This replaces the old behavior of re-publishing to the SAME
              // pairs as before, which dropped account changes on the floor.
              const canonicalPlatform = (id: string) =>
                String(id || '').toLowerCase().replace(/-standalone$/, '').replace(/-page$/, '');
              const integrations = sources._postizIntegrations || await getPostizIntegrations(sources.postiz);
              const integById = new Map(integrations.map((i: any) => [String(i.id), i]));

              // Load team default accounts from plugin_config
              const defaultAccounts: Record<string, string | string[]> = {};
              try {
                const cfgRows = db.select().from(schema.pluginConfig)
                  .where(and(eq(schema.pluginConfig.teamId, teamId), eq(schema.pluginConfig.key, 'defaultAccounts')))
                  .all();
                if (cfgRows.length) {
                  const parsed = JSON.parse(cfgRows[0].value);
                  if (parsed && typeof parsed === 'object') Object.assign(defaultAccounts, parsed);
                }
              } catch { /* ignore */ }

              const resolveForPlatform = (platform: string): string[] => {
                const target = canonicalPlatform(platform);
                const tagIds = newAccountTags
                  .map((t) => t.slice('workflow:account:'.length))
                  .filter((id) => canonicalPlatform(String((integById.get(id) as any)?.identifier || '')) === target);
                if (tagIds.length) return tagIds;
                const fallback = defaultAccounts[target];
                if (Array.isArray(fallback)) return fallback.filter(Boolean);
                if (typeof fallback === 'string' && fallback) return [fallback];
                return [];
              };

              const newPairs: Array<{ platform: string; integrationId: string }> = [];
              for (const platform of newPlatforms) {
                for (const accountId of resolveForPlatform(platform)) {
                  newPairs.push({ platform, integrationId: accountId });
                }
              }

              const content = body.content !== undefined ? body.content : post.content;
              const scheduledAt = body.scheduledAt !== undefined ? (body.scheduledAt || undefined) : (post.scheduledAt || undefined);

              // If the post has been moved to draft status, we've already deleted
              // the old external posts — don't re-publish anything. Drafts should
              // not live on Postiz. Without this guard, Postiz receives a
              // publish call with scheduledAt=undefined and treats it as
              // "publish now" → goes live with current time.
              const effectiveStatus = body.status !== undefined ? body.status : post.status;
              if (effectiveStatus === 'draft') {
                postizCascade.push({
                  platform: '',
                  integrationId: '',
                  action: 'skip-republish',
                  success: true,
                  error: 'Post is draft; external publishes deleted, not re-published',
                });
                newPairs.length = 0;
              }

              for (const pair of newPairs) {
                const driverConfig: import('../drivers').DriverConfig = {
                  postiz: {
                    apiKey: sources.postiz.apiKey,
                    baseUrl: sources.postiz.baseUrl,
                    integrationId: pair.integrationId || undefined,
                  },
                  kitchenBaseUrl: sources.kitchenBaseUrl,
                };
                const driver = createDriver(pair.platform, driverConfig);
                if (!driver) {
                  postizCascade.push({ platform: pair.platform, integrationId: pair.integrationId, action: 'publish', success: false, error: 'No driver' });
                  continue;
                }
                const postContent: PostContent = {
                  text: String(content || ''),
                  mediaUrls: resolvedMediaUrls,
                  scheduledAt,
                };
                const result = await driver.publish(postContent);
                postizCascade.push({
                  platform: pair.platform,
                  integrationId: pair.integrationId,
                  action: 'publish',
                  success: result.success,
                  error: result.error,
                  postId: result.postId,
                });
                if (result.success && result.postId) {
                  const nowIso = new Date().toISOString();
                  db.insert(schema.postPlatformPublishes).values({
                    id: randomUUID(),
                    teamId,
                    postId: singlePostMatch[1],
                    platform: pair.platform,
                    externalId: result.postId,
                    integrationId: pair.integrationId || null,
                    publishedAt: nowIso,
                    syncedAt: null,
                    createdAt: nowIso,
                  }).run();
                }
              }
            }
          }
        } catch (cascadeErr: any) {
          postizCascade.push({ platform: '', integrationId: '', action: 'error', success: false, error: cascadeErr?.message || String(cascadeErr) });
        }
      }

      return { status: 200, data: { updated: true, id: singlePostMatch[1], postizCascade } };
    } catch (error: any) {
      return apiError(500, 'DATABASE_ERROR', error?.message || 'Unknown error');
    }
  }

  // ---- /media (upload, list, serve, delete) ----
  const MEDIA_DIR = join(homedir(), '.openclaw', 'kitchen', 'plugins', 'marketing', 'media');

  function ensureMediaDir(team: string) {
    const dir = join(MEDIA_DIR, team);
    mkdirSync(dir, { recursive: true });
    return dir;
  }

  // POST /media — upload (base64 in JSON body)
  if (req.path === '/media' && req.method === 'POST') {
    try {
      const body = req.body as {
        data?: string; // base64 (optionally with data: prefix)
        sourceUrl?: string; // server-side fetch
        filename?: string;
        mimeType?: string;
        alt?: string;
        tags?: string[];
        cropPreset?: string;
      };

      if (!body?.data && !body?.sourceUrl) {
        return apiError(400, 'VALIDATION_ERROR', 'data (base64) or sourceUrl is required');
      }

      let buf: Buffer;
      let detectedMime = body.mimeType || 'application/octet-stream';
      let originalName = body.filename;

      if (body.sourceUrl && !body.data) {
        // Server-side download (useful for workflows/automation):
        // avoids having to base64-encode large files client-side.
        const res = await fetch(body.sourceUrl);
        if (!res.ok) {
          return apiError(400, 'VALIDATION_ERROR', `Failed to fetch sourceUrl (${res.status})`);
        }
        const ct = res.headers.get('content-type');
        if (ct) detectedMime = ct.split(';')[0].trim();
        const u = new URL(body.sourceUrl);
        const leaf = u.pathname.split('/').filter(Boolean).pop();
        if (!originalName && leaf) originalName = leaf;
        const ab = await res.arrayBuffer();
        buf = Buffer.from(ab);

        // Safety cap (25MB)
        if (buf.length > 25 * 1024 * 1024) {
          return apiError(400, 'VALIDATION_ERROR', 'Media too large (max 25MB)');
        }
      } else {
        // Base64 upload
        let base64 = String(body.data || '');
        const dataUrlMatch = base64.match(/^data:([^;]+);base64,(.+)$/);
        if (dataUrlMatch) {
          detectedMime = dataUrlMatch[1];
          base64 = dataUrlMatch[2];
        }
        buf = Buffer.from(base64, 'base64');
      }
      const id = randomUUID();
      const ext = extname(originalName || '') || mimeToExt(detectedMime);
      let storedFilename = `${id}${ext}`;
      const dir = ensureMediaDir(teamId);
      const filePath = join(dir, storedFilename);
      writeFileSync(filePath, buf);

      // Layer 1 — normalize uploaded still images into social-safe JPEGs.
      // This catches big DSLR/Photoshop uploads before they can fail in Postiz
      // or Instagram, and also supports default platform crops.
      if (detectedMime.startsWith('image/')) {
        const fitTmp = join(dir, `${id}.fit.jpg`);
        const cropPreset = normalizeCropPreset(body.cropPreset);
        try {
          const res = await optimizeImageForSocial(filePath, fitTmp, { cropPreset });
          if (res.optimized) {
            const jpgName = `${id}.jpg`;
            const jpgPath = join(dir, jpgName);
            if (existsSync(filePath) && filePath !== jpgPath) unlinkSync(filePath);
            renameSync(fitTmp, jpgPath);
            storedFilename = jpgName;
            detectedMime = 'image/jpeg';
            buf = readFileSync(jpgPath); // record.size below reflects the normalized file
          } else {
            if (existsSync(fitTmp)) unlinkSync(fitTmp);
          }
        } catch (err: any) {
          if (existsSync(fitTmp)) unlinkSync(fitTmp);
          console.warn(`[media] image normalization failed for ${id}: ${err?.message || err}`);
        }
      }

      // Generate a 400px thumbnail for image uploads. Don't fail the upload
      // if thumbnail generation errors — the lazy fallback in GET /media/:id/thumb
      // will retry on first request.
      if (detectedMime.startsWith('image/')) {
        try {
          await ensureThumb(teamId, id, storedFilename);
        } catch (err: any) {
          console.warn(`[media] thumb generation failed for ${id}: ${err?.message || err}`);
        }
      }

      const { db } = initializeDatabase(teamId);
      const now = new Date().toISOString();
      const userId = getUserId(req);

      const record = {
        id,
        teamId,
        filename: storedFilename,
        originalName: originalName || storedFilename,
        mimeType: detectedMime,
        size: buf.length,
        width: null as number | null,
        height: null as number | null,
        alt: body.alt || null,
        tags: JSON.stringify(body.tags || []),
        url: `/api/plugins/marketing/media/${id}/file?team=${encodeURIComponent(teamId)}`,
        thumbnailUrl: null as string | null,
        createdAt: now,
        createdBy: userId,
      };

      await db.insert(schema.media).values(record);

      return {
        status: 201,
        data: {
          id,
          filename: record.originalName,
          mimeType: detectedMime,
          size: buf.length,
          url: record.url,
          alt: record.alt,
          tags: body.tags || [],
          createdAt: now,
        },
      };
    } catch (error: any) {
      return apiError(500, 'UPLOAD_ERROR', error?.message || 'Upload failed');
    }
  }

  // GET /media/tags — distinct content tags across the media library, for the
  // seed-image tag cloud. Excludes "derived" tags (generation/source metadata:
  // ai-generated, text-to-image, source:*, video, human, …) so only descriptive
  // content tags remain. Pass ?mimeType=image/ to scope to images.
  if (req.path === '/media/tags' && req.method === 'GET') {
    try {
      const { sqlite } = initializeDatabase(teamId);
      const mimePrefix = req.query.mimeType ? String(req.query.mimeType) : null;
      const rows = sqlite.prepare(
        `SELECT je.value AS tag, COUNT(*) AS count
         FROM media, json_each(media.tags) je
         WHERE media.team_id = ?
           AND json_valid(media.tags)
           AND media.tags != '[]'
           AND media.tags NOT LIKE '%"pending-save"%'
           ${mimePrefix ? "AND media.mime_type LIKE ? || '%'" : ''}
         GROUP BY je.value
         ORDER BY count DESC, tag ASC`,
      ).all(...(mimePrefix ? [teamId, mimePrefix] : [teamId])) as Array<{ tag: string; count: number }>;
      const DERIVED = new Set(['derived', 'ai-generated', 'text-to-image', 'text-to-video', 'image-to-video', 'video', 'image', 'pending-save', 'human', 'ai']);
      const isDerived = (t: string) => t.includes(':') || DERIVED.has(t.toLowerCase());
      const tags = rows
        .filter((r) => r.tag && !isDerived(String(r.tag)))
        .map((r) => ({ tag: String(r.tag), count: Number(r.count) }));
      return { status: 200, data: { tags } };
    } catch (error: any) {
      return apiError(500, 'DATABASE_ERROR', error?.message || 'Failed to load media tags');
    }
  }

  // GET /media — list media assets
  if (req.path === '/media' && req.method === 'GET') {
    try {
      const { db } = initializeDatabase(teamId);
      const { limit, offset } = parsePagination(req.query);

      const conditions = [eq(schema.media.teamId, teamId)];
      if (req.query.mimeType) {
        conditions.push(like(schema.media.mimeType, `${req.query.mimeType}%`));
      }
      // Filter by a single tag (exact tag within the JSON tags array).
      if (req.query.tag) {
        const tag = String(req.query.tag);
        if (!tag.includes('"')) conditions.push(like(schema.media.tags, `%"${tag}"%`));
      }
      // Free-text search across name / alt text / prompt / tags.
      if (req.query.search) {
        const s = `%${String(req.query.search)}%`;
        conditions.push(or(
          like(schema.media.originalName, s),
          like(schema.media.alt, s),
          like(schema.media.prompt, s),
          like(schema.media.tags, s),
        )!);
      }
      // Hide pending-save items — those are Generate Media previews the
      // user has NOT yet clicked "Save media" on. `?includePending=1` opts
      // back in for admin surfaces (garbage collection, debug) if needed.
      if (req.query.includePending !== '1') {
        conditions.push(notLike(schema.media.tags, '%"pending-save"%'));
      }

      const totalResult = await db
        .select({ count: sql<number>`count(*)` })
        .from(schema.media)
        .where(and(...conditions));
      const total = totalResult[0]?.count ?? 0;

      const items = await db
        .select()
        .from(schema.media)
        .where(and(...conditions))
        .orderBy(desc(schema.media.createdAt))
        .limit(limit)
        .offset(offset);

      // For listing, include a small data URL thumbnail for images (and videos with stored thumbnails)
      const data = items.map((m) => {
        let thumbnailDataUrl: string | undefined;
        if (m.mimeType.startsWith('image/')) {
          const fp = join(MEDIA_DIR, teamId, m.filename);
          if (existsSync(fp)) {
            const raw = readFileSync(fp);
            // Only inline if under 2MB to keep responses reasonable
            if (raw.length < 2 * 1024 * 1024) {
              thumbnailDataUrl = `data:${m.mimeType};base64,${raw.toString('base64')}`;
            }
          }
        } else if (m.thumbnailUrl?.startsWith('data:')) {
          // Video with a stored thumbnail data URL (extracted during generation)
          thumbnailDataUrl = m.thumbnailUrl;
        }
        return {
          ...mediaResponseFields(m),
          thumbnailDataUrl,
        };
      });

      return {
        status: 200,
        data: { data, total, offset, limit, hasMore: offset + limit < total },
      };
    } catch (error: any) {
      return apiError(500, 'DATABASE_ERROR', error?.message || 'Failed to list media');
    }
  }

  // POST /media/base-rotation/next — deterministic next base photos + record usage
  if (req.path === '/media/base-rotation/next' && req.method === 'POST') {
    try {
      const body = (req.body && typeof req.body === 'object' ? req.body : {}) as {
        count?: number; tags?: string[]; exclude?: string[]; runContext?: string; matchText?: string;
      };
      const count = Number(body.count);
      if (!Number.isFinite(count) || count <= 0) {
        return apiError(400, 'INVALID_COUNT', 'count must be a positive number');
      }
      const { sqlite } = initializeDatabase(teamId);
      const result = selectNextBasePhotos(sqlite, {
        teamId,
        count,
        tags: Array.isArray(body.tags) ? body.tags : ['human'],
        exclude: Array.isArray(body.exclude) ? body.exclude : ['ai-generated'],
        runContext: body.runContext ?? 'weekly',
        matchText: typeof body.matchText === 'string' ? body.matchText : undefined,
      });
      return { status: 200, data: result };
    } catch (error: any) {
      return apiError(500, 'DATABASE_ERROR', error?.message || 'Failed to select base photos');
    }
  }

  // GET /media/base-rotation/status — pool / cycle visibility
  if (req.path === '/media/base-rotation/status' && req.method === 'GET') {
    try {
      const tags = req.query.tags ? req.query.tags.split(',') : ['human'];
      const exclude = req.query.exclude ? req.query.exclude.split(',') : ['ai-generated'];
      const { sqlite } = initializeDatabase(teamId);
      return { status: 200, data: getRotationStatus(sqlite, { teamId, tags, exclude }) };
    } catch (error: any) {
      return apiError(500, 'DATABASE_ERROR', error?.message || 'Failed to read rotation status');
    }
  }

  // GET /media/:id — single media item (metadata + data URL)
  const mediaIdMatch = req.path.match(/^\/media\/([a-f0-9-]+)$/);
  if (mediaIdMatch && req.method === 'GET') {
    try {
      const { db } = initializeDatabase(teamId);
      const [item] = await db
        .select()
        .from(schema.media)
        .where(and(eq(schema.media.id, mediaIdMatch[1]), eq(schema.media.teamId, teamId)));
      if (!item) return apiError(404, 'NOT_FOUND', 'Media not found');

      let dataUrl: string | undefined;
      const fp = join(MEDIA_DIR, teamId, item.filename);
      if (existsSync(fp)) {
        const raw = readFileSync(fp);
        dataUrl = `data:${item.mimeType};base64,${raw.toString('base64')}`;
      }

      return {
        status: 200,
        data: {
          ...mediaResponseFields(item),
          dataUrl,
        },
      };
    } catch (error: any) {
      return apiError(500, 'DATABASE_ERROR', error?.message || 'Failed to get media');
    }
  }

  // GET /media/:id/thumb — ensure thumb exists, return as base64 data URL
  // (the dashboard prefers to stream the thumb file directly from disk; this
  // route exists so the dashboard can trigger generation if the thumb is
  // missing, without reaching into the plugin's filesystem layout)
  const mediaThumbMatch = req.path.match(/^\/media\/([a-f0-9-]+)\/thumb$/);
  if (mediaThumbMatch && req.method === 'GET') {
    try {
      const { db } = initializeDatabase(teamId);
      const [item] = await db
        .select()
        .from(schema.media)
        .where(and(eq(schema.media.id, mediaThumbMatch[1]), eq(schema.media.teamId, teamId)));
      if (!item) return apiError(404, 'NOT_FOUND', 'Media not found');
      if (!item.mimeType.startsWith('image/')) {
        return apiError(400, 'NOT_IMAGE', 'Thumbnails are only available for image media');
      }

      let thumbFile: string;
      try {
        thumbFile = await ensureThumb(teamId, item.id, item.filename);
      } catch (err: any) {
        return apiError(500, 'THUMB_ERROR', err?.message || 'Failed to generate thumbnail');
      }

      const raw = readFileSync(thumbFile);
      const stat = thumbStat(teamId, item.id);
      return {
        status: 200,
        data: {
          dataUrl: `data:image/jpeg;base64,${raw.toString('base64')}`,
          mimeType: 'image/jpeg',
          filename: `${item.id}.jpg`,
          size: stat?.size ?? raw.length,
          mtimeMs: stat?.mtimeMs ?? null,
        },
      };
    } catch (error: any) {
      return apiError(500, 'THUMB_ERROR', error?.message || 'Failed to serve thumbnail');
    }
  }

  // GET /media/:id/file — serve raw file as base64 data URL (workaround for JSON-only proxy)
  const mediaFileMatch = req.path.match(/^\/media\/([a-f0-9-]+)\/file$/);
  if (mediaFileMatch && req.method === 'GET') {
    try {
      const { db } = initializeDatabase(teamId);
      const [item] = await db
        .select()
        .from(schema.media)
        .where(and(eq(schema.media.id, mediaFileMatch[1]), eq(schema.media.teamId, teamId)));
      if (!item) return apiError(404, 'NOT_FOUND', 'Media not found');

      let fp = join(MEDIA_DIR, teamId, item.filename);
      let serveMime = item.mimeType;
      if (req.query.variant === 'web') {
        const wp = webDerivativePath(teamId, item.id);
        if (existsSync(wp)) { fp = wp; serveMime = 'image/jpeg'; }
      }
      if (!existsSync(fp)) return apiError(404, 'NOT_FOUND', 'File missing from disk');

      const raw = readFileSync(fp);
      const dataUrl = `data:${serveMime};base64,${raw.toString('base64')}`;
      return { status: 200, data: { dataUrl, mimeType: serveMime, filename: item.originalName } };
    } catch (error: any) {
      return apiError(500, 'FILE_ERROR', error?.message || 'Failed to serve file');
    }
  }

  // PATCH /media/:id — update originalName (display name), alt, and tags
  if (mediaIdMatch && req.method === 'PATCH') {
    try {
      const { db } = initializeDatabase(teamId);
      const [item] = await db
        .select()
        .from(schema.media)
        .where(and(eq(schema.media.id, mediaIdMatch[1]), eq(schema.media.teamId, teamId)));
      if (!item) return apiError(404, 'NOT_FOUND', 'Media not found');

      const body = (req.body || {}) as { alt?: string | null; tags?: string[]; originalName?: string };
      const updates: Record<string, unknown> = {};
      if (body.originalName !== undefined) {
        const name = String(body.originalName).trim();
        if (name) updates.originalName = name;
      }
      if (body.alt !== undefined) updates.alt = body.alt || null;
      if (body.tags !== undefined) updates.tags = JSON.stringify(Array.isArray(body.tags) ? body.tags : []);
      if (!Object.keys(updates).length) {
        return { status: 200, data: { id: mediaIdMatch[1], updated: false } };
      }
      await db.update(schema.media).set(updates).where(eq(schema.media.id, mediaIdMatch[1]));
      return { status: 200, data: { id: mediaIdMatch[1], updated: true } };
    } catch (error: any) {
      return apiError(500, 'DATABASE_ERROR', error?.message || 'Failed to update media');
    }
  }

  // POST /media/bulk — bulk operations: delete, edit tags, edit alt
  if (req.path === '/media/bulk' && req.method === 'POST') {
    try {
      const body = req.body as {
        action?: 'delete' | 'edit';
        ids?: string[];
        addTags?: string[];
        removeTags?: string[];
        tags?: string[];
        alt?: string;
      };
      if (!Array.isArray(body?.ids) || !body.ids.length) {
        return apiError(400, 'VALIDATION_ERROR', 'ids array is required');
      }

      const { db } = initializeDatabase(teamId);
      const results: Array<{ id: string; ok: boolean; error?: string }> = [];

      if (body.action === 'delete') {
        for (const id of body.ids) {
          try {
            const [item] = await db
              .select()
              .from(schema.media)
              .where(and(eq(schema.media.id, id), eq(schema.media.teamId, teamId)));
            if (!item) { results.push({ id, ok: false, error: 'not found' }); continue; }
            const fp = join(MEDIA_DIR, teamId, item.filename);
            try { unlinkSync(fp); } catch { /* ok if already gone */ }
            // Bulk deletes are the ones most worth attributing — a single
            // action removing many rows is exactly what made 2026-07-23 hard
            // to reconstruct.
            const { sqlite: auditSqlite } = initializeDatabase(teamId);
            recordAudit(auditSqlite, buildAuditRow({
              teamId,
              entity: 'media',
              entityId: id,
              action: 'delete',
              actor: parseActor(getUserId(req)),
              changes: { filename: [item.filename, null] },
            }));
            await db.delete(schema.media).where(eq(schema.media.id, id));
            results.push({ id, ok: true });
          } catch (error: any) {
            results.push({ id, ok: false, error: error?.message || 'delete failed' });
          }
        }
        return { status: 200, data: { action: 'delete', results } };
      }

      if (body.action === 'edit') {
        const addTags = Array.isArray(body.addTags) ? body.addTags : [];
        const removeTags = Array.isArray(body.removeTags) ? body.removeTags : [];
        const replaceTags = Array.isArray(body.tags) ? body.tags : null;
        const setAlt = Object.prototype.hasOwnProperty.call(body, 'alt') ? body.alt : undefined;

        for (const id of body.ids) {
          try {
            const [item] = await db
              .select()
              .from(schema.media)
              .where(and(eq(schema.media.id, id), eq(schema.media.teamId, teamId)));
            if (!item) { results.push({ id, ok: false, error: 'not found' }); continue; }

            const updates: Record<string, unknown> = {};
            if (setAlt !== undefined) updates.alt = setAlt || null;
            if (replaceTags) {
              updates.tags = JSON.stringify(replaceTags);
            } else if (addTags.length || removeTags.length) {
              const currentTags = JSON.parse(item.tags || '[]');
              const removeSet = new Set(removeTags);
              const merged = [...new Set([...currentTags.filter((t: string) => !removeSet.has(t)), ...addTags])];
              updates.tags = JSON.stringify(merged);
            }

            if (Object.keys(updates).length) {
              await db.update(schema.media).set(updates).where(eq(schema.media.id, id));
            }
            results.push({ id, ok: true });
          } catch (error: any) {
            results.push({ id, ok: false, error: error?.message || 'edit failed' });
          }
        }
        return { status: 200, data: { action: 'edit', results } };
      }

      return apiError(400, 'VALIDATION_ERROR', 'Unknown bulk action');
    } catch (error: any) {
      return apiError(500, 'DATABASE_ERROR', error?.message || 'Bulk operation failed');
    }
  }

  // DELETE /media/:id
  if (mediaIdMatch && req.method === 'DELETE') {
    try {
      const { db } = initializeDatabase(teamId);
      const [item] = await db
        .select()
        .from(schema.media)
        .where(and(eq(schema.media.id, mediaIdMatch[1]), eq(schema.media.teamId, teamId)));
      if (!item) return apiError(404, 'NOT_FOUND', 'Media not found');

      // Remove file from disk
      const fp = join(MEDIA_DIR, teamId, item.filename);
      try { unlinkSync(fp); } catch { /* ok if already gone */ }

      // Media deletes are destructive — the file is already gone from disk by
      // this point — so they are attributed for the same reason post deletes
      // are.
      {
        const { sqlite: auditSqlite } = initializeDatabase(teamId);
        recordAudit(auditSqlite, buildAuditRow({
          teamId,
          entity: 'media',
          entityId: mediaIdMatch[1],
          action: 'delete',
          actor: parseActor(getUserId(req)),
          changes: { filename: [item.filename, null] },
        }));
      }

      await db.delete(schema.media).where(eq(schema.media.id, mediaIdMatch[1]));
      return { status: 200, data: { deleted: true, id: mediaIdMatch[1] } };
    } catch (error: any) {
      return apiError(500, 'DATABASE_ERROR', error?.message || 'Failed to delete media');
    }
  }

  // ---- POST /media/:id/save (commit a Generate Media preview into the
  // library by dropping its "pending-save" tag). Silently succeeds when
  // the item is not pending-save so a double-click is safe.
  const mediaSaveMatch = req.path.match(/^\/media\/([a-f0-9-]+)\/save$/);
  if (mediaSaveMatch && req.method === 'POST') {
    try {
      const { db } = initializeDatabase(teamId);
      const [item] = await db
        .select()
        .from(schema.media)
        .where(and(eq(schema.media.id, mediaSaveMatch[1]), eq(schema.media.teamId, teamId)));
      if (!item) return apiError(404, 'NOT_FOUND', 'Media not found');
      let tags: string[] = [];
      try { tags = JSON.parse(item.tags || '[]'); } catch { tags = []; }
      const nextTags = tags.filter((t) => t !== 'pending-save');
      if (nextTags.length !== tags.length) {
        await db
          .update(schema.media)
          .set({ tags: JSON.stringify(nextTags) })
          .where(and(eq(schema.media.id, mediaSaveMatch[1]), eq(schema.media.teamId, teamId)));
      }
      return { status: 200, data: { saved: true, id: mediaSaveMatch[1], tags: nextTags } };
    } catch (error: any) {
      return apiError(500, 'DATABASE_ERROR', error?.message || 'Failed to save media');
    }
  }

  // ---- /integrations (list connected Postiz accounts) ----
  if (req.path === '/integrations' && req.method === 'GET') {
    try {
      const sources = await getBackendSources(req, teamId);
      if (!sources.postiz) {
        return { status: 200, data: { integrations: [] } };
      }
      const raw = sources._postizIntegrations || await getPostizIntegrations(sources.postiz);
      const integrations = (raw || []).map((i: any) => ({
        id: i.id,
        name: i.name,
        identifier: i.identifier,
        picture: i.picture || null,
        disabled: Boolean(i.disabled),
        username: i.username || null,
        profile: i.profile || null,
      }));
      return { status: 200, data: { integrations } };
    } catch (error: any) {
      return apiError(500, 'POSTIZ_ERROR', error?.message || 'Failed to fetch integrations');
    }
  }

  // ---- /config (per-team plugin config — e.g. Postiz API key) ----
  if (req.path === '/config' && req.method === 'GET') {
    try {
      const { db } = initializeDatabase(teamId);
      const rows = db
        .select()
        .from(schema.pluginConfig)
        .where(eq(schema.pluginConfig.teamId, teamId))
        .all();
      const config: Record<string, unknown> = {};
      for (const row of rows) {
        try { config[row.key] = JSON.parse(row.value); } catch { config[row.key] = row.value; }
      }
      return { status: 200, data: { config } };
    } catch (error: any) {
      return apiError(500, 'DATABASE_ERROR', error?.message || 'Failed to read config');
    }
  }

  if (req.path === '/config' && req.method === 'POST') {
    try {
      const body = (req.body || {}) as Record<string, unknown>;
      const { db } = initializeDatabase(teamId);
      const now = new Date().toISOString();

      for (const [key, value] of Object.entries(body)) {
        const valueStr = typeof value === 'string' ? value : JSON.stringify(value);
        // Upsert: try insert, on conflict update
        try {
          db.run(
            sql`INSERT INTO plugin_config (team_id, key, value, updated_at) VALUES (${teamId}, ${key}, ${valueStr}, ${now}) ON CONFLICT(team_id, key) DO UPDATE SET value = ${valueStr}, updated_at = ${now}`
          );
        } catch {
          // Fallback for older SQLite without ON CONFLICT
          const existing = db
            .select()
            .from(schema.pluginConfig)
            .where(and(eq(schema.pluginConfig.teamId, teamId), eq(schema.pluginConfig.key, key)))
            .all();
          if (existing.length > 0) {
            db.update(schema.pluginConfig)
              .set({ value: valueStr, updatedAt: now })
              .where(and(eq(schema.pluginConfig.teamId, teamId), eq(schema.pluginConfig.key, key)))
              .run();
          } else {
            db.insert(schema.pluginConfig)
              .values({ teamId, key, value: valueStr, updatedAt: now })
              .run();
          }
        }
      }

      return { status: 200, data: { ok: true, keys: Object.keys(body) } };
    } catch (error: any) {
      return apiError(500, 'DATABASE_ERROR', error?.message || 'Failed to save config');
    }
  }

  // ---- POST /media/generate (prompt-only text-to-image or text-to-video) ----
  if (req.path === '/media/generate' && req.method === 'POST') {
    try {
      const body = req.body as (GenerationRequest & { filename?: string }) | undefined;
      if (!body?.prompt) {
        return apiError(400, 'VALIDATION_ERROR', 'prompt is required');
      }
      const type: 'image' | 'video' = body.type === 'video' ? 'video' : 'image';
      const userId = getUserId(req);
      const job = startPromptGenerationJob(teamId, {
        prompt: body.prompt,
        type,
        provider: body.provider,
        config: body.config,
        filename: body.filename,
        includeBrand: Boolean((body as any).includeBrand),
        includeAllBrandDocs: Boolean((body as any).includeAllBrandDocs),
      }, userId);
      return { status: 202, data: { job } };
    } catch (error: any) {
      return apiError(400, 'GENERATION_ERROR', error?.message || 'Failed to start generation');
    }
  }

  // ---- POST /media/:id/generate (start async generation job from source) ----
  const generateMatch = req.path.match(/^\/media\/([a-f0-9-]+)\/generate$/);
  if (generateMatch && req.method === 'POST') {
    try {
      const body = req.body as GenerationRequest | undefined;
      if (!body?.prompt || !body?.type) {
        return apiError(400, 'VALIDATION_ERROR', 'prompt and type (image|video) are required');
      }
      if (body.type !== 'image' && body.type !== 'video') {
        return apiError(400, 'VALIDATION_ERROR', 'type must be "image" or "video"');
      }
      const userId = getUserId(req);
      const job = startGenerationJob(teamId, generateMatch[1], body, userId);
      return { status: 202, data: { job } };
    } catch (error: any) {
      const status = error?.message?.includes('not found') ? 404 : 400;
      return apiError(status, 'GENERATION_ERROR', error?.message || 'Failed to start generation');
    }
  }

  // ---- GET /jobs/:id (poll generation job status) ----
  const jobMatch = req.path.match(/^\/jobs\/([a-f0-9-]+)$/);
  if (jobMatch && req.method === 'GET') {
    const job = getJob(teamId, jobMatch[1]);
    if (!job) return apiError(404, 'NOT_FOUND', 'Job not found');
    return { status: 200, data: { job } };
  }

  // ---- POST /posts/:id/sync-metrics — manual refresh for a single post ----
  const syncMetricsMatch = req.path.match(/^\/posts\/([a-f0-9-]+)\/sync-metrics$/);
  if (syncMetricsMatch && req.method === 'POST') {
    const sources = await getBackendSources(req, teamId);
    if (!sources.postiz) {
      return apiError(400, 'NO_POSTIZ_CONFIG', 'Postiz is not configured for this team');
    }
    const result = await syncPostMetrics(teamId, syncMetricsMatch[1], sources.postiz);
    return { status: 200, data: result };
  }

  // ---- POST /analytics/sync-batch — batch sync (hourly workflow) ----
  if (req.path === '/analytics/sync-batch' && req.method === 'POST') {
    const body = req.body as { postIds?: string[] };
    if (!Array.isArray(body?.postIds) || !body.postIds.length) {
      return apiError(400, 'VALIDATION_ERROR', 'postIds array is required');
    }
    const sources = await getBackendSources(req, teamId);
    if (!sources.postiz) {
      return apiError(400, 'NO_POSTIZ_CONFIG', 'Postiz is not configured for this team');
    }
    const results = await syncPostsBatch(teamId, body.postIds, sources.postiz);
    return { status: 200, data: { results } };
  }

  return apiError(501, 'NOT_IMPLEMENTED', `No handler for ${req.method} ${req.path}`);
}

function mimeToExt(mime: string): string {
  const map: Record<string, string> = {
    'image/jpeg': '.jpg', 'image/png': '.png', 'image/gif': '.gif',
    'image/webp': '.webp', 'image/svg+xml': '.svg',
    'video/mp4': '.mp4', 'video/webm': '.webm', 'video/quicktime': '.mov',
    'audio/mpeg': '.mp3', 'audio/wav': '.wav',
  };
  return map[mime] || '';
}
