export type CatalogProduct = {
  id: number;
  title: string;
  url: string;
  in_stock: boolean;
  price?: number | null;
  site_name?: string;
  last_seen?: string | null;
  created_at?: string | null;
  image_url?: string | null;
};

export type FullRecipient = {
  id: number;
  name: string;
  email: string | null;
  ntfy_topic: string | null;
  email_enabled: boolean;
  ntfy_enabled: boolean;
  active: boolean;
  mode: "all" | "selected";
  selected_product_ids: number[];
  created_at: string;
  updated_at: string;
};

export type DashboardStats = {
  total_watches: number;
  in_stock: number;
  out_of_stock: number;
  unknown_count?: number;
  active_recipients: number;
  last_catalog_sync: string | null;
  last_poll: string | null;
  next_poll_seconds: number;
  is_monitoring: boolean;
  quota_exceeded?: boolean;
  quota_resets_at?: string;
  system_status?: string;
};

export type Toast = {
  id: string;
  message: string;
  type: "success" | "info" | "warning" | "error";
};

export type StockFilter = "all" | "in_stock" | "out_of_stock";
export type StoreFilter = "all" | "hmtwatches.in";
