import React from "react";
import type { FullRecipient } from "../types";

interface RecipientListProps {
  recipients: FullRecipient[];
  onAddRecipient: () => void;
  onEditRecipient: (recipient: FullRecipient) => void;
  onDeleteRecipient: (id: number) => void;
  onToggleActive: (recipient: FullRecipient) => void;
}

export const RecipientList: React.FC<RecipientListProps> = React.memo(
  ({ recipients, onAddRecipient, onEditRecipient, onDeleteRecipient, onToggleActive }) => {
    return (
      <div
        style={{
          background: "#1f2937",
          border: "1px solid #374151",
          borderRadius: "14px",
          padding: "20px",
          marginBottom: "28px",
        }}
      >
        <div
          style={{
            display: "flex",
            justifyContent: "space-between",
            alignItems: "center",
            marginBottom: "16px",
            flexWrap: "wrap",
            gap: "12px",
          }}
        >
          <div>
            <h3 style={{ margin: 0, color: "white", fontSize: "18px", fontWeight: 700 }}>
              📢 Notification Recipients ({recipients.length})
            </h3>
            <p style={{ margin: "4px 0 0 0", color: "#9ca3af", fontSize: "13px" }}>
              All catalog products are monitored automatically. Configure who receives alert notifications.
            </p>
          </div>

          <button
            onClick={onAddRecipient}
            style={{
              background: "#2563eb",
              color: "white",
              border: "none",
              padding: "9px 16px",
              borderRadius: "8px",
              fontWeight: 700,
              fontSize: "13px",
              cursor: "pointer",
              display: "flex",
              alignItems: "center",
              gap: "6px",
              transition: "background 0.15s",
            }}
          >
            <span>+</span> Add Recipient
          </button>
        </div>

        {recipients.length === 0 ? (
          <div
            style={{
              background: "#111827",
              border: "1px dashed #374151",
              borderRadius: "10px",
              padding: "24px",
              textAlign: "center",
              color: "#9ca3af",
            }}
          >
            No notification recipients configured yet. Add a recipient to start receiving stock alert emails & push notifications!
          </div>
        ) : (
          <div
            style={{
              display: "grid",
              gridTemplateColumns: "repeat(auto-fill, minmax(320px, 1fr))",
              gap: "14px",
            }}
          >
            {recipients.map((r) => (
              <div
                key={r.id}
                style={{
                  background: "#111827",
                  border: `1px solid ${r.active ? "#374151" : "#1f2937"}`,
                  borderRadius: "10px",
                  padding: "16px",
                  display: "flex",
                  flexDirection: "column",
                  justifyContent: "space-between",
                  opacity: r.active ? 1 : 0.6,
                  gap: "12px",
                }}
              >
                <div>
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: "8px" }}>
                    <div>
                      <div style={{ fontSize: "16px", fontWeight: 700, color: "white" }}>
                        {r.name}
                      </div>
                      {r.email && (
                        <div style={{ fontSize: "13px", color: "#9ca3af", marginTop: "2px" }}>
                          ✉️ {r.email}
                        </div>
                      )}
                      {r.ntfy_topic && (
                        <div style={{ fontSize: "13px", color: "#60a5fa", marginTop: "2px" }}>
                          📲 ntfy: {r.ntfy_topic}
                        </div>
                      )}
                    </div>

                    <button
                      onClick={() => onToggleActive(r)}
                      title={r.active ? "Click to disable recipient" : "Click to enable recipient"}
                      style={{
                        background: r.active ? "rgba(16, 185, 129, 0.15)" : "rgba(156, 163, 175, 0.15)",
                        color: r.active ? "#10b981" : "#9ca3af",
                        border: `1px solid ${r.active ? "rgba(16, 185, 129, 0.4)" : "#374151"}`,
                        padding: "3px 8px",
                        borderRadius: "12px",
                        fontSize: "11px",
                        fontWeight: 700,
                        cursor: "pointer",
                      }}
                    >
                      {r.active ? "Active" : "Inactive"}
                    </button>
                  </div>

                  {/* Scope & Channels Badges */}
                  <div style={{ display: "flex", gap: "6px", flexWrap: "wrap", marginTop: "12px" }}>
                    {/* Scope Badge */}
                    <span
                      style={{
                        background: r.mode === "all" ? "rgba(147, 51, 234, 0.15)" : "rgba(234, 88, 12, 0.15)",
                        color: r.mode === "all" ? "#c084fc" : "#fb923c",
                        border: `1px solid ${r.mode === "all" ? "rgba(147, 51, 234, 0.3)" : "rgba(234, 88, 12, 0.3)"}`,
                        padding: "2px 8px",
                        borderRadius: "4px",
                        fontSize: "11px",
                        fontWeight: 600,
                      }}
                    >
                      {r.mode === "all"
                        ? "🌐 All Products"
                        : `🎯 ${r.selected_product_ids.length} Selected Product${r.selected_product_ids.length === 1 ? "" : "s"}`}
                    </span>

                    {/* Email Badge */}
                    {r.email_enabled && (
                      <span
                        style={{
                          background: "rgba(59, 130, 246, 0.15)",
                          color: "#60a5fa",
                          border: "1px solid rgba(59, 130, 246, 0.3)",
                          padding: "2px 8px",
                          borderRadius: "4px",
                          fontSize: "11px",
                          fontWeight: 600,
                        }}
                      >
                        Email Enabled
                      </span>
                    )}

                    {/* ntfy Badge */}
                    {r.ntfy_enabled && (
                      <span
                        style={{
                          background: "rgba(16, 185, 129, 0.15)",
                          color: "#34d399",
                          border: "1px solid rgba(16, 185, 129, 0.3)",
                          padding: "2px 8px",
                          borderRadius: "4px",
                          fontSize: "11px",
                          fontWeight: 600,
                        }}
                      >
                        ntfy Push Enabled
                      </span>
                    )}
                  </div>
                </div>

                {/* Actions */}
                <div style={{ display: "flex", gap: "8px", marginTop: "8px" }}>
                  <button
                    onClick={() => onEditRecipient(r)}
                    style={{
                      flex: 1,
                      background: "#374151",
                      color: "white",
                      border: "none",
                      padding: "6px 12px",
                      borderRadius: "6px",
                      fontSize: "12px",
                      fontWeight: 600,
                      cursor: "pointer",
                    }}
                  >
                    Manage / Edit
                  </button>
                  <button
                    onClick={() => onDeleteRecipient(r.id)}
                    style={{
                      background: "rgba(239, 68, 68, 0.15)",
                      color: "#ef4444",
                      border: "1px solid rgba(239, 68, 68, 0.3)",
                      padding: "6px 12px",
                      borderRadius: "6px",
                      fontSize: "12px",
                      fontWeight: 600,
                      cursor: "pointer",
                    }}
                  >
                    Delete
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
    );
  }
);
RecipientList.displayName = "RecipientList";
