-- #11621 (epic #9516): the fleet's tables raise events, with `scadbuddy_row_event`
-- (`*_row_events.sql`). The kinds are in `agent_data/event_kinds.py`. No event holds what a
-- session was sent, a path, a host's name or a login.

CREATE CONSTRAINT TRIGGER fleet_machines_event AFTER INSERT OR UPDATE OR DELETE ON fleet_machines
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
EXECUTE FUNCTION scadbuddy_row_event('fleet_machine.changed', '{"fleet_machine_id": "id"}',
  'last_seen,rescan_seq,rescan_requested_at,rescan_requested_by,rescan_done_seq,rescan_ran_at');

-- A session's row is written at each heartbeat, so the triggers ask first whether anything
-- they tell of changed.
CREATE CONSTRAINT TRIGGER fleet_session_hosts_started AFTER INSERT ON fleet_session_hosts
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (NEW.live)
EXECUTE FUNCTION scadbuddy_row_event('fleet_session.started', '{"fleet_session_id": "session_id", "machine_id": "machine_id"}');

CREATE CONSTRAINT TRIGGER fleet_session_hosts_started_again AFTER UPDATE ON fleet_session_hosts
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (NEW.live AND NOT OLD.live)
EXECUTE FUNCTION scadbuddy_row_event('fleet_session.started', '{"fleet_session_id": "session_id", "machine_id": "machine_id"}');

CREATE CONSTRAINT TRIGGER fleet_session_hosts_ended AFTER UPDATE ON fleet_session_hosts
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (OLD.live AND NOT NEW.live)
EXECUTE FUNCTION scadbuddy_row_event('fleet_session.ended', '{"fleet_session_id": "session_id", "machine_id": "machine_id"}');

CREATE CONSTRAINT TRIGGER fleet_session_hosts_archived AFTER UPDATE ON fleet_session_hosts
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (OLD.archived_at IS DISTINCT FROM NEW.archived_at)
EXECUTE FUNCTION scadbuddy_row_event('fleet_session.archived', '{"fleet_session_id": "session_id", "machine_id": "machine_id"}');

-- Not a `capture`, which reads a terminal's screen again and again while a page shows it.
CREATE CONSTRAINT TRIGGER fleet_machine_commands_event AFTER INSERT OR UPDATE ON fleet_machine_commands
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (NEW.kind <> 'capture')
EXECUTE FUNCTION scadbuddy_row_event('machine_command.changed',
  '{"machine_command_id": "id", "machine_id": "machine_id", "command_kind": "kind", "state": "state", "session_id": "session_id"}',
  'claimed_at,done_at,reason,text');

CREATE CONSTRAINT TRIGGER fleet_machine_logins_event AFTER INSERT OR UPDATE OR DELETE ON fleet_machine_logins
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
EXECUTE FUNCTION scadbuddy_row_event('machine_login.changed', '{"machine_login_id": "machine_id", "credential_id": "credential_id"}',
  'choice_seq,choice_done_seq,ran_at,results');

CREATE CONSTRAINT TRIGGER fleet_login_machines_event AFTER INSERT OR UPDATE OR DELETE ON fleet_login_machines
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
EXECUTE FUNCTION scadbuddy_row_event('ai_credential.changed', '{"ai_credential_id": "credential_id"}', '', 'machine');

CREATE CONSTRAINT TRIGGER fleet_credential_events_event AFTER INSERT ON fleet_credential_events
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
EXECUTE FUNCTION scadbuddy_row_event('login_report.recorded',
  '{"login_report_id": "entry_uuid", "credential_id": "credential_id", "report_kind": "kind", "machine_id": "machine_id", "session_id": "session_id"}');

CREATE CONSTRAINT TRIGGER fleet_rotations_event AFTER INSERT OR UPDATE ON fleet_rotations
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
EXECUTE FUNCTION scadbuddy_row_event('login_rotation.changed',
  '{"login_rotation_id": "id", "machine_id": "machine_id", "from_credential_id": "from_credential_id", "to_credential_id": "to_credential_id"}',
  'sessions,remote_control');

CREATE CONSTRAINT TRIGGER fleet_rotation_targets_event AFTER INSERT OR UPDATE OR DELETE ON fleet_rotation_targets
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
EXECUTE FUNCTION scadbuddy_row_event('rotation_target.changed',
  '{"rotation_target_id": "id", "credential_id": "credential_id"}',
  'claimed_by,claimed_until,pending_at,pending_seen_at,pending_credential_id,pending_epoch,pending_reason,set_at,secret_updated_at,last_error_at');

CREATE CONSTRAINT TRIGGER fleet_target_rotations_event AFTER INSERT ON fleet_target_rotations
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
EXECUTE FUNCTION scadbuddy_row_event('target_rotation.recorded',
  '{"target_rotation_id": "id", "rotation_target_id": "target_id", "from_credential_id": "from_credential_id", "to_credential_id": "to_credential_id"}');

CREATE CONSTRAINT TRIGGER fleet_target_runs_event AFTER INSERT OR UPDATE ON fleet_target_runs
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
EXECUTE FUNCTION scadbuddy_row_event('target_run.changed',
  '{"target_run_id": "run_id", "rotation_target_id": "target_id", "outcome": "outcome"}', 'outcome_at');

CREATE CONSTRAINT TRIGGER fleet_channels_event AFTER INSERT OR UPDATE OR DELETE ON fleet_channels
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
EXECUTE FUNCTION scadbuddy_row_event('fleet_channel.changed', '{"fleet_channel_id": "name"}');

CREATE CONSTRAINT TRIGGER fleet_members_event AFTER INSERT OR UPDATE OR DELETE ON fleet_members
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
EXECUTE FUNCTION scadbuddy_row_event('fleet_channel.changed', '{"fleet_channel_id": "channel"}', '', 'members');

CREATE CONSTRAINT TRIGGER fleet_virtual_senders_event AFTER INSERT OR UPDATE OR DELETE ON fleet_virtual_senders
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
EXECUTE FUNCTION scadbuddy_row_event('fleet_sender.changed', '{"fleet_sender_id": "name"}');

CREATE CONSTRAINT TRIGGER fleet_terminals_event AFTER INSERT OR UPDATE ON fleet_terminals
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
EXECUTE FUNCTION scadbuddy_row_event('fleet_terminal.changed',
  '{"fleet_terminal_id": "id", "session_id": "session_id", "machine_id": "machine_id"}',
  'seen_at,attached_at,secret_used,secret_sha256,browser_pod,close_reason');
