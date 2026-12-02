// Every documented setting (`settingDocs`) is found in the Settings search in one of these
// ways: a section claims it (`SettingsSection.keys`, `HAND_LAID`, `RUNTIME_FIELDS`), or it is
// in exactly one of the lists below, each with its reason. `coverage.test.ts` checks this.

/**
 * Keys only the deployment sets (`core/settings.py` `BOOTSTRAP_FIELDS`). About's
 * "Set by the deployment only" table renders the settings view's `bootstrap` list, which
 * `api/settings.py` `_bootstrap` builds from `BOOTSTRAP_FIELDS`, so search sends the person there.
 */
const BOOTSTRAP = [
  'agent_internal_url',
  'allowed_origins',
  'api_internal_url',
  'auth_mode',
  'auth_oidc_client_id',
  'auth_oidc_issuer',
  'auth_oidc_private_network',
  'blob_cache_dir',
  'camera_edge_hls_url',
  'camera_edge_read_pass',
  'camera_edge_read_user',
  'camera_edge_whep_url',
  'core_crud_url',
  'crud_port',
  'data_dir',
  'database_pool_size',
  'database_url',
  'download_cache_dir',
  'download_cache_max_bytes',
  'download_cache_private',
  'frontend_dir',
  'openscad',
  'openscad_lsp',
  'orders_builtin_flow',
  'payments_fake_provider',
  'render_blob_uploads',
  'secret_key_file',
  'secret_key_previous_file',
  'seed_libraries_dir',
  'seed_models_dir',
  'service_account_namespace',
  'service_bootstrap_dir',
  'service_bootstrap_file',
  'service_token_file',
  'slicer_profiles_dir',
  'spool_dir',
  'storefront_public_url',
  'storefront_warm_prices',
  'temporal_address',
  'temporal_namespace',
  'temporal_print_worker_inprocess',
  'temporal_projects_worker_inprocess',
  'temporal_search_attributes',
  'temporal_task_queue_agent_tools',
  'temporal_task_queue_bambuddy',
  'temporal_task_queue_customer_files',
  'temporal_task_queue_filament_presets',
  'temporal_task_queue_inventory',
  'temporal_task_queue_library',
  'temporal_task_queue_profile_fetch',
  'temporal_task_queue_projects',
  'temporal_task_queue_render',
  'temporal_task_queue_slicer',
  'temporal_worker_inprocess',
  'trusted_proxies',
] as const

export const DEPLOYMENT_ONLY: Readonly<Record<string, string>> = {
  ...Object.fromEntries(BOOTSTRAP.map((key) => [key, "Set by the deployment; About's deployment table lists it."])),
  version: "The build's version; About shows it.",
  revision: "The build's revision; About shows it.",
}

/** Keys whose control lives on a page outside Settings. `where` is shown as the result's place. */
export const EDITED_ELSEWHERE: Readonly<Record<string, { href: string; where: string; reason: string }>> = {
  filament_label_template: {
    href: '/filament/labels',
    where: 'Filament › Labels',
    reason: 'Chosen on the labels page, where the label is previewed.',
  },
  filament_label_output: {
    href: '/filament/labels',
    where: 'Filament › Labels',
    reason: 'Chosen on the labels page, beside the preview.',
  },
  filament_label_queue: {
    href: '/filament/labels',
    where: 'Filament › Labels',
    reason: "Chosen in the labels page's print-queue panel.",
  },
  filament_label_job_options: {
    href: '/filament/labels',
    where: 'Filament › Labels',
    reason: "Chosen in the labels page's print-queue panel.",
  },
  storefront_requests_enabled: {
    href: '/storefront',
    where: 'Storefront',
    reason: 'A switch on the Storefront page.',
  },
}

/** Keys with no control of their own in Settings; each entry's reason says how it is set. */
export const NO_CONTROL: Readonly<Record<string, string>> = {
  event_log_retention_kinds: 'No control; set through the settings API.',
  store_max_total_bytes: 'No control; set through the settings API.',
  store_max_count: 'No control; set through the settings API.',
  worker_cache_max_bytes: 'No control; set through the settings API.',
  storefront_renders_per_minute: 'No control; set through the settings API.',
  storefront_renders_per_day: 'No control; set through the settings API.',
  storefront_render_concurrency: 'No control; set through the settings API.',
  storefront_draft_ttl_days: 'No control; set through the settings API.',
  storefront_prepare_cap: 'No control; set through the settings API.',
  payment_webhook_readers: 'No control; set through the settings API.',
  printer_id: 'Read only: the Bambuddy id of the default printer, which Printing sets. A save of it sets that printer.',
  spool_picker: 'Set by the spool picker when its style or way changes; Remembered choices lists and forgets it.',
}
