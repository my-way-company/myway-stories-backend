                                                                         
                                                                                                       
                                                                                                                     
                                                                                                
                                                                                                       
                                     
                                                                       
                                                                          
                                                                                                                           

\set ON_ERROR_STOP on
\if :{?database}
\else
  DO $$ BEGIN RAISE EXCEPTION 'Missing psql variable database (PG_DATABASE).'; END $$;
\endif
SELECT octet_length(:'database') BETWEEN 1 AND 63
       AND position('=' IN :'database') = 0
       AND :'database' !~ '^postgres(ql)?://' AS database_name_valid \gset
\if :database_name_valid
\else
  DO $$ BEGIN RAISE EXCEPTION 'PG_DATABASE must be a database name of up to 63 bytes, not a connection string or URI.'; END $$;
\endif

                                                          
SELECT EXISTS (SELECT 1 FROM pg_database WHERE datname = :'database') AS database_exists \gset
\if :database_exists
  DO $$ BEGIN RAISE EXCEPTION 'Database already exists; compare it with the model and reconcile manually.'; END $$;
\endif

                                                                                                                
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_roles r
    WHERE r.rolname IN ('myway_owner', 'myway_user_1')
      AND (r.rolsuper OR r.rolcreatedb OR r.rolcreaterole OR r.rolreplication OR r.rolbypassrls
        OR NOT r.rolinherit OR r.rolconnlimit <> -1 OR r.rolvaliduntil IS NOT NULL
        OR (r.rolname = 'myway_owner' AND r.rolcanlogin)
        OR (r.rolname = 'myway_user_1' AND NOT r.rolcanlogin))
  ) OR EXISTS (
    SELECT 1 FROM pg_auth_members m
    JOIN pg_roles granted ON granted.oid = m.roleid
    JOIN pg_roles member ON member.oid = m.member
    WHERE granted.rolname IN ('myway_owner', 'myway_user_1')
       OR member.rolname IN ('myway_owner', 'myway_user_1')
  ) THEN
    RAISE EXCEPTION 'Existing application roles have disallowed attributes or memberships; reconcile them manually.';
  END IF;
END;
$$;

SELECT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'myway_owner') AS owner_role_exists,
       EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'myway_user_1') AS runtime_role_exists \gset
                                                                                                         
\if :{?expected_runtime_role_exists}
  SELECT :'expected_runtime_role_exists'::boolean = :'runtime_role_exists'::boolean AS runtime_role_unchanged \gset
  \if :runtime_role_unchanged
  \else
    DO $$ BEGIN RAISE EXCEPTION 'Runtime role changed during initialization.'; END $$;
  \endif
\endif
\if :owner_role_exists
\else
  CREATE ROLE myway_owner NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
\endif
\if :runtime_role_exists
\else
  CREATE ROLE myway_user_1 LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
\endif

CREATE DATABASE :"database" OWNER myway_owner TEMPLATE template0;
REVOKE ALL ON DATABASE :"database" FROM PUBLIC, myway_user_1;
GRANT CONNECT ON DATABASE :"database" TO myway_user_1;

                                                                                                        
\connect :database

                                     
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';
                                                                                                                  
CREATE SCHEMA stories;
ALTER SCHEMA stories OWNER TO myway_owner;
REVOKE ALL ON SCHEMA stories FROM PUBLIC, myway_user_1;
GRANT USAGE ON SCHEMA stories TO myway_user_1;
REVOKE CREATE ON SCHEMA public FROM PUBLIC, myway_user_1;

ALTER DEFAULT PRIVILEGES FOR ROLE myway_owner IN SCHEMA stories GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO myway_user_1;
ALTER DEFAULT PRIVILEGES FOR ROLE myway_owner IN SCHEMA stories GRANT USAGE ON SEQUENCES TO myway_user_1;
ALTER DEFAULT PRIVILEGES FOR ROLE myway_owner REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;

                                        
                                                                                                                    
CREATE OR REPLACE FUNCTION stories.set_updated_at()
RETURNS TRIGGER AS $$
BEGIN
  NEW.updated_at = CURRENT_TIMESTAMP;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
ALTER FUNCTION stories.set_updated_at() OWNER TO myway_owner;
REVOKE ALL ON FUNCTION stories.set_updated_at() FROM PUBLIC, myway_user_1;
                                                                                                                           

                               
                                                                                                 
                                     
CREATE TABLE IF NOT EXISTS stories."task" (
                                                                                                                      
                                                                                            
  id           UUID PRIMARY KEY DEFAULT uuidv7(),
  title        VARCHAR(120) NOT NULL,
  description  VARCHAR(500) NOT NULL DEFAULT '',
  area         VARCHAR(40) NOT NULL DEFAULT 'General',
  area_tone    VARCHAR(20) NOT NULL DEFAULT 'violet'
               CONSTRAINT task_area_tone_check CHECK (area_tone IN ('violet', 'blue', 'orange', 'green', 'rose')),
  next_step    VARCHAR(120) NOT NULL DEFAULT '',
  completed    BOOLEAN NOT NULL DEFAULT false,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
                                                                                                 
  owner_subject VARCHAR(255)
               CONSTRAINT task_owner_subject_check CHECK (owner_subject IS NULL OR owner_subject ~ '^[A-Za-z0-9._:@/-]{1,255}$')
);
ALTER TABLE stories."task" OWNER TO myway_owner;
REVOKE ALL ON stories."task" FROM PUBLIC, myway_user_1;
GRANT SELECT, INSERT, UPDATE, DELETE ON stories."task" TO myway_user_1;
CREATE INDEX task_owner_id_idx ON stories."task" (owner_subject, id DESC);

                                                                                           
DROP TRIGGER IF EXISTS task_set_updated_at ON stories."task";
CREATE TRIGGER task_set_updated_at
  BEFORE UPDATE ON stories."task"
  FOR EACH ROW
  EXECUTE FUNCTION stories.set_updated_at();

                                                                        
                                          
                                                                        
                                                                             
                                                                                     
                                                                                  
REVOKE ALL ON ALL SEQUENCES IN SCHEMA stories FROM PUBLIC, myway_user_1;
GRANT USAGE ON ALL SEQUENCES IN SCHEMA stories TO myway_user_1;

COMMIT;
