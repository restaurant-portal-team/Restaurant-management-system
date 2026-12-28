\getenv migrator_password DAST_MIGRATOR_PASSWORD
\getenv app_password DAST_APP_PASSWORD

CREATE ROLE restaurant_migrator
    LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE
    PASSWORD :'migrator_password';

CREATE ROLE restaurant_app
    LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE
    PASSWORD :'app_password';

ALTER DATABASE restaurant_dast
    OWNER TO restaurant_migrator;

REVOKE ALL ON DATABASE restaurant_dast FROM PUBLIC;

GRANT CONNECT ON DATABASE restaurant_dast
    TO restaurant_app;

REVOKE ALL ON SCHEMA public FROM PUBLIC;

GRANT USAGE ON SCHEMA public
    TO restaurant_app;

ALTER DATABASE restaurant_dast SET timezone TO 'UTC';