BEGIN;

DO $$
BEGIN
    IF current_database() <> 'postgres'
       OR current_user <> 'restaurant_admin' THEN
        RAISE EXCEPTION 'Incorrect database or administrator';
    END IF;
END;
$$;

CREATE ROLE restaurant_vault_rotator
    NOLOGIN
    NOSUPERUSER
    NOCREATEDB
    NOCREATEROLE
    NOREPLICATION
    NOBYPASSRLS
    NOINHERIT
    PASSWORD NULL;

GRANT CONNECT ON DATABASE postgres
    TO restaurant_vault_rotator;

CREATE SCHEMA vault_rotation
    AUTHORIZATION restaurant_admin;

REVOKE ALL ON SCHEMA vault_rotation FROM PUBLIC;

CREATE FUNCTION vault_rotation.rotate_restaurant_app(
    new_verifier text
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
    IF new_verifier IS NULL
       OR length(new_verifier) > 512
       OR new_verifier !~ '^SCRAM-SHA-256[$][0-9]{4,8}:[A-Za-z0-9+/]+={0,2}[$][A-Za-z0-9+/]{43}=:[A-Za-z0-9+/]{43}=$'
    THEN
        RAISE EXCEPTION 'Invalid SCRAM password verifier';
    END IF;

    EXECUTE pg_catalog.format(
        'ALTER ROLE restaurant_app PASSWORD %L',
        new_verifier
    );
END;
$$;

REVOKE ALL ON FUNCTION
    vault_rotation.rotate_restaurant_app(text)
    FROM PUBLIC;

GRANT USAGE ON SCHEMA vault_rotation
    TO restaurant_vault_rotator;

GRANT EXECUTE ON FUNCTION
    vault_rotation.rotate_restaurant_app(text)
    TO restaurant_vault_rotator;

COMMIT;