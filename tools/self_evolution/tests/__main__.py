"""Small daily acceptance, focused module groups, or explicit complete regression.

Only selects existing unittest cases; never connects to a campaign, model or GPU.
Run ``python3 -m tools.self_evolution.tests --help`` from the repository root.
"""
import argparse
from pathlib import Path
import unittest

PREFIX = 'tools.self_evolution.tests.'
DIRECTORY = Path(__file__).resolve().parent

# Cross-module behavior, not a numerical quota. Detailed variants stay in their
# feature group. New feature tests do not automatically inflate daily acceptance.
CORE = {
    'test_shared_tree.StatisticsTests': (
        'only_first_valid_comparable_dev_contributes',
        'reference_edges_do_not_create_clade_and_cycles_rejected',
        'scope_weights_do_not_follow_sample_count_or_pending_failures',
    ),
    'test_shared_tree.TreeTests': (
        'adopt_validates_original_released_artifact_without_rewriting_failure',
        'adoption_supersedes_only_its_incident_and_prevents_repeat_rescue',
        'all_research_suggestions_persist_and_same_parent_implements_independently',
        'changed_second_condition_rejected_before_creating_smoke',
        'controller_finish_hooks_import_and_materialize_actual_store_tasks',
        'dispositions_and_parent_identity_are_durable',
        'dynamic_job_plan_is_recorded_and_cannot_raise_user_ceiling',
        'interrupted_stage_recovers_reserved_measurements_without_duplicates',
        'materialized_child_uses_registered_source_parent_and_reference_edges',
        'native_tools_execute_real_queue_operations',
        'plan_can_reserve_two_different_proposals_on_same_parent',
        'plan_read_is_deterministic_and_stale_accept_is_rejected',
        'resume_restores_proposal_lifecycle_and_expansion_pending',
        'selection_is_explicit_and_champion_does_not_follow_newest',
        'stage_only_adds_missing_fixed_prefix_and_never_selection',
        'stop_and_missing_parent_prevent_implementation',
    ),
    'test_pipeline.PipelineTests': (
        'zero_success_baseline_is_mandatory_complete_and_idempotent',
        'default_candidate_is_partial_and_research_can_branch_before_completion',
        'final_shortlist_closes_design_and_champion_has_paired_receipts',
    ),
    'test_resource_policy.ResourcePolicyTests': (
        'direct_invalid_edit_keeps_last_applied_ceiling_and_error',
        'missing_field_is_added_only_by_explicit_edit',
        'stale_compare_and_swap_never_overwrites_another_edit',
        'unknown_or_unreadable_policy_does_not_expand_capacity',
        'user_edit_preserves_other_bytes_and_applies_only_on_admission',
        'zero_is_pause_new_admission_not_failure',
    ),
    'test_heartbeat.HeartbeatTests': (
        'busy_owner_or_explicit_work_is_not_interrupted',
        'external_wait_wakes_same_owner_and_receives_prompt_without_user_message',
        'local_incident_does_not_suppress_healthy_owner_heartbeat',
        'quiet_turn_receipt_then_next_interval_rechecks_without_conversation_spam',
        'repeated_and_missed_intervals_coalesce_without_paid_backlog',
        'restrictions_and_recovery_never_become_automatic_owner_retries',
        'stop_pause_deadline_and_disable_are_checked_twice',
        'unified_toml_is_the_settings_source_without_secret_projection',
    ),
    'test_controller.ControllerTests': (
        'independent_work_bypasses_waiting_dependency',
        'idempotent_completion_and_measured_zero',
        'retry_budget_is_finite_and_unavailable_dependency_propagates',
        'gpu_budget_and_resource_lease',
        'real_worker_roundtrip_and_stop',
        'recovery_collects_worker_durable_result_once',
    ),
    'test_worker.WorkerTests': (
        'structured_success_is_not_navigation_success',
        'first_error_is_retained_when_tail_rotates',
        'timeout_stops_process_group',
        'codex_default_has_no_total_runtime_deadline_or_inherited_env_cap',
        'terminal_provider_error_is_not_hidden_by_process_exit',
        'adapter_prepare_once_isolates_runs_and_closes_after_failure',
        'batch_timeout_preserves_finished_episode_and_truthful_close',
        'explicit_search_setting_overrides_live_provider_profile',
    ),
    'test_native_controller.NativeControllerTests': (
        'single_owner_resume_and_legacy_decisions_disabled',
        'configured_owner_model_is_projected_enqueued_and_resumed',
        'missing_handoff_retains_cursor_backs_off_then_new_message_recovers',
        'real_cli_process_dispatches_worker_then_resumes_on_result',
    ),
    'test_recovery.RecoveryTests': (
        'one_diagnostic_readonly_packet_and_one_atomic_application',
        'real_review_and_valid_handoff_required_not_health_or_session',
        'second_refusal_or_generic_failure_or_missing_handoff_cannot_recurse',
        'saved_fenced_diagnostic_reconciles_once_without_new_model_or_changed_evidence',
        'malformed_local_diagnostic_wakes_existing_owner_once_without_retry',
        'independent_qwen_diagnostic_preserves_gpt_owner_route',
        'stop_deadline_disabled_and_deployment_discard_pending_application',
    ),
    'test_wait_contract.WaitContractTests': (
        'empty_wait_rejected_and_unfinished_worker_inferred',
        'scoped_external_wait_does_not_hide_independent_worker_results',
        'empty_recovery_continue_cannot_create_model_loop',
        'worker_finished_between_handoff_and_completion_continues',
    ),
    'test_system_entry.SystemEntryTests': (
        'all_service_plans_derive_same_run_and_dynamic_revision',
        'site_codex_binding_survives_node_bin_path_precedence',
        'wrong_run_id_revision_monitor_and_probe_are_rejected',
    ),
    'test_smoke_runtime.RuntimeSmokeTests': (
        'algorithm_failures_are_diagnostic_and_resume_does_not_rerun',
        'transport_loading_binding_evaluator_and_release_failures_block',
    ),
    'test_smoke_controller.SmokeTests': (
        'actor_task_contract_blocks_incomplete_actor',
        'provider_review_failure_keeps_body_and_never_retries_composite',
        'explicit_smoke_key_and_auto_dependency_share_same_check',
    ),
    'test_native_contract.NativeContractTests': (
        'real_dsh_rejects_nullable_array_and_accepts_oneof_without_executing',
    ),
    'test_research.ResearchTests': (
        'stable_key_preserves_facts_and_route_with_fresh_session',
        'shared_research_requires_one_proposal_covering_all_benchmarks',
    ),
    'test_tree_missing_recovery.MissingSampleRecoveryTests': (
        'five_valid_one_missing_queues_only_one_and_preserves_records',
        'changed_runtime_or_model_is_rejected_without_tasks',
    ),
    'test_publication_handoff.PublicationHandoffTests': (
        'publication_starts_new_cpu_work_while_cloud_is_pending_and_preserves_one_attempt',
    ),
    'test_remote_reconciliation.ReconciliationTests': (
        'late_terminal_releases_capacity_without_duplicate_submission',
    ),
    'test_task_profile_prompts.TaskProfilePromptTests': (
        'resumed_controller_launch_gets_changed_profile_and_instruction_revision',
    ),
    'test_memory_accounting.MemoryAccountingTests': (
        'cross_attempt_dedup_and_cache_is_subset',
    ),
}

GROUPS = {
    'control': 'controller native_controller heartbeat wait_contract ai_routes research task_profile task_profile_prompts platform_routes_signals',
    'task': 'task_profile task_profile_prompts system_entry native_deployment',
    'tree': 'shared_tree candidate_scope algorithm_coverage pipeline tree_campaign tree_missing_recovery tree_unstarted_restoration proposal_visibility capacity_policy',
    'capacity': 'capacity_policy resource_policy',
    'recovery': 'recovery smoke_recovery collected_result_recovery remote_reconciliation',
    'infra': 'worker scheduler native_deployment publication_handoff infra_revision infra_state resource_policy resource_manifest resource_preflight system_entry',
    'smoke': 'smoke_adapter smoke_controller smoke_lifecycle smoke_provenance smoke_runtime smoke_worker native_contract integration_review',
    'adapters': 'native_adapter habitat_adapter habitat_bootstrap habitat_material_repair habitat_render_probe habitat_transport public_depth_evidence',
    'memory': 'memory memory_accounting',
    'views': 'benchmark_progress campaign_report observer project_phase report proposal_visibility integrity_monitor',
    'conversation': 'conversation conversation_modes',
}


def cases(suite):
    for item in suite:
        if isinstance(item, unittest.TestSuite):
            yield from cases(item)
        else:
            yield item


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('groups', nargs='*', help='core (default), ' + ', '.join(GROUPS) + ', or test_<module>')
    parser.add_argument('--full', action='store_true', help='Run all remaining tests, including detailed failure variants')
    parser.add_argument('--list', action='store_true', help='List selected test IDs without running them')
    parser.add_argument('-v', '--verbose', action='store_true')
    args = parser.parse_args(argv)
    if args.full and args.groups:
        parser.error('--full cannot be combined with groups')
    loader = unittest.TestLoader()
    if args.full:
        selected = loader.discover(str(DIRECTORY))
    else:
        names = []
        for group in args.groups or ['core']:
            if group == 'core':
                for stem, methods in CORE.items():
                    names.extend([stem + '.test_' + name for name in methods] if methods else [stem])
            elif group in GROUPS:
                names.extend('test_' + name for name in GROUPS[group].split())
            elif group.startswith('test_') and (DIRECTORY / (group + '.py')).is_file():
                names.append(group)
            else:
                parser.error('Unknown test group/module: ' + group)
        selected = loader.loadTestsFromNames([PREFIX + name for name in dict.fromkeys(names)])
    if loader.errors:
        parser.error('Test selection could not be loaded:\n' + '\n'.join(loader.errors))
    unique = {case.id(): case for case in cases(selected)}
    if not unique:
        parser.error('No tests selected')
    print(f'Backend: {"full" if args.full else ", ".join(args.groups or ["core"])} — {len(unique)} tests', flush=True)
    if args.list:
        print('\n'.join(unique))
        return 0
    result = unittest.TextTestRunner(verbosity=2 if args.verbose else 0, buffer=True).run(unittest.TestSuite(unique.values()))
    return int(not result.wasSuccessful())


if __name__ == '__main__':
    raise SystemExit(main())
