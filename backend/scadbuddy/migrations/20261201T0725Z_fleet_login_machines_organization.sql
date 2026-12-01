-- A pool login's identity is its account and its organization, never its email. One Claude
-- account can sign in to more than one organization (a Team seat and a personal Max plan), and
-- each sign-in is a login of its own. Claude Code itself keys a sign-in on both: it merges a
-- refreshed profile into oauthAccount only when accountUuid and organizationUuid both match
-- (read with `strings` from the Claude Code 2.1.333 binary on 2026-12-01).
--
-- organization_uuid is the bound login's organizationUuid, lower case, or NULL when the login
-- names none. NULLS NOT DISTINCT: a machine keeps one login per (account, organization), and
-- one per account for logins that name no organization. Core matches a capture to a binding by
-- all three, so a login that names no organization never goes into a binding that names one.
ALTER TABLE fleet_login_machines
    ADD COLUMN organization_uuid text
        CHECK (char_length(organization_uuid) <= 200 AND organization_uuid = lower(organization_uuid));

-- ai_credentials is the agent's schema, applied after this one: a new database has neither it
-- nor a binding to fill, and a database whose agent schema predates organization_uuid has no
-- organization to copy. EXECUTE plans the UPDATE only when the column is there.
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM information_schema.columns
               WHERE table_schema = current_schema() AND table_name = 'ai_credentials'
                 AND column_name = 'organization_uuid') THEN
        EXECUTE 'UPDATE fleet_login_machines b SET organization_uuid = lower(c.organization_uuid)
            FROM ai_credentials c
            WHERE c.id = b.credential_id AND c.organization_uuid IS NOT NULL';
    END IF;
END
$$;

ALTER TABLE fleet_login_machines DROP CONSTRAINT fleet_login_machines_machine_id_account_uuid_key;
ALTER TABLE fleet_login_machines
    ADD CONSTRAINT fleet_login_machines_login_key UNIQUE NULLS NOT DISTINCT (machine_id, account_uuid, organization_uuid);
