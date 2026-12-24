-- Safe incremental migration for the original ReLoop PostgreSQL schema.
-- Does not remove or overwrite legacy columns/rows. Run schema.sql first for new tables.
BEGIN;
DO $$ DECLARE legacy_check record; BEGIN
  IF to_regclass('public.users') IS NOT NULL THEN
    ALTER TABLE users ADD COLUMN IF NOT EXISTS full_name text;
    ALTER TABLE users ADD COLUMN IF NOT EXISTS email_verified boolean NOT NULL DEFAULT false;
    UPDATE users SET full_name=COALESCE(NULLIF(full_name,''),split_part(email,'@',1)) WHERE full_name IS NULL OR full_name='';
  END IF;
  IF to_regclass('public.centres') IS NOT NULL THEN
    ALTER TABLE centres ADD COLUMN IF NOT EXISTS address text;
    ALTER TABLE centres ADD COLUMN IF NOT EXISTS latitude numeric(9,6);
    ALTER TABLE centres ADD COLUMN IF NOT EXISTS longitude numeric(9,6);
    ALTER TABLE centres ADD COLUMN IF NOT EXISTS contact_info text;
    ALTER TABLE centres ADD COLUMN IF NOT EXISTS operating_status text NOT NULL DEFAULT 'inactive';
    ALTER TABLE centres ALTER COLUMN address DROP NOT NULL;
    ALTER TABLE centres ALTER COLUMN contact_info DROP NOT NULL;
  END IF;
  IF to_regclass('public.returns') IS NOT NULL THEN
    ALTER TABLE returns ADD COLUMN IF NOT EXISTS plastic_type text;
    ALTER TABLE returns ADD COLUMN IF NOT EXISTS weight_grams numeric(18,6);
    ALTER TABLE returns ADD COLUMN IF NOT EXISTS area text;
    ALTER TABLE returns ADD COLUMN IF NOT EXISTS pickup_address text;
    ALTER TABLE returns ADD COLUMN IF NOT EXISTS contact_mobile text;
    ALTER TABLE returns ADD COLUMN IF NOT EXISTS pickup_latitude numeric(9,6);
    ALTER TABLE returns ADD COLUMN IF NOT EXISTS pickup_longitude numeric(9,6);
    ALTER TABLE returns ADD COLUMN IF NOT EXISTS centre_id uuid;
    ALTER TABLE returns ADD COLUMN IF NOT EXISTS verified_at timestamptz;
    ALTER TABLE returns ADD COLUMN IF NOT EXISTS collected_grams numeric(18,6);
    ALTER TABLE returns ADD COLUMN IF NOT EXISTS collected_at timestamptz;
    ALTER TABLE returns ADD COLUMN IF NOT EXISTS created_at timestamptz NOT NULL DEFAULT now();
    IF EXISTS(SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='returns' AND column_name='weight_per_item') THEN
      EXECUTE 'UPDATE returns SET weight_grams=(COALESCE(weight_per_item,0)*COALESCE(quantity,1)*1000)::numeric WHERE weight_grams IS NULL';
    END IF;
    IF EXISTS(SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='returns' AND column_name='product_name') THEN
      EXECUTE $sql$UPDATE returns SET plastic_type=CASE WHEN upper(product_name) LIKE '%PET%' THEN 'PET' WHEN upper(product_name) LIKE '%HDPE%' THEN 'HDPE' WHEN upper(product_name) LIKE '%LDPE%' THEN 'LDPE' WHEN upper(product_name) LIKE '%PP%' THEN 'PP' WHEN upper(product_name) LIKE '%PVC%' THEN 'PVC' ELSE 'Other' END WHERE plastic_type IS NULL$sql$;
      ALTER TABLE returns ALTER COLUMN product_name DROP NOT NULL;
    END IF;
    IF EXISTS(SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='returns' AND column_name='quantity') THEN
      ALTER TABLE returns ALTER COLUMN quantity DROP NOT NULL;
    END IF;
    IF EXISTS(SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='returns' AND column_name='weight_per_item') THEN
      ALTER TABLE returns ALTER COLUMN weight_per_item DROP NOT NULL;
    END IF;
    ALTER TABLE returns ALTER COLUMN created_at SET DEFAULT now();
    -- Legacy product fields are no longer needed by the new return form.
    -- Remove old status checks that would reject the new lifecycle values.
    FOR legacy_check IN
      SELECT conname FROM pg_constraint
      WHERE conrelid='public.returns'::regclass AND contype='c'
        AND pg_get_constraintdef(oid) ILIKE '%status%'
    LOOP
      EXECUTE format('ALTER TABLE returns DROP CONSTRAINT %I',legacy_check.conname);
    END LOOP;
    UPDATE returns SET plastic_type='Other' WHERE plastic_type IS NULL;
  END IF;
END $$;
COMMIT;
-- Populate centre/service area, driver, and company mappings only from administrator-verified operational data.

-- Keep the customer pickup sequence stable for arrival estimates.
ALTER TABLE pickup_batches ADD COLUMN IF NOT EXISTS accepted_at timestamptz;
ALTER TABLE batch_returns ADD COLUMN IF NOT EXISTS stop_order integer;
WITH ordered AS (
  SELECT br.batch_id,br.return_id,
    row_number() OVER (PARTITION BY br.batch_id ORDER BY r.created_at,r.id)::integer AS n
  FROM batch_returns br JOIN returns r ON r.id=br.return_id
)
UPDATE batch_returns br SET stop_order=o.n FROM ordered o
WHERE br.batch_id=o.batch_id AND br.return_id=o.return_id AND br.stop_order IS NULL;

-- Permit valid customer requests to wait in the unassigned queue until an active centre is configured.
DO $$ BEGIN
  IF to_regclass('public.returns') IS NOT NULL THEN
    ALTER TABLE returns ALTER COLUMN centre_id DROP NOT NULL;
    ALTER TABLE returns ADD COLUMN IF NOT EXISTS tracking_code text;
  END IF;
END $$;

-- Company destination coordinates support driver navigation and company live maps.
DO $$ BEGIN
  IF to_regclass('public.companies') IS NOT NULL THEN
    ALTER TABLE companies ADD COLUMN IF NOT EXISTS address text;
    ALTER TABLE companies ADD COLUMN IF NOT EXISTS latitude numeric(9,6);
    ALTER TABLE companies ADD COLUMN IF NOT EXISTS longitude numeric(9,6);
    CREATE UNIQUE INDEX IF NOT EXISTS companies_name_uq ON companies(name);
  END IF;
END $$;

-- A batch first travels from customers to its centre, then the centre may
-- dispatch it on a separately tracked journey to a recycling company.
DO $$ DECLARE batch_check record; BEGIN
  IF to_regclass('public.pickup_batches') IS NOT NULL THEN
    ALTER TABLE pickup_batches ADD COLUMN IF NOT EXISTS company_id uuid REFERENCES companies(id);
    FOR batch_check IN
      SELECT conname FROM pg_constraint
      WHERE conrelid='public.pickup_batches'::regclass AND contype='c'
        AND pg_get_constraintdef(oid) ILIKE '%status%'
    LOOP
      EXECUTE format('ALTER TABLE pickup_batches DROP CONSTRAINT %I',batch_check.conname);
    END LOOP;
    ALTER TABLE pickup_batches ADD CONSTRAINT pickup_batches_status_reloop_check
      CHECK(status IN('assigned','accepted','in_progress','delivered','received','company_assigned','company_accepted','company_in_transit','company_delivered','completed','cancelled'));
  END IF;
END $$;

-- Existing UUID-based returns get readable codes. New codes are generated by the API.
DO $$ BEGIN
  IF to_regclass('public.returns') IS NOT NULL AND to_regclass('public.users') IS NOT NULL THEN
    WITH names AS (
      SELECT r.id,
        COALESCE(NULLIF(lower(trim(both '-' from regexp_replace(left(COALESCE(NULLIF(u.full_name,''),split_part(u.email,'@',1)),24),'[^a-zA-Z0-9]+','-','g'))),''),'customer') AS slug
      FROM returns r JOIN users u ON u.id=r.customer_id
      WHERE r.tracking_code IS NULL
    ), numbered AS (
      SELECT id,slug,row_number() OVER(PARTITION BY slug ORDER BY id) AS n FROM names
    )
    UPDATE returns r
      SET tracking_code=numbered.slug||'-'||lpad((1000+((numbered.n-1)%9000))::text,4,'0')
      FROM numbered WHERE r.id=numbered.id;
    CREATE UNIQUE INDEX IF NOT EXISTS returns_tracking_code_uq ON returns(tracking_code);
    ALTER TABLE returns ALTER COLUMN tracking_code SET NOT NULL;
  END IF;
END $$;


