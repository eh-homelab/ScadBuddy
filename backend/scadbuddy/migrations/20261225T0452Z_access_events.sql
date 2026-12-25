-- #11619 and #11620 (epic #9516): the storefront, payments, access and flow triggers raise
-- events. Most use `scadbuddy_row_event` (`*_row_events.sql`); the kinds are in
-- `orders/event_kinds.py`, `payments/event_kinds.py`, `auth/event_kinds.py` and
-- `flow_triggers/event_kinds.py`. No event holds a secret, a hash, an address or a name.

CREATE CONSTRAINT TRIGGER storefront_listings_event AFTER INSERT OR UPDATE OR DELETE ON storefront_listings
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
EXECUTE FUNCTION scadbuddy_row_event('listing.changed', '{"listing_id": "id", "slug": "slug"}', 'position,media');

CREATE CONSTRAINT TRIGGER storefront_listings_published AFTER UPDATE ON storefront_listings
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (NEW.published AND NOT OLD.published)
EXECUTE FUNCTION scadbuddy_row_event('listing.published', '{"listing_id": "id", "slug": "slug"}');

CREATE CONSTRAINT TRIGGER storefront_listings_unpublished AFTER UPDATE ON storefront_listings
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (OLD.published AND NOT NEW.published)
EXECUTE FUNCTION scadbuddy_row_event('listing.unpublished', '{"listing_id": "id", "slug": "slug"}');

CREATE CONSTRAINT TRIGGER storefront_accounts_event AFTER INSERT OR UPDATE OR DELETE ON storefront_accounts
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
EXECUTE FUNCTION scadbuddy_row_event('storefront_account.changed',
  '{"storefront_account_id": "id", "customer_id": "customer_id"}', 'last_sign_in_at');

CREATE CONSTRAINT TRIGGER storefront_order_links_event AFTER INSERT OR UPDATE OR DELETE ON storefront_order_links
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
EXECUTE FUNCTION scadbuddy_row_event('order_link.changed', '{"order_link_id": "id", "order_id": "order_id"}',
  'opened_at,token_sealed,dek_sealed,kek_id');

-- How a mail ended. Not a sign-in code: anyone who types an address asks for one (#5282).
CREATE CONSTRAINT TRIGGER storefront_mail_sent AFTER UPDATE ON storefront_mail
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
WHEN (OLD.sent_at IS NULL AND NEW.sent_at IS NOT NULL AND NEW.template <> 'sign_in_code')
EXECUTE FUNCTION scadbuddy_row_event('storefront_mail.sent',
  '{"storefront_mail_id": "id", "order_id": "order_id", "template": "template"}');

CREATE CONSTRAINT TRIGGER storefront_mail_failed AFTER UPDATE ON storefront_mail
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
WHEN (OLD.failed_at IS NULL AND NEW.failed_at IS NOT NULL AND NEW.template <> 'sign_in_code')
EXECUTE FUNCTION scadbuddy_row_event('storefront_mail.failed',
  '{"storefront_mail_id": "id", "order_id": "order_id", "template": "template"}');

CREATE CONSTRAINT TRIGGER storefront_mail_secret_event AFTER INSERT OR UPDATE OR DELETE ON storefront_mail_secret
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
EXECUTE FUNCTION scadbuddy_row_event('mail_server.changed', '{"mail_server_id": "id"}', 'dek_sealed,kek_id,saved_at');

-- `changed` names `last_webhook_error` when a provider's calls begin or stop failing.
CREATE CONSTRAINT TRIGGER payment_credentials_event AFTER INSERT OR UPDATE OR DELETE ON payment_credentials
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
EXECUTE FUNCTION scadbuddy_row_event('payment_provider.changed', '{"payment_provider_id": "provider"}',
  'dek_sealed,kek_id,last_webhook_at,last_webhook_error_at');

-- `changed` names `login_required_at` when the bank asks for a new sign-in, or has had one.
CREATE CONSTRAINT TRIGGER bank_links_event AFTER INSERT OR UPDATE OR DELETE ON bank_links
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
EXECUTE FUNCTION scadbuddy_row_event('bank_link.changed', '{"bank_link_id": "id"}',
  'dek_sealed,kek_id,saved_at,sync_cursor,sync_loop_cursor,synced_at');

CREATE CONSTRAINT TRIGGER settings_event AFTER INSERT OR UPDATE OR DELETE ON settings
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
EXECUTE FUNCTION scadbuddy_row_event('setting.changed', '{"setting_id": "name"}');

CREATE CONSTRAINT TRIGGER devices_event AFTER INSERT OR UPDATE OR DELETE ON devices
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
EXECUTE FUNCTION scadbuddy_row_event('device.changed', '{"device_id": "id"}', 'last_seen_at,front_at');

-- An expired token's row goes long after it stopped working, so its DELETE raises none.
CREATE CONSTRAINT TRIGGER personal_access_tokens_event AFTER INSERT OR UPDATE ON personal_access_tokens
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
EXECUTE FUNCTION scadbuddy_row_event('access_token.changed', '{"access_token_id": "id", "scope": "scope"}', 'last_used_at');

CREATE CONSTRAINT TRIGGER service_caller_suspensions_event AFTER INSERT OR DELETE ON service_caller_suspensions
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
EXECUTE FUNCTION scadbuddy_row_event('service_caller.suspended', '{"service_caller_id": "caller"}');

CREATE CONSTRAINT TRIGGER flow_triggers_event AFTER INSERT OR UPDATE OR DELETE ON flow_triggers
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
EXECUTE FUNCTION scadbuddy_row_event('flow_trigger.changed',
  '{"flow_trigger_id": "id", "definition_id": "definition_id"}', 'live_since,updated_by,paused_at,paused_by');

-- These tables' keys are hashes of a secret, or one row, so their events name no row.
CREATE FUNCTION auth_event_publish() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_TABLE_NAME = 'auth_sessions' THEN
    -- A delegated session is a service's own, made for a person who is signed in.
    IF NEW.kind <> 'delegated' THEN
      PERFORM scadbuddy_leave_event('auth.signed_in',
        jsonb_build_object('session_kind', NEW.kind, 'retention_seconds', 2592000));
    END IF;
  ELSIF TG_TABLE_NAME = 'auth_break_glass_codes' THEN
    PERFORM scadbuddy_leave_event('auth.break_glass_code', jsonb_build_object('step',
      CASE TG_OP WHEN 'INSERT' THEN 'made' ELSE 'used' END, 'retention_seconds', 2592000));
  ELSE
    PERFORM scadbuddy_leave_event('auth.login_changed', jsonb_build_object('step',
      CASE TG_OP WHEN 'INSERT' THEN 'made' ELSE 'changed' END, 'retention_seconds', 2592000));
  END IF;
  RETURN NULL;
END
$$;

CREATE TRIGGER auth_sessions_event AFTER INSERT ON auth_sessions
FOR EACH ROW EXECUTE FUNCTION auth_event_publish();

CREATE TRIGGER auth_break_glass_codes_made AFTER INSERT ON auth_break_glass_codes
FOR EACH ROW EXECUTE FUNCTION auth_event_publish();

CREATE TRIGGER auth_break_glass_codes_used AFTER UPDATE ON auth_break_glass_codes
FOR EACH ROW WHEN (OLD.used_at IS NULL AND NEW.used_at IS NOT NULL)
EXECUTE FUNCTION auth_event_publish();

CREATE TRIGGER auth_login_config_made AFTER INSERT ON auth_login_config
FOR EACH ROW EXECUTE FUNCTION auth_event_publish();

CREATE TRIGGER auth_login_config_changed AFTER UPDATE ON auth_login_config
FOR EACH ROW WHEN (OLD.config IS DISTINCT FROM NEW.config OR OLD.secret_sealed IS DISTINCT FROM NEW.secret_sealed)
EXECUTE FUNCTION auth_event_publish();

-- How a trigger's fire ended: a run started, or it was skipped or failed. It is on the bus
-- alone: were it a kind that a flow starts on, a flow could start itself for ever.
CREATE FUNCTION flow_trigger_fires_publish() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  PERFORM scadbuddy_leave_event('flow_trigger.fired', jsonb_build_object('flow_trigger_id', NEW.trigger_id,
    'run_id', NEW.run_id, 'outcome', NEW.outcome, 'retention_seconds', 604800));
  RETURN NULL;
END
$$;

CREATE TRIGGER flow_trigger_fires_event AFTER UPDATE ON flow_trigger_fires
FOR EACH ROW WHEN (NEW.outcome IN ('started', 'skipped', 'failed') AND NEW.outcome IS DISTINCT FROM OLD.outcome)
EXECUTE FUNCTION flow_trigger_fires_publish();
