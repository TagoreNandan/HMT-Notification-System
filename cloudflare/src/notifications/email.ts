import { DBQueries } from "../db/queries";
import { Env, NotificationEvent } from "../types";

export interface EmailSendResult {
  success: boolean;
  providerId?: string;
  error?: string;
  // Provider rejected the request outright (e.g. unverified sender/recipient); retrying won't help.
  permanent?: boolean;
}

export async function sendEmailNotification(
  env: Env,
  event: NotificationEvent,
  recipientEmail: string
): Promise<EmailSendResult> {
  if (!recipientEmail) {
    console.log("Email notification skipped: No recipient email provided");
    return { success: false, error: "No recipient email provided" };
  }

  const result = await sendMail(env, {
    to: recipientEmail,
    subject: formatSubject(event),
    text: formatPlainTextEmail(event),
    html: formatHtmlEmail(event),
  });
  if (result.success) {
    console.log(`Email alert sent to ${recipientEmail} for event ${event.event_id} (provider_id=${result.providerId || "ok"})`);
  }
  return result;
}

export interface MailMessage {
  to: string;
  subject: string;
  text: string;
  html?: string;
}

/**
 * RESEND_RECIPIENT_KEYS is a JSON object mapping a recipient address to that person's own Resend API key.
 * A free Resend account (no verified domain) can only deliver to its owner's address, so a recipient with
 * their own key can be reached without a domain.
 */
export function getRecipientResendKey(env: Env, to: string): string | null {
  if (!env.RESEND_RECIPIENT_KEYS) return null;
  try {
    const map = JSON.parse(env.RESEND_RECIPIENT_KEYS) as Record<string, string>;
    const target = to.trim().toLowerCase();
    for (const [email, key] of Object.entries(map)) {
      if (email.trim().toLowerCase() === target && key) return key.trim();
    }
  } catch (err) {
    console.error("RESEND_RECIPIENT_KEYS is not valid JSON:", err);
  }
  return null;
}

export async function sendMail(env: Env, msg: MailMessage): Promise<EmailSendResult> {
  const recipientKey = getRecipientResendKey(env, msg.to);
  const apiKey = recipientKey || env.RESEND_API_KEY;
  if (!apiKey) {
    console.log("Email notification skipped: RESEND_API_KEY not configured");
    return { success: false, error: "RESEND_API_KEY not configured" };
  }

  let fromEmail = "HMT Alert <onboarding@resend.dev>";
  // A recipient's own key has no verified domain, so it must use Resend's sandbox sender.
  if (!recipientKey && env.RESEND_FROM_EMAIL && env.RESEND_FROM_EMAIL.includes("@")) {
    const cleaned = env.RESEND_FROM_EMAIL.replace(/[^\x00-\x7F]/g, "").trim();
    if (cleaned.includes("@")) {
      fromEmail = cleaned;
    }
  }

  try {
    const res = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        from: fromEmail,
        to: [msg.to],
        subject: msg.subject,
        text: msg.text,
        ...(msg.html ? { html: msg.html } : {}),
      }),
    });

    if (!res.ok) {
      const errText = await res.text();
      const isQuotaError =
        res.status === 429 ||
        res.status === 402 ||
        /quota|daily limit|rate limit/i.test(errText);

      // Only the main account's quota pauses email globally; a recipient's own account affects only them.
      if (isQuotaError && !recipientKey && env.DB) {
        try {
          const db = new DBQueries(env.DB);
          await db.setSystemState("email_quota_exceeded", new Date().toISOString());
        } catch (dbErr) {
          console.warn("Could not save email_quota_exceeded state to D1:", dbErr);
        }
      }

      console.error(
        `Resend Email API failed for ${msg.to} with HTTP ${res.status} (quota_limited=${isQuotaError}): ${errText}`
      );
      return {
        success: false,
        error: `HTTP ${res.status}: ${errText}`,
        permanent: res.status >= 400 && res.status < 500 && !isQuotaError,
      };
    }

    const data = (await res.json().catch(() => ({}))) as { id?: string };
    return { success: true, providerId: data.id };
  } catch (err: any) {
    console.error(`Email dispatch error for recipient ${msg.to}:`, err);
    return { success: false, error: err?.message || String(err) };
  }
}

function formatSubject(event: NotificationEvent): string {
  if (event.event_type === "back_in_stock") {
    return `HMT Watch Back in Stock: ${event.title}`;
  }
  if (event.event_type === "new_model" || event.event_type === "new_product") {
    return `HMT Watch Available: ${event.title}`;
  }
  return `HMT Watch Alert: ${event.title}`;
}

function formatPlainTextEmail(event: NotificationEvent): string {
  const priceFormatted = event.price !== null && event.price !== undefined
    ? `₹${event.price.toLocaleString("en-IN")}`
    : "Price available on website";
  const actionLine = event.event_type === "back_in_stock"
    ? `Good news! ${event.title} is back in stock.`
    : `Good news! ${event.title} is now available for purchase.`;

  return `${actionLine}

Price: ${priceFormatted}
Buy it here: ${event.url}

Hurry up and buy it before it sells out!`;
}

function formatHtmlEmail(event: NotificationEvent): string {
  const priceFormatted = event.price !== null && event.price !== undefined
    ? `₹${event.price.toLocaleString("en-IN")}`
    : "Price available on website";

  const actionLine = event.event_type === "back_in_stock"
    ? `Good news! <strong>${event.title}</strong> is back in stock.`
    : `Good news! <strong>${event.title}</strong> is now available for purchase.`;

  const stockBadge = event.in_stock
    ? `<span style="background-color: #10B981; color: white; padding: 4px 12px; border-radius: 9999px; font-weight: bold; font-size: 14px;">IN STOCK</span>`
    : `<span style="background-color: #EF4444; color: white; padding: 4px 12px; border-radius: 9999px; font-weight: bold; font-size: 14px;">OUT OF STOCK</span>`;

  const imageBlock = event.image_url
    ? `<div style="text-align: center; margin-bottom: 20px;">
        <img src="${event.image_url}" alt="${event.title}" style="max-width: 100%; max-height: 250px; border-radius: 8px; object-fit: contain;" />
       </div>`
    : "";

  return `
    <!DOCTYPE html>
    <html>
    <head>
      <meta charset="utf-8">
      <title>${event.title}</title>
    </head>
    <body style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; background-color: #0f172a; color: #f8fafc; margin: 0; padding: 20px;">
      <div style="max-width: 520px; margin: 0 auto; background-color: #1e293b; border-radius: 12px; border: 1px solid #334155; padding: 24px; box-shadow: 0 10px 25px rgba(0,0,0,0.5);">
        <div style="display: flex; justify-content: space-between; align-items: center; border-bottom: 1px solid #334155; padding-bottom: 16px; margin-bottom: 20px;">
          <h2 style="margin: 0; color: #38bdf8; font-size: 20px;">⌚ HMT Watch Monitor</h2>
          ${stockBadge}
        </div>
        ${imageBlock}
        <h1 style="font-size: 22px; margin: 0 0 12px 0; color: #ffffff;">${event.title}</h1>
        <p style="font-size: 16px; line-height: 1.5; color: #f1f5f9; margin-bottom: 16px;">${actionLine}</p>
        <div style="background-color: #0f172a; border-radius: 8px; padding: 16px; margin-bottom: 20px; border: 1px solid #334155;">
          <div style="font-size: 15px; color: #94a3b8; margin-bottom: 6px;">Price: <strong style="font-size: 20px; color: #34d399;">${priceFormatted}</strong></div>
          <div style="font-size: 14px; color: #94a3b8; word-break: break-all;">Product: <a href="${event.url}" style="color: #38bdf8; text-decoration: underline;">${event.url}</a></div>
          <div style="color: #64748b; font-size: 12px; margin-top: 10px;">Detected at: ${new Date(event.occurred_at).toLocaleString("en-IN", { timeZone: "Asia/Kolkata" })}</div>
        </div>
        <p style="font-size: 16px; font-weight: bold; color: #fbbf24; margin: 16px 0; text-align: center;">Hurry up and buy it before it sells out!</p>
        <div style="text-align: center; margin-top: 24px;">
          <a href="${event.url}" style="display: inline-block; background-color: #0284c7; color: #ffffff; text-decoration: none; padding: 14px 32px; border-radius: 8px; font-weight: bold; font-size: 16px; box-shadow: 0 4px 12px rgba(2, 132, 199, 0.4);">Buy Now on HMT →</a>
        </div>
      </div>
    </body>
    </html>
  `;
}

