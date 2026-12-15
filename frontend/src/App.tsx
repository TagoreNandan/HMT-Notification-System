import { useEffect, useState, useMemo, useCallback } from "react";
import type { CatalogProduct, DashboardStats, FullRecipient, StockFilter, StoreFilter, Toast } from "./types";
import { parseCollection, parseColor, cleanStoreName } from "./utils";
import { Navbar } from "./components/Navbar";
import { Dashboard } from "./components/Dashboard";
import { FilterBar } from "./components/FilterBar";
import { ProductCard } from "./components/ProductCard";
import { SkeletonCard } from "./components/SkeletonCard";
import { EmptyState } from "./components/EmptyState";
import { ToastContainer } from "./components/ToastContainer";
import { RecipientList } from "./components/RecipientList";
import { RecipientModal } from "./components/RecipientModal";

const API_BASE = (import.meta.env.VITE_API_BASE_URL || "").replace(/\/$/, "");

export default function App() {
  const [catalog, setCatalog] = useState<CatalogProduct[]>([]);
  const [recipients, setRecipients] = useState<FullRecipient[]>([]);
  const [isCatalogLoading, setIsCatalogLoading] = useState(true);
  const [isRefreshing, setIsRefreshing] = useState(false);

  // Recipient Modal State
  const [isModalOpen, setIsModalOpen] = useState(false);
  const [editingRecipient, setEditingRecipient] = useState<FullRecipient | null>(null);

  // Search & Filters State
  const [search, setSearch] = useState("");
  const [stockFilter, setStockFilter] = useState<StockFilter>("all");
  const [storeFilter, setStoreFilter] = useState<StoreFilter>("all");
  const [collectionFilter, setCollectionFilter] = useState("all");

  // Dashboard & Status State
  const [statusMeta, setStatusMeta] = useState<{
    last_catalog_sync: string | null;
    last_poll: string | null;
    next_poll_seconds: number;
    active_recipients: number;
    quota_exceeded?: boolean;
    quota_resets_at?: string;
    system_status?: string;
  }>({
    last_catalog_sync: null,
    last_poll: null,
    next_poll_seconds: 300,
    active_recipients: 0,
  });

  const [nextPollCountdown, setNextPollCountdown] = useState<number>(300);

  // Toast Notifications State
  const [toasts, setToasts] = useState<Toast[]>([]);

  const addToast = useCallback((message: string, type: Toast["type"] = "info") => {
    const id = Math.random().toString(36).substring(2, 9);
    setToasts((prev) => [...prev, { id, message, type }]);

    setTimeout(() => {
      setToasts((prev) => prev.filter((t) => t.id !== id));
    }, 3500);
  }, []);

  const dismissToast = useCallback((id: string) => {
    setToasts((prev) => prev.filter((t) => t.id !== id));
  }, []);

  // Fetch Catalog Data with local cache fallback
  const loadCatalog = useCallback(async () => {
    try {
      const res = await fetch(`${API_BASE}/catalog`);
      if (res.status === 503) {
        const cached = localStorage.getItem("hmt_catalog_cache");
        if (cached) {
          try {
            setCatalog(JSON.parse(cached));
            addToast("Displaying cached catalog (Cloudflare D1 daily quota limit active)", "info");
            return;
          } catch (e) {}
        }
        addToast("Database quota limit reached. Resets at 00:00 UTC.", "warning");
        return;
      }

      if (!res.ok) throw new Error("Failed to load catalog");
      const data = await res.json();
      if (Array.isArray(data)) {
        setCatalog(data);
        localStorage.setItem("hmt_catalog_cache", JSON.stringify(data));
      }
    } catch (err) {
      console.error(err);
      const cached = localStorage.getItem("hmt_catalog_cache");
      if (cached) {
        try {
          setCatalog(JSON.parse(cached));
          addToast("Displaying cached catalog offline", "info");
          return;
        } catch (e) {}
      }
      addToast("Failed to connect to backend server", "error");
    }
  }, [addToast]);

  // Fetch Notification Recipients
  const loadRecipients = useCallback(async () => {
    try {
      const res = await fetch(`${API_BASE}/recipients`);
      if (res.ok) {
        const data = await res.json();
        if (Array.isArray(data)) {
          setRecipients(data);
        }
      }
    } catch (err) {
      console.error(err);
    }
  }, []);

  // Fetch Status Metadata & Health
  const loadStatusMeta = useCallback(async () => {
    try {
      const [statusRes, healthRes] = await Promise.allSettled([
        fetch(`${API_BASE}/catalog/status`),
        fetch(`${API_BASE}/health`),
      ]);

      let isQuota = false;
      let resetsAt: string | undefined;
      let sysStatus = "healthy";

      if (healthRes.status === "fulfilled" && healthRes.value.ok) {
        const h = await healthRes.value.json();
        if (h.status === "degraded_d1_quota_exceeded" || h.database === "quota_exceeded") {
          isQuota = true;
          resetsAt = h.quota_resets_at;
          sysStatus = "degraded_d1_quota_exceeded";
        } else if (h.status === "degraded_poll_stale") {
          sysStatus = "degraded_poll_stale";
        }
      }

      if (statusRes.status === "fulfilled" && statusRes.value.ok) {
        const meta = await statusRes.value.json();
        if (meta.quota_exceeded) {
          isQuota = true;
          resetsAt = meta.quota_resets_at;
          sysStatus = "degraded_d1_quota_exceeded";
        }

        setStatusMeta({
          last_catalog_sync: meta.last_catalog_sync,
          last_poll: meta.last_poll,
          next_poll_seconds: meta.next_poll_seconds || 300,
          active_recipients: meta.active_recipients || 0,
          quota_exceeded: isQuota,
          quota_resets_at: resetsAt,
          system_status: sysStatus,
        });
        setNextPollCountdown(meta.next_poll_seconds || 300);
      }
    } catch (err) {
      console.error(err);
    }
  }, []);

  // Initial Load
  useEffect(() => {
    async function init() {
      setIsCatalogLoading(true);
      await Promise.all([loadCatalog(), loadRecipients(), loadStatusMeta()]);
      setIsCatalogLoading(false);
    }
    init();
  }, [loadCatalog, loadRecipients, loadStatusMeta]);

  // Next Poll Countdown Timer (5-minute / 300s cycle)
  useEffect(() => {
    const timer = setInterval(() => {
      setNextPollCountdown((prev) => {
        if (prev <= 1) {
          loadCatalog();
          loadStatusMeta();
          addToast("Polling cycle completed", "info");
          return 300;
        }
        return prev - 1;
      });
    }, 1000);
    return () => clearInterval(timer);
  }, [loadCatalog, loadStatusMeta, addToast]);

  // Manual Catalog Refresh Trigger
  const handleManualRefresh = async () => {
    setIsRefreshing(true);
    try {
      const res = await fetch(`${API_BASE}/catalog/sync`, { method: "POST" });
      if (!res.ok) throw new Error("Sync failed");
      await Promise.all([loadCatalog(), loadRecipients(), loadStatusMeta()]);
      addToast("Catalog synced successfully!", "success");
    } catch (err) {
      console.error(err);
      addToast("Failed to refresh catalog", "error");
    } finally {
      setIsRefreshing(false);
    }
  };

  // Recipient Management Actions
  const handleAddRecipient = () => {
    setEditingRecipient(null);
    setIsModalOpen(true);
  };

  const handleEditRecipient = (r: FullRecipient) => {
    setEditingRecipient(r);
    setIsModalOpen(true);
  };

  const handleDeleteRecipient = async (id: number) => {
    if (!confirm("Are you sure you want to remove this notification recipient?")) return;
    try {
      const res = await fetch(`${API_BASE}/recipients/${id}`, { method: "DELETE" });
      if (!res.ok) throw new Error("Failed to delete recipient");
      setRecipients((prev) => prev.filter((r) => r.id !== id));
      loadStatusMeta();
      addToast("Recipient removed", "info");
    } catch (err: any) {
      addToast(err.message || "Failed to delete recipient", "error");
    }
  };

  const handleToggleActiveRecipient = async (r: FullRecipient) => {
    try {
      const res = await fetch(`${API_BASE}/recipients/${r.id}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ active: !r.active }),
      });
      if (!res.ok) throw new Error("Failed to update status");
      const updated = await res.json();
      setRecipients((prev) => prev.map((item) => (item.id === r.id ? updated : item)));
      loadStatusMeta();
      addToast(`Recipient ${updated.active ? "activated" : "deactivated"}`, "info");
    } catch (err: any) {
      addToast(err.message || "Failed to update recipient status", "error");
    }
  };

  const handleSaveRecipient = async (data: any) => {
    if (editingRecipient) {
      const res = await fetch(`${API_BASE}/recipients/${editingRecipient.id}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(data),
      });
      if (!res.ok) {
        const errJson = await res.json();
        throw new Error(errJson.error || "Failed to update recipient");
      }
      const updated = await res.json();
      setRecipients((prev) => prev.map((item) => (item.id === editingRecipient.id ? updated : item)));
      addToast("Recipient updated successfully", "success");
    } else {
      const res = await fetch(`${API_BASE}/recipients`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(data),
      });
      if (!res.ok) {
        const errJson = await res.json();
        throw new Error(errJson.error || "Failed to create recipient");
      }
      const created = await res.json();
      setRecipients((prev) => [...prev, created]);
      addToast("New recipient added successfully!", "success");
    }
    loadStatusMeta();
  };

  // Derive unique collections list dynamically
  const collections = useMemo(() => {
    const set = new Set<string>();
    catalog.forEach((p) => {
      set.add(parseCollection(p.title));
    });
    return Array.from(set).sort();
  }, [catalog]);

  // Compute Filter Stock Counts
  const filterCounts = useMemo(() => {
    let inStockCount = 0;
    let outOfStockCount = 0;

    catalog.forEach((p) => {
      if (p.in_stock) inStockCount++;
      else outOfStockCount++;
    });

    return {
      all: catalog.length,
      in_stock: inStockCount,
      out_of_stock: outOfStockCount,
    };
  }, [catalog]);

  // Dashboard Stats Object
  const dashboardStats: DashboardStats = useMemo(() => {
    const activeRecips = recipients.filter((r) => r.active).length;
    return {
      total_watches: catalog.length,
      in_stock: filterCounts.in_stock,
      out_of_stock: filterCounts.out_of_stock,
      active_recipients: activeRecips,
      last_catalog_sync: statusMeta.last_catalog_sync,
      last_poll: statusMeta.last_poll,
      next_poll_seconds: nextPollCountdown,
      is_monitoring: !statusMeta.quota_exceeded,
      quota_exceeded: statusMeta.quota_exceeded,
      quota_resets_at: statusMeta.quota_resets_at,
      system_status: statusMeta.system_status,
    };
  }, [catalog.length, filterCounts, recipients, statusMeta, nextPollCountdown]);

  // Filtered Catalog
  const filteredProducts = useMemo(() => {
    const query = search.trim().toLowerCase();

    return catalog
      .filter((p) => {
        // Search matching
        if (query) {
          const col = parseCollection(p.title).toLowerCase();
          const color = parseColor(p.title).toLowerCase();
          const store = cleanStoreName(p.url, p.site_name).toLowerCase();
          const title = p.title.toLowerCase();

          const matchesSearch =
            title.includes(query) ||
            col.includes(query) ||
            color.includes(query) ||
            store.includes(query);

          if (!matchesSearch) return false;
        }

        // Stock Filter
        if (stockFilter === "in_stock" && !p.in_stock) return false;
        if (stockFilter === "out_of_stock" && p.in_stock) return false;

        // Store Filter
        if (storeFilter !== "all") {
          const storeName = cleanStoreName(p.url, p.site_name);
          if (storeName !== storeFilter) return false;
        }

        // Collection Filter
        if (collectionFilter !== "all") {
          const col = parseCollection(p.title);
          if (col !== collectionFilter) return false;
        }

        return true;
      })
      .sort((a, b) => {
        // In-stock items first
        if (a.in_stock !== b.in_stock) {
          return Number(b.in_stock) - Number(a.in_stock);
        }
        // Alphabetical
        return a.title.localeCompare(b.title);
      });
  }, [catalog, search, stockFilter, storeFilter, collectionFilter]);

  const hasActiveFilters =
    search !== "" ||
    stockFilter !== "all" ||
    storeFilter !== "all" ||
    collectionFilter !== "all";

  const handleResetFilters = useCallback(() => {
    setSearch("");
    setStockFilter("all");
    setStoreFilter("all");
    setCollectionFilter("all");
  }, []);

  return (
    <div>
      {/* Toast Notifications */}
      <ToastContainer toasts={toasts} onDismiss={dismissToast} />

      {/* Header & Poll Status */}
      <Navbar
        lastPoll={dashboardStats.last_poll}
        nextPollSeconds={nextPollCountdown}
        isRefreshing={isRefreshing}
        onRefresh={handleManualRefresh}
        systemStatus={dashboardStats.system_status}
        quotaExceeded={dashboardStats.quota_exceeded}
      />

      {/* Cloudflare D1 Quota Warning Banner */}
      {dashboardStats.quota_exceeded && (
        <div
          style={{
            background: "rgba(245, 158, 11, 0.12)",
            border: "1px solid rgba(245, 158, 11, 0.5)",
            borderRadius: "10px",
            padding: "16px 20px",
            marginBottom: "20px",
            display: "flex",
            alignItems: "flex-start",
            gap: "14px",
          }}
        >
          <span style={{ fontSize: "24px", lineHeight: "1" }}>⚠️</span>
          <div>
            <div style={{ fontWeight: 700, color: "#f59e0b", fontSize: "15px" }}>
              Cloudflare D1 Free Tier Quota Reached (5M Daily Row Reads)
            </div>
            <div style={{ color: "#d1d5db", fontSize: "13px", marginTop: "4px", lineHeight: "1.5" }}>
              Automated polling is temporarily paused to avoid retry loops. Live monitoring will automatically resume without manual intervention at <strong>00:00 UTC (5:30 AM IST)</strong> when Cloudflare resets the counter. The cached catalog is displayed below.
            </div>
          </div>
        </div>
      )}

      {/* Stale Polling Warning Banner */}
      {!dashboardStats.quota_exceeded && dashboardStats.system_status === "degraded_poll_stale" && (
        <div
          style={{
            background: "rgba(234, 179, 8, 0.12)",
            border: "1px solid rgba(234, 179, 8, 0.4)",
            borderRadius: "10px",
            padding: "14px 18px",
            marginBottom: "20px",
            display: "flex",
            alignItems: "center",
            gap: "12px",
          }}
        >
          <span style={{ fontSize: "22px" }}>⏳</span>
          <div>
            <div style={{ fontWeight: 700, color: "#eab308", fontSize: "14px" }}>
              Polling Delayed (Last poll was &gt; 15 minutes ago)
            </div>
            <div style={{ color: "#d1d5db", fontSize: "13px", marginTop: "2px" }}>
              Waiting for the next scheduled 5-minute cron execution to update the catalog.
            </div>
          </div>
        </div>
      )}

      {/* Dashboard Statistics */}
      <Dashboard stats={dashboardStats} />

      {/* Notification Recipients Management Section */}
      <RecipientList
        recipients={recipients}
        onAddRecipient={handleAddRecipient}
        onEditRecipient={handleEditRecipient}
        onDeleteRecipient={handleDeleteRecipient}
        onToggleActive={handleToggleActiveRecipient}
      />

      {/* Recipient Add/Edit Modal */}
      {isModalOpen && (
        <RecipientModal
          recipient={editingRecipient}
          catalog={catalog}
          onClose={() => setIsModalOpen(false)}
          onSave={handleSaveRecipient}
        />
      )}

      {/* Instant Search & Filter Bar */}
      <FilterBar
        search={search}
        onSearchChange={setSearch}
        stockFilter={stockFilter}
        onStockFilterChange={setStockFilter}
        storeFilter={storeFilter}
        onStoreFilterChange={setStoreFilter}
        collectionFilter={collectionFilter}
        onCollectionFilterChange={setCollectionFilter}
        collections={collections}
        counts={filterCounts}
        onReset={handleResetFilters}
        hasActiveFilters={hasActiveFilters}
      />

      {/* Products Counter / Summary */}
      <div
        style={{
          display: "flex",
          justifyContent: "space-between",
          alignItems: "center",
          marginBottom: "16px",
          color: "#9ca3af",
          fontSize: "14px",
        }}
      >
        <div>
          Showing <strong>{filteredProducts.length}</strong> of{" "}
          <strong>{catalog.length}</strong> watches
        </div>
        <div>
          Global stock monitoring: <strong>All {catalog.length} watches active</strong>
        </div>
      </div>

      {/* Product Card Grid or Skeleton / Empty States */}
      {isCatalogLoading ? (
        <div
          style={{
            display: "grid",
            gridTemplateColumns: "repeat(auto-fill, minmax(300px, 1fr))",
            gap: "20px",
          }}
        >
          {Array.from({ length: 6 }).map((_, i) => (
            <SkeletonCard key={i} />
          ))}
        </div>
      ) : filteredProducts.length === 0 ? (
        <EmptyState
          onReset={handleResetFilters}
          searchQuery={search}
          isQuotaExceeded={dashboardStats.quota_exceeded}
        />
      ) : (
        <div
          style={{
            display: "grid",
            gridTemplateColumns: "repeat(auto-fill, minmax(300px, 1fr))",
            gap: "20px",
          }}
        >
          {filteredProducts.map((product) => (
            <ProductCard key={product.id} product={product} />
          ))}
        </div>
      )}
    </div>
  );
}