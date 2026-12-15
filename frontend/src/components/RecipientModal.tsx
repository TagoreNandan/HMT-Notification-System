import React, { useState, useMemo } from "react";
import type { CatalogProduct, FullRecipient } from "../types";

interface RecipientModalProps {
  recipient: FullRecipient | null; // null if adding new
  catalog: CatalogProduct[];
  onClose: () => void;
  onSave: (data: {
    name: string;
    email: string | null;
    ntfy_topic: string | null;
    email_enabled: boolean;
    ntfy_enabled: boolean;
    active: boolean;
    mode: "all" | "selected";
    selected_product_ids: number[];
  }) => Promise<void>;
}

export const RecipientModal: React.FC<RecipientModalProps> = ({
  recipient,
  catalog,
  onClose,
  onSave,
}) => {
  const [name, setName] = useState(recipient?.name || "");
  const [email, setEmail] = useState(recipient?.email || "");
  const [ntfyTopic, setNtfyTopic] = useState(recipient?.ntfy_topic || "");
  const [emailEnabled, setEmailEnabled] = useState(recipient ? recipient.email_enabled : true);
  const [ntfyEnabled, setNtfyEnabled] = useState(recipient ? recipient.ntfy_enabled : false);
  const [active, setActive] = useState(recipient ? recipient.active : true);
  const [mode, setMode] = useState<"all" | "selected">(recipient?.mode || "all");
  const [selectedProductIds, setSelectedProductIds] = useState<number[]>(
    recipient?.selected_product_ids || []
  );

  const [productSearch, setProductSearch] = useState("");
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Filter products in modal search
  const filteredCatalog = useMemo(() => {
    if (!productSearch.trim()) return catalog;
    const q = productSearch.toLowerCase();
    return catalog.filter(
      (p) => p.title.toLowerCase().includes(q) || (p.site_name || "").toLowerCase().includes(q)
    );
  }, [catalog, productSearch]);

  const handleToggleProduct = (id: number) => {
    setSelectedProductIds((prev) =>
      prev.includes(id) ? prev.filter((pId) => pId !== id) : [...prev, id]
    );
  };

  const handleSelectAll = () => {
    const allIds = catalog.map((p) => p.id);
    setSelectedProductIds(allIds);
  };

  const handleClearAll = () => {
    setSelectedProductIds([]);
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);

    if (!name.trim()) {
      setError("Name is required");
      return;
    }

    if (!emailEnabled && !ntfyEnabled) {
      setError("At least one channel (Email or ntfy) must be enabled");
      return;
    }

    if (emailEnabled && !email.trim()) {
      setError("Email address is required when email channel is enabled");
      return;
    }

    if (ntfyEnabled && !ntfyTopic.trim()) {
      setError("ntfy topic is required when ntfy channel is enabled");
      return;
    }

    setIsSubmitting(true);
    try {
      await onSave({
        name: name.trim(),
        email: email.trim() ? email.trim().toLowerCase() : null,
        ntfy_topic: ntfyTopic.trim() ? ntfyTopic.trim() : null,
        email_enabled: emailEnabled,
        ntfy_enabled: ntfyEnabled,
        active,
        mode,
        selected_product_ids: mode === "selected" ? selectedProductIds : [],
      });
      onClose();
    } catch (err: any) {
      setError(err.message || "Failed to save recipient");
    } finally {
      setIsSubmitting(false);
    }
  };

  return (
    <div
      style={{
        position: "fixed",
        top: 0,
        left: 0,
        right: 0,
        bottom: 0,
        background: "rgba(0, 0, 0, 0.75)",
        backdropFilter: "blur(4px)",
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        zIndex: 1000,
        padding: "16px",
      }}
    >
      <div
        style={{
          background: "#1f2937",
          border: "1px solid #374151",
          borderRadius: "14px",
          width: "100%",
          maxWidth: "600px",
          maxHeight: "90vh",
          display: "flex",
          flexDirection: "column",
          boxShadow: "0 20px 25px -5px rgba(0,0,0,0.5)",
          overflow: "hidden",
        }}
      >
        {/* Header */}
        <div
          style={{
            padding: "18px 24px",
            borderBottom: "1px solid #374151",
            display: "flex",
            justifyContent: "space-between",
            alignItems: "center",
          }}
        >
          <h3 style={{ margin: 0, color: "white", fontSize: "18px", fontWeight: 700 }}>
            {recipient ? "Edit Recipient" : "Add Notification Recipient"}
          </h3>
          <button
            onClick={onClose}
            style={{
              background: "transparent",
              border: "none",
              color: "#9ca3af",
              fontSize: "20px",
              cursor: "pointer",
            }}
          >
            ✕
          </button>
        </div>

        {/* Form Body */}
        <form onSubmit={handleSubmit} style={{ display: "flex", flexDirection: "column", flex: 1, overflow: "hidden" }}>
          <div style={{ padding: "24px", overflowY: "auto", display: "flex", flexDirection: "column", gap: "18px" }}>
            {error && (
              <div
                style={{
                  background: "rgba(239, 68, 68, 0.15)",
                  border: "1px solid rgba(239, 68, 68, 0.4)",
                  color: "#ef4444",
                  padding: "10px 14px",
                  borderRadius: "8px",
                  fontSize: "13px",
                }}
              >
                {error}
              </div>
            )}

            {/* Recipient Name */}
            <div>
              <label style={{ display: "block", color: "#d1d5db", fontSize: "13px", fontWeight: 600, marginBottom: "6px" }}>
                Recipient Name *
              </label>
              <input
                type="text"
                placeholder="e.g. Arzen Nandan"
                value={name}
                onChange={(e) => setName(e.target.value)}
                style={{
                  width: "100%",
                  padding: "10px 12px",
                  background: "#111827",
                  border: "1px solid #374151",
                  borderRadius: "8px",
                  color: "white",
                  fontSize: "14px",
                  boxSizing: "border-box",
                }}
              />
            </div>

            {/* Channels Row */}
            <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "12px" }}>
              {/* Email Input & Toggle */}
              <div style={{ background: "#111827", padding: "12px", borderRadius: "8px", border: "1px solid #374151" }}>
                <label style={{ display: "flex", alignItems: "center", gap: "8px", cursor: "pointer", color: "white", fontWeight: 600, fontSize: "14px", marginBottom: "8px" }}>
                  <input
                    type="checkbox"
                    checked={emailEnabled}
                    onChange={(e) => setEmailEnabled(e.target.checked)}
                  />
                  <span>✉️ Email Channel</span>
                </label>
                <input
                  type="email"
                  placeholder="recipient@example.com"
                  value={email}
                  disabled={!emailEnabled}
                  onChange={(e) => setEmail(e.target.value)}
                  style={{
                    width: "100%",
                    padding: "8px 10px",
                    background: emailEnabled ? "#1f2937" : "#374151",
                    border: "1px solid #4b5563",
                    borderRadius: "6px",
                    color: "white",
                    fontSize: "13px",
                    boxSizing: "border-box",
                  }}
                />
              </div>

              {/* ntfy Input & Toggle */}
              <div style={{ background: "#111827", padding: "12px", borderRadius: "8px", border: "1px solid #374151" }}>
                <label style={{ display: "flex", alignItems: "center", gap: "8px", cursor: "pointer", color: "white", fontWeight: 600, fontSize: "14px", marginBottom: "8px" }}>
                  <input
                    type="checkbox"
                    checked={ntfyEnabled}
                    onChange={(e) => setNtfyEnabled(e.target.checked)}
                  />
                  <span>📲 ntfy Push Channel</span>
                </label>
                <input
                  type="text"
                  placeholder="e.g. hmt-alerts-topic"
                  value={ntfyTopic}
                  disabled={!ntfyEnabled}
                  onChange={(e) => setNtfyTopic(e.target.value)}
                  style={{
                    width: "100%",
                    padding: "8px 10px",
                    background: ntfyEnabled ? "#1f2937" : "#374151",
                    border: "1px solid #4b5563",
                    borderRadius: "6px",
                    color: "white",
                    fontSize: "13px",
                    boxSizing: "border-box",
                  }}
                />
              </div>
            </div>

            {/* Active Switch */}
            <div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
              <input
                type="checkbox"
                id="active_check"
                checked={active}
                onChange={(e) => setActive(e.target.checked)}
              />
              <label htmlFor="active_check" style={{ color: "#d1d5db", fontSize: "14px", fontWeight: 600, cursor: "pointer" }}>
                Active Recipient (Receives alerts when enabled)
              </label>
            </div>

            {/* Product Scope Section */}
            <div>
              <label style={{ display: "block", color: "#d1d5db", fontSize: "13px", fontWeight: 600, marginBottom: "8px" }}>
                Product Notification Scope
              </label>
              <div style={{ display: "flex", gap: "16px" }}>
                <label style={{ display: "flex", alignItems: "center", gap: "8px", cursor: "pointer", color: "white", fontSize: "14px" }}>
                  <input
                    type="radio"
                    name="scope_mode"
                    value="all"
                    checked={mode === "all"}
                    onChange={() => setMode("all")}
                  />
                  <span>🌐 <strong>All Products</strong> (Current & Future Discovered Watches)</span>
                </label>
              </div>

              <div style={{ display: "flex", gap: "16px", marginTop: "8px" }}>
                <label style={{ display: "flex", alignItems: "center", gap: "8px", cursor: "pointer", color: "white", fontSize: "14px" }}>
                  <input
                    type="radio"
                    name="scope_mode"
                    value="selected"
                    checked={mode === "selected"}
                    onChange={() => setMode("selected")}
                  />
                  <span>🎯 <strong>Selected Products Only</strong></span>
                </label>
              </div>
            </div>

            {/* Selected Products Picker */}
            {mode === "selected" && (
              <div style={{ background: "#111827", border: "1px solid #374151", borderRadius: "10px", padding: "14px" }}>
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "10px", flexWrap: "wrap", gap: "8px" }}>
                  <span style={{ color: "#d1d5db", fontSize: "13px", fontWeight: 600 }}>
                    Selected ({selectedProductIds.length} of {catalog.length} products)
                  </span>
                  <div style={{ display: "flex", gap: "8px" }}>
                    <button
                      type="button"
                      onClick={handleSelectAll}
                      style={{
                        background: "#374151",
                        color: "white",
                        border: "none",
                        padding: "4px 10px",
                        borderRadius: "6px",
                        fontSize: "12px",
                        cursor: "pointer",
                      }}
                    >
                      Select All
                    </button>
                    <button
                      type="button"
                      onClick={handleClearAll}
                      style={{
                        background: "#374151",
                        color: "white",
                        border: "none",
                        padding: "4px 10px",
                        borderRadius: "6px",
                        fontSize: "12px",
                        cursor: "pointer",
                      }}
                    >
                      Clear All
                    </button>
                  </div>
                </div>

                <input
                  type="text"
                  placeholder="Filter product list..."
                  value={productSearch}
                  onChange={(e) => setProductSearch(e.target.value)}
                  style={{
                    width: "100%",
                    padding: "8px 10px",
                    background: "#1f2937",
                    border: "1px solid #374151",
                    borderRadius: "6px",
                    color: "white",
                    fontSize: "13px",
                    marginBottom: "10px",
                    boxSizing: "border-box",
                  }}
                />

                <div style={{ maxHeight: "200px", overflowY: "auto", display: "flex", flexDirection: "column", gap: "6px" }}>
                  {filteredCatalog.map((p) => {
                    const isChecked = selectedProductIds.includes(p.id);
                    return (
                      <label
                        key={p.id}
                        style={{
                          display: "flex",
                          alignItems: "center",
                          justifyContent: "space-between",
                          padding: "6px 8px",
                          background: isChecked ? "rgba(59, 130, 246, 0.15)" : "transparent",
                          borderRadius: "6px",
                          cursor: "pointer",
                          fontSize: "13px",
                          color: "white",
                        }}
                      >
                        <div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
                          <input
                            type="checkbox"
                            checked={isChecked}
                            onChange={() => handleToggleProduct(p.id)}
                          />
                          <span>{p.title}</span>
                        </div>
                        <span style={{ fontSize: "11px", color: "#9ca3af" }}>
                          {p.site_name}
                        </span>
                      </label>
                    );
                  })}
                </div>
              </div>
            )}
          </div>

          {/* Footer */}
          <div
            style={{
              padding: "16px 24px",
              borderTop: "1px solid #374151",
              display: "flex",
              justifyContent: "flex-end",
              gap: "10px",
              background: "#111827",
            }}
          >
            <button
              type="button"
              onClick={onClose}
              style={{
                background: "#374151",
                color: "white",
                border: "none",
                padding: "8px 16px",
                borderRadius: "8px",
                fontWeight: 600,
                fontSize: "14px",
                cursor: "pointer",
              }}
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={isSubmitting}
              style={{
                background: "#2563eb",
                color: "white",
                border: "none",
                padding: "8px 20px",
                borderRadius: "8px",
                fontWeight: 700,
                fontSize: "14px",
                cursor: isSubmitting ? "not-allowed" : "pointer",
                opacity: isSubmitting ? 0.7 : 1,
              }}
            >
              {isSubmitting ? "Saving..." : "Save Recipient"}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
};
