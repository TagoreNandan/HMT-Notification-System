import {
  checkD1QuotaError,
  clearD1QuotaExceeded,
  DBQueries,
  getD1QuotaStatus,
  isD1QuotaExceeded,
} from "../db/queries";
import { sendEmailNotification } from "../notifications/email";
import { PollingPipeline } from "../polling/pipeline";
import { Env, NotificationEvent } from "../types";

export async function handleApiRequest(request: Request, env: Env): Promise<Response | null> {
  const url = new URL(request.url);
  const path = url.pathname.replace(/\/$/, "");
  const method = request.method.toUpperCase();

  const jsonResponse = (data: any, status = 200) => {
    return new Response(method === "HEAD" ? null : JSON.stringify(data), {
      status,
      headers: {
        "Content-Type": "application/json",
        "Cache-Control": "no-store, no-cache, must-revalidate, proxy-revalidate",
        "Pragma": "no-cache",
        "Expires": "0",
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Allow-Methods": "GET, POST, PUT, DELETE, OPTIONS, HEAD",
        "Access-Control-Allow-Headers": "Content-Type",
      },
    });
  };

  if (method === "OPTIONS") {
    return new Response(null, {
      status: 204,
      headers: {
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Allow-Methods": "GET, POST, PUT, DELETE, OPTIONS, HEAD",
        "Access-Control-Allow-Headers": "Content-Type",
      },
    });
  }

  // GET /health or /api/health
  if ((path === "/health" || path === "/api/health") && (method === "GET" || method === "HEAD")) {
    if (isD1QuotaExceeded()) {
      const quotaStatus = getD1QuotaStatus();
      return jsonResponse({
        status: "degraded_d1_quota_exceeded",
        database: "quota_exceeded",
        message: "Cloudflare D1 daily row read quota exceeded (5M daily read limit). Operations paused to avoid retry loops.",
        quota_resets_at: quotaStatus.resetAtUtc,
        cron_schedule: "*/5 * * * *",
        cron_status: "paused_quota_exceeded",
        notification_channels: {
          ntfy: true,
          resend_email: Boolean(env.RESEND_API_KEY),
          resend_email_status: "paused_d1_quota_exceeded",
        },
        timestamp: new Date().toISOString(),
      }, 200);
    }
  }

  const db = new DBQueries(env.DB);
  await db.initTables();

  // GET /health or /api/health (normal execution)
  if ((path === "/health" || path === "/api/health") && (method === "GET" || method === "HEAD")) {

    try {
      const statusMeta = await db.getCatalogStatus();
      clearD1QuotaExceeded(); // Database query succeeded! Automatically recover circuit breaker.
      const quotaExceededTime = await db.getSystemState("email_quota_exceeded");
      let isQuotaActive = false;
      if (quotaExceededTime) {
        const ageHours = (Date.now() - new Date(quotaExceededTime).getTime()) / (1000 * 3600);
        if (ageHours < 12) {
          isQuotaActive = true;
        }
      }

      // The cron running is not enough: the site must actually have been read successfully.
      const lastCatalogSync = await db.getSystemState("last_successful_catalog_sync");
      const lastScrapeError = await db.getSystemState("last_scrape_error");
      const catalogCount = await db.getSystemState("last_catalog_count");
      const pendingOutbox = await db.getPendingOutboxEvents(50).catch(() => []);

      let status = "healthy";
      if (!statusMeta.last_poll) {
        status = "pending";
      } else {
        const lastPollAgeMinutes = (Date.now() - new Date(statusMeta.last_poll).getTime()) / (1000 * 60);
        const syncAgeMinutes = lastCatalogSync
          ? (Date.now() - new Date(lastCatalogSync).getTime()) / (1000 * 60)
          : Infinity;
        if (lastPollAgeMinutes > 15) {
          status = "degraded_poll_stale";
        } else if (syncAgeMinutes > 30) {
          status = "degraded_scraper_failing";
        } else if (isQuotaActive) {
          status = "degraded_quota_exceeded";
        }
      }

      return jsonResponse({
        status,
        database: "connected",
        cron_schedule: "*/5 * * * *",
        total_watches: statusMeta.total_watches,
        in_stock: statusMeta.in_stock,
        out_of_stock: statusMeta.out_of_stock,
        last_poll: statusMeta.last_poll,
        last_poll_attempt: statusMeta.last_poll_attempt,
        last_catalog_sync: lastCatalogSync,
        listed_on_site: catalogCount ? Number(catalogCount) : null,
        last_scrape_error: lastScrapeError,
        pending_notifications: pendingOutbox.length,
        notification_channels: {
          ntfy: true,
          resend_email: Boolean(env.RESEND_API_KEY) && !isQuotaActive,
          resend_email_status: isQuotaActive ? "quota_exceeded" : Boolean(env.RESEND_API_KEY) ? "active" : "disabled",
          active_recipients: statusMeta.active_recipients,
        },
        timestamp: new Date().toISOString(),
      });
    } catch (err: any) {
      if (checkD1QuotaError(err)) {
        const quotaStatus = getD1QuotaStatus();
        return jsonResponse({
          status: "degraded_d1_quota_exceeded",
          database: "quota_exceeded",
          message: "Cloudflare D1 daily row read quota exceeded (5M daily read limit). Operations paused to avoid retry loops.",
          quota_resets_at: quotaStatus.resetAtUtc,
          cron_schedule: "*/5 * * * *",
          cron_status: "paused_quota_exceeded",
          notification_channels: {
            ntfy: true,
            resend_email: Boolean(env.RESEND_API_KEY),
            resend_email_status: "paused_d1_quota_exceeded",
          },
          timestamp: new Date().toISOString(),
        }, 200);
      }
      return jsonResponse({ status: "error", message: err.message }, 500);
    }
  }

  // GET /api/catalog or /catalog
  if ((path === "/api/catalog" || path === "/catalog") && (method === "GET" || method === "HEAD")) {
    if (isD1QuotaExceeded()) {
      return jsonResponse({ error: "Database read quota temporarily reached. Resets at 00:00 UTC." }, 503);
    }
    try {
      const products = await db.getAllCatalogProducts();
      const formatted = products.map((p) => ({
        id: p.id,
        title: p.title || "HMT Watch",
        url: p.url,
        in_stock: Boolean(p.in_stock),
        price: p.price,
        site_name: p.site_name,
        last_seen: p.last_seen,
        created_at: p.created_at,
      }));
      return jsonResponse(formatted);
    } catch (err: any) {
      if (checkD1QuotaError(err)) {
        return jsonResponse({ error: "Database read quota temporarily reached. Resets at 00:00 UTC." }, 503);
      }
      return jsonResponse({ error: err.message }, 500);
    }
  }

  // GET /api/catalog/status or /catalog/status
  if ((path === "/api/catalog/status" || path === "/catalog/status") && (method === "GET" || method === "HEAD")) {
    try {
      const statusMeta = await db.getCatalogStatus();
      return jsonResponse(statusMeta);
    } catch (err: any) {
      if (checkD1QuotaError(err)) {
        const quotaStatus = getD1QuotaStatus();
        return jsonResponse({
          total_watches: 0,
          in_stock: 0,
          out_of_stock: 0,
          last_catalog_sync: null,
          last_poll: null,
          last_poll_attempt: null,
          next_poll_seconds: 300,
          active_recipients: 0,
          quota_exceeded: true,
          quota_resets_at: quotaStatus.resetAtUtc,
        });
      }
      return jsonResponse({ error: err.message }, 500);
    }
  }

  // POST /api/test-email
  if ((path === "/api/test-email" || path === "/test-email") && method === "POST") {
    try {
      let recipientEmail = "tagorenandan17@gmail.com";
      let recipientId = 1;
      try {
        const recipient = await db.getRecipientById(1);
        if (recipient && recipient.email) {
          recipientEmail = recipient.email;
          recipientId = recipient.id;
        }
      } catch (e) {
        // Safe fallback if D1 read quota is paused/exhausted
      }

      if (!env.RESEND_API_KEY) {
        return jsonResponse({ success: false, message: "RESEND_API_KEY secret is missing" });
      }

      let fromEmail = "HMT Alert <onboarding@resend.dev>";
      if (env.RESEND_FROM_EMAIL && env.RESEND_FROM_EMAIL.includes("@")) {
        const cleaned = env.RESEND_FROM_EMAIL.replace(/[^\x00-\x7F]/g, "").trim();
        if (cleaned.includes("@")) {
          fromEmail = cleaned;
        }
      }

      const testEventId = `evt_verification_${Date.now()}`;
      const nowIso = new Date().toISOString();

      // Log attempt to DB if possible
      try {
        await db.logNotificationAttempt(
          testEventId,
          recipientId,
          "email",
          recipientEmail,
          nowIso,
          "attempted"
        );
      } catch (dbErr) {
        // Safe to continue if D1 is quota-constrained
      }

      const resendResp = await fetch("https://api.resend.com/emails", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${env.RESEND_API_KEY}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          from: fromEmail,
          to: [recipientEmail],
          subject: "HMT Watch Monitor - Notification System Verification",
          text: `SYSTEM VERIFICATION: HMT Notification System

This is an authorized one-time system verification email from your Cloudflare Worker monitor confirming end-to-end provider delivery.

Recipient: ${recipientEmail}
Status: System Operational
Scheduler: */5 * * * *
Timestamp: ${nowIso}

No watch availability or stock states have been modified.`,
          html: `<div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; background-color: #0f172a; color: #f8fafc; padding: 24px; border-radius: 12px; max-width: 520px; margin: 0 auto; border: 1px solid #334155;">
<div style="border-bottom: 1px solid #334155; padding-bottom: 12px; margin-bottom: 16px;">
  <h2 style="margin: 0; color: #38bdf8;">⌚ HMT Watch Monitor — Verification</h2>
</div>
<p style="font-size: 15px; color: #cbd5e1; line-height: 1.6;">This is an authorized one-time system verification email from your Cloudflare Worker monitor confirming end-to-end provider delivery.</p>
<div style="background-color: #1e293b; padding: 16px; border-radius: 8px; margin: 16px 0; border: 1px solid #334155;">
  <p style="margin: 4px 0; font-size: 14px;"><strong>Target Recipient:</strong> ${recipientEmail}</p>
  <p style="margin: 4px 0; font-size: 14px;"><strong>Target Event ID:</strong> <code>${testEventId}</code></p>
  <p style="margin: 4px 0; font-size: 14px;"><strong>Scheduler:</strong> <code>*/5 * * * *</code></p>
  <p style="margin: 4px 0; font-size: 14px;"><strong>Status:</strong> <span style="color: #34d399; font-weight: bold;">Verified Operational</span></p>
  <p style="margin: 4px 0; font-size: 12px; color: #94a3b8;"><strong>Timestamp:</strong> ${nowIso}</p>
</div>
<p style="font-size: 12px; color: #64748b; margin-top: 16px;">Note: This verification email did not create, modify, or simulate any watch restock events.</p>
</div>`,
        }),
      });

      const resendText = await resendResp.text();
      let resendJson: any = null;
      try {
        resendJson = JSON.parse(resendText);
      } catch (e) {}

      const providerId = resendJson?.id || null;
      const success = resendResp.ok;

      // Update DB log if possible
      try {
        if (success) {
          await db.updateNotificationLogStatus(
            testEventId,
            recipientId,
            "email",
            recipientEmail,
            "accepted",
            providerId,
            null
          );
        } else {
          await db.updateNotificationLogStatus(
            testEventId,
            recipientId,
            "email",
            recipientEmail,
            "failed",
            null,
            resendText
          );
        }
      } catch (dbErr) {
        // Safe to ignore if D1 is constrained
      }

      return jsonResponse({
        success,
        status_code: resendResp.status,
        provider_id: providerId,
        recipient: recipientEmail,
        event_id: testEventId,
        resend_response: resendJson || resendText,
      }, success ? 200 : resendResp.status);
    } catch (err: any) {
      return jsonResponse({ error: err.message }, 500);
    }
  }

  // POST /api/catalog/sync or /catalog/sync
  if ((path === "/api/catalog/sync" || path === "/catalog/sync") && method === "POST") {
    if (isD1QuotaExceeded()) {
      const quotaStatus = getD1QuotaStatus();
      return jsonResponse({
        error: "D1 database daily read quota is exhausted (limit resets at 00:00 UTC). Sync temporarily paused to avoid retry loops.",
        resets_at: quotaStatus.resetAtUtc,
      }, 503);
    }
    try {
      const pipeline = new PollingPipeline(env);
      const stats = await pipeline.run();
      return jsonResponse({
        message: "Catalog sync and polling pipeline complete",
        stats: stats,
        timestamp: new Date().toISOString(),
      });
    } catch (err: any) {
      if (checkD1QuotaError(err)) {
        const quotaStatus = getD1QuotaStatus();
        return jsonResponse({
          error: "D1 database daily read quota exceeded during sync. Execution halted safely.",
          resets_at: quotaStatus.resetAtUtc,
        }, 503);
      }
      return jsonResponse({ error: err.message }, 500);
    }
  }

  // RECIPIENT MANAGEMENT ROUTES

  // GET /api/recipients
  if ((path === "/api/recipients" || path === "/recipients") && (method === "GET" || method === "HEAD")) {
    try {
      const recipients = await db.getAllRecipients();
      return jsonResponse(recipients);
    } catch (err: any) {
      if (checkD1QuotaError(err)) {
        return jsonResponse({ error: "D1 database daily read quota exceeded. Recipients unavailable temporarily." }, 503);
      }
      return jsonResponse({ error: err.message || "Failed to load recipients" }, 500);
    }
  }

  // POST /api/recipients
  if ((path === "/api/recipients" || path === "/recipients") && method === "POST") {
    try {
      const body = (await request.json()) as any;
      const created = await db.createRecipient(body);
      return jsonResponse(created, 201);
    } catch (err: any) {
      return jsonResponse({ error: err.message || "Failed to create recipient" }, 400);
    }
  }

  // POST /api/recipients/:id/select-all
  const matchSelectAll = path.match(/^\/(?:api\/)?recipients\/(\d+)\/select-all$/);
  if (matchSelectAll && method === "POST") {
    const recipientId = parseInt(matchSelectAll[1], 10);
    await db.setRecipientSelectAll(recipientId);
    const updated = await db.getRecipientById(recipientId);
    return jsonResponse(updated);
  }

  // POST /api/recipients/:id/clear-all
  const matchClearAll = path.match(/^\/(?:api\/)?recipients\/(\d+)\/clear-all$/);
  if (matchClearAll && method === "POST") {
    const recipientId = parseInt(matchClearAll[1], 10);
    await db.setRecipientClearAll(recipientId);
    const updated = await db.getRecipientById(recipientId);
    return jsonResponse(updated);
  }

  // POST /api/recipients/:id/products
  const matchAddProduct = path.match(/^\/(?:api\/)?recipients\/(\d+)\/products$/);
  if (matchAddProduct && method === "POST") {
    const recipientId = parseInt(matchAddProduct[1], 10);
    const body = (await request.json()) as any;
    const catalogProductId = body.catalog_product_id || body.product_id;
    if (!catalogProductId) {
      return jsonResponse({ error: "catalog_product_id is required" }, 400);
    }
    await db.addRecipientProduct(recipientId, catalogProductId);
    const updated = await db.getRecipientById(recipientId);
    return jsonResponse(updated);
  }

  // DELETE /api/recipients/:id/products/:productId
  const matchDeleteProduct = path.match(/^\/(?:api\/)?recipients\/(\d+)\/products\/(\d+)$/);
  if (matchDeleteProduct && method === "DELETE") {
    const recipientId = parseInt(matchDeleteProduct[1], 10);
    const catalogProductId = parseInt(matchDeleteProduct[2], 10);
    await db.removeRecipientProduct(recipientId, catalogProductId);
    const updated = await db.getRecipientById(recipientId);
    return jsonResponse(updated);
  }

  // GET /api/recipients/:id
  const matchGetRecipient = path.match(/^\/(?:api\/)?recipients\/(\d+)$/);
  if (matchGetRecipient && method === "GET") {
    const recipientId = parseInt(matchGetRecipient[1], 10);
    const r = await db.getRecipientById(recipientId);
    if (!r) return jsonResponse({ error: "Recipient not found" }, 404);
    return jsonResponse(r);
  }

  // PUT /api/recipients/:id
  const matchPutRecipient = path.match(/^\/(?:api\/)?recipients\/(\d+)$/);
  if (matchPutRecipient && method === "PUT") {
    const recipientId = parseInt(matchPutRecipient[1], 10);
    try {
      const body = (await request.json()) as any;
      const updated = await db.updateRecipient(recipientId, body);
      return jsonResponse(updated);
    } catch (err: any) {
      return jsonResponse({ error: err.message || "Failed to update recipient" }, 400);
    }
  }

  // DELETE /api/recipients/:id
  const matchDeleteRecipient = path.match(/^\/(?:api\/)?recipients\/(\d+)$/);
  if (matchDeleteRecipient && method === "DELETE") {
    const recipientId = parseInt(matchDeleteRecipient[1], 10);
    const deleted = await db.deleteRecipient(recipientId);
    if (!deleted) return jsonResponse({ error: "Recipient not found" }, 404);
    return jsonResponse({ message: "Recipient deleted successfully" });
  }

  return null;
}
