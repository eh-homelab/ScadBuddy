"""Which event announces each table (#11613, epic #9516): the inventory that #9515 asked for.

Every table of the migrated database is in one of the three lists, and
`test_event_library.py` compares them with the database, so a migration that makes a table
fails until the table is listed here. To list a new table:

- something happens in it that a person, a flow or another feature could act on: raise an
  event for it, best with `scadbuddy_row_event` (docs/superpowers/specs/
  2026-12-24-event-library-design.md, "Add an event"), and put it in ``RAISED``;
- it is plumbing, a cache, or part of a row whose event covers it: put it in ``SILENT``
  under the reason that holds;
- ``GAPS`` is the work left. It only shrinks: a new table goes there only with an issue.
"""

from __future__ import annotations

#: Each table to the kinds that announce its changes (`core/event_library.py`).
RAISED: dict[str, tuple[str, ...]] = {
    "activity": ("activity.changed",),
    "ai_access": ("tool_access.changed",),
    "ai_approvals": ("approval.changed",),
    "ai_background_tasks": ("background_task.changed",),
    "ai_credentials": ("ai_credential.changed",),
    "ai_hosted_plugins": ("plugin_packages.changed",),
    "ai_input_responses": ("input_request.answered",),
    "ai_mcp_tokens": ("mcp_token.changed",),
    "ai_notify_channels": ("notify_channel.changed",),
    "ai_operations": ("ai_operation.changed",),
    "ai_pending_input": ("input_request.made",),
    "ai_plugin_feed_packages": ("plugin_feed.changed",),
    "ai_plugin_feeds": ("plugin_feed.changed",),
    "ai_plugin_oauth": ("mcp_server.changed",),
    "ai_plugin_packages": ("plugin_packages.changed",),
    "ai_plugins": ("mcp_server.changed",),
    "ai_push_subscriptions": ("push_subscription.changed",),
    "ai_questions": ("question.changed",),
    "ai_sessions": ("session.started", "chat.waiting", "chat.settled"),
    "ai_settings": ("ai_setting.changed",),
    "analyzer_decisions": ("analyzer.decision",),
    "assets": ("asset.changed",),
    "auth_break_glass_codes": ("auth.break_glass_code",),
    "auth_login_config": ("auth.login_changed",),
    "auth_sessions": ("auth.signed_in", "auth.session_revoked"),
    "bank_deposit_dismissals": ("order.bank_deposits",),
    "bank_deposit_matches": ("order.bank_deposits",),
    "bank_deposits": ("order.bank_deposits",),
    "bank_links": ("bank_link.changed",),
    "camera_feeds": ("camera.feed",),
    "code_scans": ("code_scan.recorded",),
    "customer_addresses": ("customer.changed",),
    "customer_contacts": ("customer.changed",),
    "customers": ("customer.changed",),
    "device_calls": ("device.call_requested", "device.call_done", "device.call_failed"),
    "device_reads": ("device.tag_read",),
    "devices": ("device.changed",),
    "entity_attachments": ("attachment.changed",),
    "entity_links": ("link.changed",),
    "entity_properties": ("entity_property.changed",),
    "entity_property_schemas": ("entity_property_schema.changed",),
    "event_offers": ("needs_you.changed",),
    "filament_bb_sync_passes": ("filament_sync.changed",),
    "filament_brands": ("filament_catalog.changed",),
    "filament_categories": ("filament_catalog.changed",),
    "filament_colour_syncs": ("filament_colour_sync.changed",),
    "filament_colours": ("filament_catalog.changed",),
    "filament_effects": ("filament_catalog.changed",),
    "filament_insert_materials": ("filament_catalog.changed",),
    "filament_insert_types": ("filament_catalog.changed",),
    "filament_location_kinds": ("filament_catalog.changed",),
    "filament_location_sensors": (
        "location_sensor.changed",
        "location_sensor.alert_started",
        "location_sensor.alert_ended",
    ),
    "filament_locations": ("spool_location.changed",),
    "filament_materials": ("filament_catalog.changed",),
    "filament_nfc_jobs": ("filament_tag_job.changed",),
    "filament_presets": ("filament_preset.changed",),
    "filament_profile_fetches": ("filament_profile_fetch.changed",),
    "filament_rfid_state": ("rfid_override.changed",),
    "filament_spool_events": ("spool.changed",),
    "filament_spool_k_values": ("spool.changed",),
    "filament_spool_presets": ("spool.changed",),
    "filament_spool_type_k_values": ("spool_type.edited",),
    "filament_spool_type_presets": ("spool_type.edited",),
    "filament_spool_types": ("spool_type.changed", "spool_type.edited"),
    "filament_spools": ("spool.changed",),
    "filament_subtypes": ("filament_catalog.changed",),
    "filament_tag_backups": ("filament_tag.changed",),
    "filament_tag_bindings": ("spool.changed",),
    "filament_tag_reads": ("filament_tag.read",),
    "filament_tag_uids": ("filament_tag.changed",),
    "filament_tags": ("filament_tag.changed",),
    "filament_unknown_trays": ("needs_you.changed",),
    "filaments": ("filament_price.changed",),
    "finder_definitions": ("finder_definition.changed",),
    "fleet_channels": ("fleet_channel.changed",),
    "fleet_credential_events": ("login_report.recorded",),
    "fleet_desktop_connections": ("fleet.desktop",),
    "fleet_login_machines": ("ai_credential.changed",),
    "fleet_machine_commands": ("machine_command.changed",),
    "fleet_machine_logins": ("machine_login.changed",),
    "fleet_machines": ("fleet_machine.changed",),
    "fleet_members": ("fleet_channel.changed",),
    "fleet_messages": ("fleet.message",),
    "fleet_remote_folders": ("remote_folder.changed",),
    "fleet_rotation_targets": ("rotation_target.changed",),
    "fleet_rotations": ("login_rotation.changed",),
    "fleet_session_files": ("fleet.session_files",),
    "fleet_session_hosts": (
        "fleet_session.started",
        "fleet_session.ended",
        "fleet_session.archived",
    ),
    "fleet_shells": ("fleet.shell",),
    "fleet_snippets": ("fleet.snippet",),
    "fleet_target_rotations": ("target_rotation.recorded",),
    "fleet_target_runs": ("target_run.changed",),
    "fleet_terminals": ("fleet_terminal.changed",),
    "fleet_virtual_senders": ("fleet_sender.changed",),
    "flow_grants": ("needs_you.changed",),
    "flow_trigger_fires": ("flow_trigger.fired",),
    "flow_trigger_grants": ("needs_you.changed",),
    "flow_triggers": ("flow_trigger.changed", "needs_you.changed"),
    "git_remote_pushes": ("git_push.changed",),
    "handler_config_history": ("handler_config.changed",),
    "inventory_operations": ("inventory_operation.changed",),
    "invoice_line_links": ("invoice_line.linked",),
    "invoice_lines": ("invoice.changed",),
    "invoices": ("invoice.changed",),
    "item_kinds": ("item_kind.changed",),
    "items": ("item.changed",),
    "label_print_conditions": ("needs_you.changed",),
    "label_sheets": ("label_sheet.changed",),
    "library_copies": ("library_copy.changed",),
    "library_file_associations": ("library_file.linked",),
    "library_files": ("library_file.changed",),
    "library_folders": ("library_folder.changed",),
    "model_part_rules": ("model_part_rule.changed",),
    "native_slices": ("slice.changed",),
    "offer_price_points": ("supplier_offer.changed",),
    "operations": ("operation.changed",),
    "order_charges": ("order.event",),
    "order_cost_entries": ("order.event",),
    "order_events": ("order.event",),
    "order_item_fulfilments": ("order_item.changed",),
    "order_item_model_requests": ("order.event",),
    "order_item_quotes": ("order.event",),
    "order_item_revisions": ("order.event",),
    "order_item_sources": ("order.event",),
    "order_items": ("order_item.changed",),
    "order_messages": ("order.event",),
    "order_payments": ("order.event",),
    "order_shipment_items": ("order.event",),
    "order_shipments": ("order.event",),
    "order_status_changes": ("order.changed", "order_item.changed"),
    "order_time_entries": ("order.event",),
    "orders": ("order.changed",),
    "outputs": ("output.created", "output.updated", "output.deleted"),
    "payment_credentials": ("payment_provider.changed",),
    "payment_events": ("order.event",),
    "payment_requests": ("order.event",),
    "personal_access_tokens": ("access_token.changed",),
    "print_attachments": ("print_attachment.changed",),
    "print_auto_imports": ("auto_import.changed",),
    "print_batch_items": ("print_batch.changed",),
    "print_batches": ("print_batch.changed",),
    "print_imports": ("print_import.recorded",),
    "print_lan_imports": ("lan_import.changed",),
    "print_outcomes": ("print.outcome",),
    "print_preview_slices": ("preview_slice.settled",),
    "print_recordings": (
        "print.recording.started",
        "print.recording.ended",
        "print.video.produced",
        "print.timelapse.produced",
    ),
    "print_runs": ("print.run", "print.blocked", "print.unblocked"),
    "print_sends": ("print_send.queued",),
    "printer_cost_profiles": ("printer.costs",),
    "printer_kprofile_notes": ("printer.setup",),
    "printer_maintenance_costs": ("printer.costs",),
    "printer_maintenance_events": ("printer_maintenance.changed",),
    "printer_reports": ("printer.report",),
    "printer_slot_presets": ("printer.setup",),
    "printer_wear_parts": ("printer.costs",),
    "printer_wear_replacements": ("part_replacement.changed",),
    "printers": ("printer.changed",),
    "receive_scans": ("invoice.changed",),
    "relation_types": ("relation_type.changed",),
    "relations": ("relation.changed", "relation.ended"),
    "render_checks": ("needs_you.changed",),
    "render_jobs": ("job.pending", "job.running", "job.done", "job.failed"),
    "saved_presets": ("presets.changed",),
    "service_caller_suspensions": ("service_caller.suspended",),
    "settings": ("setting.changed", "settings.changed", "price_settings.changed"),
    "shopping_items": ("shopping_item.changed",),
    "stock_move_kinds": ("stock_move_kind.changed",),
    "stock_moves": ("stock_move.recorded",),
    "stock_units": ("stock_unit.changed",),
    "storefront_accounts": ("storefront_account.changed",),
    "storefront_listings": ("listing.changed", "listing.published", "listing.unpublished"),
    "storefront_mail": ("storefront_mail.sent", "storefront_mail.failed"),
    "storefront_mail_secret": ("mail_server.changed",),
    "storefront_order_links": ("order_link.changed",),
    "supplier_offers": ("supplier_offer.changed",),
    "suppliers": ("supplier.changed",),
    "tasks": ("task.changed",),
    "template_media": ("model.updated",),
    "template_media_cover": ("model.updated",),
    "templates": ("model.created", "model.updated", "model.deleted"),
    "workflow_definitions": ("flow.changed",),
    "workflow_flow_states": ("flow.changed",),
    "workflow_runs": ("flow_run.changed",),
}

#: Tables with no event of their own, by the issue that adds one.
GAPS: dict[int, str] = {
    9407: "ams_unit_drying",
}

#: Tables that need no event, by the reason.
SILENT: dict[str, str] = {
    "The event log itself, its readers' cursors and the tables built from it": """
        entity_property_history entity_property_schema_history event_outbox event_subscribers events
        finder_definition_history
    """,
    "Migration ledgers and reports, and tables a migration retired": """
        ai_migrations inventory_k1_report inventory_k3_report part_item_map
        part_stock_moves_retired parts_retired scadbuddy_migrations
    """,
    "The template copy's own ledger, written at each start": "template_copy_runs",
    "A lease, a claim, a cursor or a request's idempotency row: "
    "plumbing that nothing outside its feature acts on": """
        agent_leases ai_browser_pairings ai_browser_session_origins ai_escalation_deliveries
        ai_forgotten_subjects ai_mcp_relay_messages ai_mcp_sessions ai_notifications_sent
        ai_payload_keys ai_plugin_oauth_flows ai_plugin_sessions ai_push_vapid
        ai_session_tabs ai_tab_owners ai_tool_listings ai_turn_spend_keys ai_workflow_calls
        ai_workflow_children archive_library_copies asset_fetch_grants auth_delegation_codes
        builtin_flow_triggers camera_leases camera_relay_leases copy_leases crud_requests
        destination_touches device_pairings device_renewals device_tokens entities
        filament_bb_creates
        filament_bb_ignored filament_bb_links filament_bb_push_errors filament_bb_sync_state
        filament_bb_tag_pending filament_override_slots filament_pull_actors
        filament_sensor_notifications filament_system_preset_offers
        fleet_agents fleet_archive_pushes fleet_assistant_actions fleet_continue_limits
        fleet_deliveries fleet_login_uses fleet_search_readers fleet_swept_sessions
        fleet_terminal_controls fleet_transcript_grants flows_repo_head folderless_projects
        label_prints_accepted lan_print_archives library_install_slots library_leases
        library_pin_holds models_repo_head order_attempt_media_not_offered
        order_attempt_media_refusals order_numbers order_projects output_claims
        payment_provider_answers payment_webhook_deliveries presets_repo_head
        print_auto_import_failures print_auto_import_watch print_reprints print_slice_starts
        printer_maintenance_reads service_credentials storefront_mail_server storefront_sessions
        store_folders storefront_sign_in_codes storefront_sign_in_failures storefront_visitors
        transfer_puts
    """,
    "A choice that a dialog keeps, to open on it the next time": """
        model_print_choices printer_bed_types project_print_targets
    """,
    "Bytes, or a cache made from other rows": """
        ai_attachments ai_flow_blobs ai_hosted_plugin_files ai_session_blobs
        ai_session_file_bytes ai_session_files ai_session_http_bodies ai_session_tool_images
        ai_tab_images blob_refs camera_segments camera_stills fleet_session_file_chunks
        fleet_session_facts fleet_session_indexed_chunks fleet_shell_chunks
        fleet_transcript_text_chunks fleet_transcript_texts library_copy_files model_previews
        output_derived output_files piece_geometry print_links store_blobs store_usage
        storefront_item_prices storefront_job_parts storefront_renders
        storefront_slice_price_variants storefront_slice_prices
    """,
    "A reading or a transcript line that arrives many times a minute: "
    "its feature announces what it means": """
        ai_audit ai_background_events ai_session_entries ai_session_events
        filament_insert_weight_readings filament_sensor_readings fleet_session_owners
        fleet_session_refs fleet_session_touches fleet_session_unsent fleet_unsent_counts
        print_recording_layers printer_run_hours rack_nozzle_seen
    """,
    "Part of a row whose own event covers it": """
        ai_activity_kinds ai_hosted_plugin_versions ai_session_order_costs
        ai_session_resources filament_brand_names filament_category_names
        filament_effect_names filament_material_names filament_preset_versions
        filament_subtype_names flow_grant_uses
        order_item_parts output_bambuddy_slices output_bambuddy_uploads output_last_prints
        print_recording_conditions print_recording_links rack_nozzle_pick_spools
        rack_nozzle_picks rack_nozzle_prints receive_reads stock_lots stock_unit_statuses
        storefront_account_orders storefront_uploads workflow_run_decisions workflow_run_links
        workflow_run_proposals
    """,
}
