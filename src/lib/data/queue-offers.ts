import { createAdminClient } from "@/lib/supabase/admin";
import { createClient } from "@/lib/supabase/server";
import { isSupabaseConfigured } from "@/lib/supabase/env";
import type { QueueOfferRow } from "@/lib/orders";

export interface QueueOffersDisplay {
  enabled: boolean;
  offers: QueueOfferRow[];
  fetchError?: boolean;
}

const OFF: QueueOffersDisplay = { enabled: false, offers: [] };
const ERROR: QueueOffersDisplay = { enabled: false, offers: [], fetchError: true };

export async function getOrderQueueOffers(orderId: string): Promise<QueueOffersDisplay> {
  if (!isSupabaseConfigured()) return OFF;
  try {
    const admin = createAdminClient();
    const { data: flag } = await admin
      .from("ccm_configs")
      .select("value")
      .eq("key", "ccm_released_stock_queue_enabled")
      .eq("scope", "global")
      .single();
    if (!flag || (flag.value !== true && flag.value !== "true")) return OFF;

    const supabase = await createClient();
    const { data, error } = await supabase
      .from("released_stock_offers")
      .select("id, queue_id, order_id, order_item_id, qty_offered, qty_accepted, status, offer_expires_at, adjustment_expires_at, payment_cycle_id, created_at")
      .eq("order_id", orderId)
      .order("created_at", { ascending: false });

    if (error) return ERROR;
    return { enabled: true, offers: (data as QueueOfferRow[]) ?? [] };
  } catch {
    return ERROR;
  }
}
