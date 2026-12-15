import { DBQueries } from "../db/queries";
import { Env, FullRecipient, NotificationEvent } from "../types";
import { sendEmailNotification } from "./email";
import { sendNtfyNotification } from "./ntfy";

const ALLOWED_EMAIL_EVENTS = new Set(["back_in_stock", "new_product", "new_model"]);

export async function dispatchEvent(
  env: Env,
  db: DBQueries,
  event: NotificationEvent,
  preloadedRecipients?: FullRecipient[],
  loggedSet?: Set<string>
): Promise<{ ntfySent: number; emailSent: number; failed: number }> {
  let ntfySentCount = 0;
  let emailSentCount = 0;
  let failedCount = 0;
  const nowIso = new Date().toISOString();

  const quotaExceededTime = await db.getSystemState("email_quota_exceeded");
  let isQuotaActive = false;
  if (quotaExceededTime) {
    const ageHours = (Date.now() - new Date(quotaExceededTime).getTime()) / (1000 * 3600);
    if (ageHours < 12) {
      isQuotaActive = true;
    }
  }

  // Policy check for email dispatch:
  // 1. BACK_IN_STOCK: allowed ONLY if product is currently in_stock
  // 2. NEW_PRODUCT / NEW_MODEL: allowed ONLY if product is currently in_stock
  // 3. OUT_OF_STOCK, PRICE_CHANGE, or newly discovered OUT_OF_STOCK products are SUPPRESSED.
  const isEmailAllowed =
    (event.event_type === "back_in_stock" && Boolean(event.in_stock)) ||
    ((event.event_type === "new_product" || event.event_type === "new_model") && Boolean(event.in_stock));

  // Get matching recipients for this catalog product (uses preloaded recipients if provided)
  const matchingRecipients = await db.getMatchingRecipientsForEvent(
    event.product_id,
    preloadedRecipients
  );

  if (matchingRecipients.length > 0) {
    for (const recipient of matchingRecipients) {
      // 1. ntfy Mobile Push
      if (recipient.ntfy_enabled && recipient.ntfy_topic) {
        const logKey = `${event.event_id}:${recipient.id}:ntfy:${recipient.ntfy_topic}`;
        const isLogged = loggedSet
          ? loggedSet.has(logKey)
          : await db.isNotificationLogged(
            event.event_id,
            recipient.id,
            "ntfy",
            recipient.ntfy_topic
          );

        if (!isLogged) {
          const claimed = await db.logNotificationAttempt(
            event.event_id,
            recipient.id,
            "ntfy",
            recipient.ntfy_topic,
            nowIso,
            "attempted"
          );

          if (claimed) {
            if (loggedSet) loggedSet.add(logKey);
            const success = await sendNtfyNotification(env, event, recipient.ntfy_topic);
            if (success) {
              await db.updateNotificationLogStatus(
                event.event_id,
                recipient.id,
                "ntfy",
                recipient.ntfy_topic,
                "accepted"
              );
              ntfySentCount++;
            } else {
              await db.updateNotificationLogStatus(
                event.event_id,
                recipient.id,
                "ntfy",
                recipient.ntfy_topic,
                "failed",
                null,
                "ntfy push failed"
              );
              if (loggedSet) loggedSet.delete(logKey);
              failedCount++;
            }
          }
        } else {
          console.log(
            `ntfy push already sent to recipient ${recipient.id} (${recipient.name}) for event ${event.event_id}`
          );
        }
      }

      // 2. Resend Email
      if (recipient.email_enabled && recipient.email) {
        if (!isEmailAllowed) {
          console.log(
            `Email alert skipped for recipient ${recipient.id} (${recipient.name}): event_type '${event.event_type}' is suppressed for email.`
          );
        } else if (isQuotaActive) {
          console.warn(
            `Email alert paused for recipient ${recipient.id} (${recipient.name}): Resend daily quota limit active.`
          );
        } else {
          const logKey = `${event.event_id}:${recipient.id}:email:${recipient.email}`;
          const isLogged = loggedSet
            ? loggedSet.has(logKey)
            : await db.isNotificationLogged(
              event.event_id,
              recipient.id,
              "email",
              recipient.email
            );

          if (!isLogged) {
            const claimed = await db.logNotificationAttempt(
              event.event_id,
              recipient.id,
              "email",
              recipient.email,
              nowIso,
              "attempted"
            );

            if (claimed) {
              if (loggedSet) loggedSet.add(logKey);
              const sendResult = await sendEmailNotification(env, event, recipient.email);
              if (sendResult.success) {
                await db.updateNotificationLogStatus(
                  event.event_id,
                  recipient.id,
                  "email",
                  recipient.email,
                  "accepted",
                  sendResult.providerId || null,
                  null
                );
                emailSentCount++;
              } else {
                await db.updateNotificationLogStatus(
                  event.event_id,
                  recipient.id,
                  "email",
                  recipient.email,
                  "failed",
                  null,
                  sendResult.error || "Email delivery failed"
                );
                if (loggedSet) loggedSet.delete(logKey);
                if (!sendResult.permanent) failedCount++;
              }
            } else {
              console.log(
                `Email alert already claimed/sent by another worker for recipient ${recipient.id} (${recipient.name}) for event ${event.event_id}`
              );
            }
          } else {
            console.log(
              `Email alert already sent to recipient ${recipient.id} (${recipient.name}) for event ${event.event_id}`
            );
          }
        }
      }
    }
  } else {
    // Legacy Fallback for backward compatibility if no D1 recipients are defined yet
    if (env.NTFY_TOPIC) {
      const logKey = `${event.event_id}:7:ntfy:${env.NTFY_TOPIC}`;
      const isLogged = loggedSet
        ? loggedSet.has(logKey)
        : await db.isNotificationLogged(
          event.event_id,
          7,
          "ntfy",
          env.NTFY_TOPIC
        );
      if (!isLogged) {
        const claimed = await db.logNotificationAttempt(
          event.event_id,
          7,
          "ntfy",
          env.NTFY_TOPIC,
          nowIso,
          "attempted"
        );
        if (claimed) {
          if (loggedSet) loggedSet.add(logKey);
          const success = await sendNtfyNotification(env, event, env.NTFY_TOPIC);
          if (success) {
            await db.updateNotificationLogStatus(
              event.event_id,
              7,
              "ntfy",
              env.NTFY_TOPIC,
              "accepted"
            );
            ntfySentCount++;
          } else {
            await db.updateNotificationLogStatus(
              event.event_id,
              7,
              "ntfy",
              env.NTFY_TOPIC,
              "failed",
              null,
              "ntfy push failed"
            );
            if (loggedSet) loggedSet.delete(logKey);
            failedCount++;
          }
        }
      }
    }

    if (env.RESEND_API_KEY && env.RESEND_TO_EMAIL && isEmailAllowed) {
      const logKey = `${event.event_id}:7:email:${env.RESEND_TO_EMAIL}`;
      const isLogged = loggedSet
        ? loggedSet.has(logKey)
        : await db.isNotificationLogged(
          event.event_id,
          7,
          "email",
          env.RESEND_TO_EMAIL
        );
      if (!isLogged) {
        const claimed = await db.logNotificationAttempt(
          event.event_id,
          7,
          "email",
          env.RESEND_TO_EMAIL,
          nowIso,
          "attempted"
        );
        if (claimed) {
          if (loggedSet) loggedSet.add(logKey);
          const sendResult = await sendEmailNotification(env, event, env.RESEND_TO_EMAIL);
          if (sendResult.success) {
            await db.updateNotificationLogStatus(
              event.event_id,
              7,
              "email",
              env.RESEND_TO_EMAIL,
              "accepted",
              sendResult.providerId || null,
              null
            );
            emailSentCount++;
          } else {
            await db.updateNotificationLogStatus(
              event.event_id,
              7,
              "email",
              env.RESEND_TO_EMAIL,
              "failed",
              null,
              sendResult.error || "Email delivery failed"
            );
            if (loggedSet) loggedSet.delete(logKey);
            if (!sendResult.permanent) failedCount++;
          }
        }
      }
    }
  }

  return { ntfySent: ntfySentCount, emailSent: emailSentCount, failed: failedCount };
}
