-- ============================================================================
-- Migration 008: Expiry Tracking Quantity & Item Status + Warehouse Cross-Sync
-- Safe, additive & idempotent — preserves all existing operational data & RLS.
-- ============================================================================

-- 1. Add quantity & item_status columns to public.expiry_tracking
ALTER TABLE public.expiry_tracking
  ADD COLUMN IF NOT EXISTS quantity INTEGER NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS item_status TEXT NOT NULL DEFAULT 'active';

-- 2. Backfill NULLs defensively and enforce valid constraints
UPDATE public.expiry_tracking
SET quantity = COALESCE(quantity, 1),
    item_status = CASE
      WHEN COALESCE(quantity, 1) <= 0 THEN 'out_of_stock'
      WHEN item_status IN ('active', 'out_of_stock') THEN item_status
      ELSE 'active'
    END;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'expiry_tracking_quantity_check'
      AND conrelid = 'public.expiry_tracking'::regclass
  ) THEN
    ALTER TABLE public.expiry_tracking
      ADD CONSTRAINT expiry_tracking_quantity_check CHECK (quantity >= 0);
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'expiry_tracking_item_status_check'
      AND conrelid = 'public.expiry_tracking'::regclass
  ) THEN
    ALTER TABLE public.expiry_tracking
      ADD CONSTRAINT expiry_tracking_item_status_check CHECK (item_status IN ('active', 'out_of_stock'));
  END IF;
END
$$;

-- 3. Composite index for filtering item status & nearest expiration date
CREATE INDEX IF NOT EXISTS idx_expiry_item_status_exp
  ON public.expiry_tracking (item_status, exp_date ASC);

-- 4. Index supplier_system_name & pt_code for fast distinct filter lookups in return_records
CREATE INDEX IF NOT EXISTS idx_returns_filter_combos
  ON public.return_records (supplier_system_name, return_method, pt_code);

-- 5. Refresh Postgres statistics & PostgREST schema cache
ANALYZE public.expiry_tracking;
ANALYZE public.promotions;
ANALYZE public.return_records;
ANALYZE public.product_catalog;
ANALYZE public.supplier_policies;

NOTIFY pgrst, 'reload schema';
