BEGIN;

DO $guard$
BEGIN
    IF current_database() <> 'restaurant_prod'
       OR current_user <> 'restaurant_admin' THEN
        RAISE EXCEPTION 'Unexpected database or administrator';
    END IF;

    IF EXISTS (
        SELECT 1
        FROM pg_roles
        WHERE rolname IN ('restaurant_app', 'restaurant_migrator')
    ) THEN
        RAISE EXCEPTION 'Application roles already exist; review before continuing';
    END IF;

    IF EXISTS (
        SELECT 1
        FROM pg_class c
        JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public'
          AND c.relkind IN ('r', 'p', 'S', 'v', 'm', 'f')
    ) THEN
        RAISE EXCEPTION 'Application database is not empty';
    END IF;
END;
$guard$;

CREATE ROLE restaurant_app
    NOLOGIN
    NOSUPERUSER
    NOCREATEDB
    NOCREATEROLE
    NOREPLICATION
    NOBYPASSRLS;

CREATE ROLE restaurant_migrator
    NOLOGIN
    NOSUPERUSER
    NOCREATEDB
    NOCREATEROLE
    NOREPLICATION
    NOBYPASSRLS;

-- Temporary permission for database ownership transfer.
GRANT restaurant_migrator TO restaurant_admin
    WITH ADMIN FALSE, INHERIT FALSE, SET TRUE
    GRANTED BY restaurant_admin;

ALTER DATABASE restaurant_prod
    OWNER TO restaurant_migrator;

SET LOCAL ROLE restaurant_migrator;

REVOKE ALL ON DATABASE restaurant_prod FROM PUBLIC;

GRANT CONNECT ON DATABASE restaurant_prod
    TO restaurant_app;

-- Temporary administrative access during initial provisioning.
GRANT CONNECT ON DATABASE restaurant_prod
    TO restaurant_admin;

REVOKE CREATE ON SCHEMA public FROM PUBLIC;

GRANT USAGE ON SCHEMA public TO restaurant_app;

RESET ROLE;

-- Remove the temporary SET ROLE membership.
REVOKE restaurant_migrator FROM restaurant_admin
    GRANTED BY restaurant_admin;

COMMIT;