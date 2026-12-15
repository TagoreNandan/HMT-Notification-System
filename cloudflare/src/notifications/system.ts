import { Env, FullRecipient } from "../types";
import { sendMail } from "./email";

export interface SystemAlert {
  title: string;
  body: string;
  priority: "min" | "low" | "default" | "high";
  tags: string;
}

/**
 * Sends an operational message (scraper broken / recovered / weekly heartbeat) to every active
 * recipient on every enabled channel, falling back to the legacy env destinations when no
 * recipients exist. Returns the number of deliveries the providers accepted.
 */
export async function sendSystemAlert(env: Env, recipients: FullRecipient[], alert: SystemAlert): Promise<number> {
  const ntfyTopics = new Set<string>();
  const emails = new Set<string>();

  for (const r of recipients.filter((r) => r.active)) {
    if (r.ntfy_enabled && r.ntfy_topic) ntfyTopics.add(r.ntfy_topic);
    if (r.email_enabled && r.email) emails.add(r.email);
  }
  if (ntfyTopics.size === 0 && emails.size === 0) {
    if (env.NTFY_TOPIC) ntfyTopics.add(env.NTFY_TOPIC);
    if (env.RESEND_TO_EMAIL) emails.add(env.RESEND_TO_EMAIL);
  }

  let delivered = 0;
  const serverUrl = (env.NTFY_SERVER_URL || "https://ntfy.sh").replace(/\/$/, "");
  for (const topic of ntfyTopics) {
    try {
      const res = await fetch(`${serverUrl}/${topic.replace(/^\//, "")}`, {
        method: "POST",
        headers: {
          Title: alert.title,
          Tags: alert.tags,
          Priority: alert.priority,
          "Content-Type": "text/plain; charset=utf-8",
        },
        body: alert.body,
      });
      if (res.ok) delivered++;
      else console.error(`[SYSTEM ALERT] ntfy ${topic} returned HTTP ${res.status}`);
    } catch (err) {
      console.error(`[SYSTEM ALERT] ntfy ${topic} failed:`, err);
    }
  }

  for (const email of emails) {
    const result = await sendMail(env, { to: email, subject: alert.title, text: alert.body });
    if (result.success) delivered++;
    else console.error(`[SYSTEM ALERT] email to ${email} failed: ${result.error}`);
  }

  console.log(`[SYSTEM ALERT] "${alert.title}" delivered ${delivered} time(s)`);
  return delivered;
}
