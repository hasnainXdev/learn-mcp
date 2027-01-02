-- The Worker connects as this least-privilege role. It can read and write business
-- rows but cannot bypass row-level security and owns nothing.
DO $$
DECLARE
  role_row pg_roles%ROWTYPE;
BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'stockroom_app') THEN
    CREATE ROLE stockroom_app
      LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION NOINHERIT;
  END IF;

  SELECT * INTO role_row FROM pg_roles WHERE rolname = 'stockroom_app';
  IF role_row.rolsuper OR role_row.rolbypassrls OR role_row.rolcreaterole
     OR role_row.rolcreatedb OR role_row.rolreplication THEN
    RAISE EXCEPTION 'Role stockroom_app already exists with powers it must not have.';
  END IF;
END
$$;
