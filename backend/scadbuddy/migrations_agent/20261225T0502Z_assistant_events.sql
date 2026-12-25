-- #11621 (epic #9516): the assistant's tables raise events, with the backend's
-- `scadbuddy_row_event` (`migrations/*_row_events.sql`). The kinds are in
-- `agent_data/event_kinds.py`. No event holds a prompt, a secret, a tool's input or an
-- answer.
--
-- The API runs the backend's migrations first (`main.py` `_migrate_agent_at_start`), so the
-- function is there. A test of these files alone has no backend schema, and so no events.
DO $do$
BEGIN
  IF to_regprocedure('scadbuddy_row_event()') IS NULL THEN
    RETURN;
  END IF;

  -- `session.*` tells a running chat's watchers each step, by NOTIFY alone. These two are kept
  -- in the log, and a flow can start on them.
  CREATE CONSTRAINT TRIGGER ai_sessions_waiting AFTER UPDATE ON ai_sessions
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
  WHEN (OLD.status IS DISTINCT FROM NEW.status AND NEW.status IN ('waiting_input', 'waiting_approval'))
  EXECUTE FUNCTION scadbuddy_row_event('chat.waiting', '{"chat_id": "id", "status": "status", "origin": "origin"}');

  CREATE CONSTRAINT TRIGGER ai_sessions_settled AFTER UPDATE ON ai_sessions
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
  WHEN (OLD.status IS DISTINCT FROM NEW.status AND NEW.status IN ('idle', 'done', 'failed'))
  EXECUTE FUNCTION scadbuddy_row_event('chat.settled', '{"chat_id": "id", "status": "status", "origin": "origin"}');

  CREATE CONSTRAINT TRIGGER ai_approvals_event AFTER INSERT OR UPDATE ON ai_approvals
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
  EXECUTE FUNCTION scadbuddy_row_event('approval.changed',
    '{"approval_id": "id", "chat_id": "session_id", "tool": "tool", "tier": "tier", "decision": "decision"}',
    'decided_by_kind,decided_by_id,decided_by_label,decided_at,reason,usable_until,resume_turn_id,consumed_at,traceparent,decision_traceparent');

  CREATE CONSTRAINT TRIGGER ai_questions_event AFTER INSERT OR UPDATE ON ai_questions
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
  EXECUTE FUNCTION scadbuddy_row_event('question.changed',
    '{"question_id": "id", "chat_id": "session_id", "question_kind": "kind", "outcome": "outcome"}',
    'answers,answered_by_kind,answered_by_id,answered_by_label,resolved_at,reason');

  -- A row waits here until its answer, which `ai_input_responses` keeps.
  CREATE CONSTRAINT TRIGGER ai_pending_input_event AFTER INSERT ON ai_pending_input
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
  EXECUTE FUNCTION scadbuddy_row_event('input_request.made',
    '{"input_request_id": "request_id", "chat_id": "session_id", "request_kind": "kind", "tool": "tool"}');

  CREATE CONSTRAINT TRIGGER ai_input_responses_event AFTER INSERT ON ai_input_responses
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
  EXECUTE FUNCTION scadbuddy_row_event('input_request.answered',
    '{"input_request_id": "request_id", "chat_id": "session_id", "request_kind": "kind", "tool": "tool", "outcome": "outcome"}');

  CREATE CONSTRAINT TRIGGER ai_background_tasks_event AFTER INSERT OR UPDATE ON ai_background_tasks
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
  EXECUTE FUNCTION scadbuddy_row_event('background_task.changed',
    '{"background_task_id": "id", "chat_id": "session_id", "task_kind": "kind", "state": "state"}',
    'next_at,fired,last_fired_at,detail');

  CREATE CONSTRAINT TRIGGER ai_access_event AFTER INSERT OR UPDATE OR DELETE ON ai_access
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
  EXECUTE FUNCTION scadbuddy_row_event('tool_access.changed',
    '{"tool_access_id": "item", "source": "source", "access": "access"}', 'updated_by');

  CREATE CONSTRAINT TRIGGER ai_settings_event AFTER INSERT OR UPDATE OR DELETE ON ai_settings
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
  EXECUTE FUNCTION scadbuddy_row_event('ai_setting.changed', '{"ai_setting_id": "key"}');

  -- Its sealed login is written again at each refresh, and its lease at each use.
  CREATE CONSTRAINT TRIGGER ai_credentials_event AFTER INSERT OR UPDATE OR DELETE ON ai_credentials
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
  EXECUTE FUNCTION scadbuddy_row_event('ai_credential.changed',
    '{"ai_credential_id": "id", "credential_kind": "kind", "state": "status"}',
    'secret_sealed,dek_sealed,kek_id,last4,epoch,cooldown_until,last_error,last_error_at,last_used_at,leased_to,leased_at,lease_epoch,lease_dir,lease_expires_at');

  CREATE CONSTRAINT TRIGGER ai_mcp_tokens_event AFTER INSERT OR UPDATE OR DELETE ON ai_mcp_tokens
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
  EXECUTE FUNCTION scadbuddy_row_event('mcp_token.changed', '{"mcp_token_id": "id", "tier": "tier"}', 'last_used_at');

  -- `changed` names `last_error` when its messages begin or stop failing.
  CREATE CONSTRAINT TRIGGER ai_notify_channels_event AFTER INSERT OR UPDATE OR DELETE ON ai_notify_channels
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
  EXECUTE FUNCTION scadbuddy_row_event('notify_channel.changed',
    '{"notify_channel_id": "id", "channel_kind": "kind"}', 'last_sent_at,dek_sealed,kek_id');

  CREATE CONSTRAINT TRIGGER ai_push_subscriptions_event AFTER INSERT OR DELETE ON ai_push_subscriptions
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
  EXECUTE FUNCTION scadbuddy_row_event('push_subscription.changed', '{"push_subscription_id": "id"}');

  CREATE CONSTRAINT TRIGGER ai_plugins_event AFTER INSERT OR UPDATE OR DELETE ON ai_plugins
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
  EXECUTE FUNCTION scadbuddy_row_event('mcp_server.changed', '{"mcp_server_id": "name"}', 'dek_sealed,kek_id');

  CREATE CONSTRAINT TRIGGER ai_plugin_oauth_event AFTER INSERT OR UPDATE OR DELETE ON ai_plugin_oauth
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
  EXECUTE FUNCTION scadbuddy_row_event('mcp_server.changed', '{"mcp_server_id": "plugin"}',
    'secret_sealed,dek_sealed,kek_id,access_expires_at,refreshed_at,last_error,has_refresh', 'sign_in');

  CREATE CONSTRAINT TRIGGER ai_plugin_feeds_event AFTER INSERT OR UPDATE OR DELETE ON ai_plugin_feeds
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
  EXECUTE FUNCTION scadbuddy_row_event('plugin_feed.changed', '{"plugin_feed_id": "id"}');

  CREATE CONSTRAINT TRIGGER ai_plugin_feed_packages_event AFTER INSERT OR UPDATE OR DELETE ON ai_plugin_feed_packages
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
  EXECUTE FUNCTION scadbuddy_row_event('plugin_feed.changed', '{"plugin_feed_id": "feed_id"}', '', 'packages');
END
$do$;
