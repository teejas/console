// Source-specific producer boundaries; collector accepts only this exact union.
export const COMMON_SAFE_ATTRIBUTE_KEYS: readonly string[] = Object.freeze([
  'service.name', 'service.version', 'service.namespace', 'deployment.environment',
  'telemetry.sdk.name', 'telemetry.sdk.language', 'telemetry.sdk.version', 'host.arch', 'os.type',
  'event.name', 'duration_ms', 'error_class', 'orch.session_id', 'tool_name_safe',
  'failure.count', 'queue.depth', 'spool.oldest_age_s',
  'console.role', 'orch.state', 'orch.dialog_kind',
]);
// Preserve the existing voice contract, including newer floor/handback fields.
export const VOICE_SAFE_ATTRIBUTE_KEYS: readonly string[] = Object.freeze([
  'service.name', 'service.version', 'service.namespace', 'deployment.environment',
  'telemetry.sdk.name', 'telemetry.sdk.language', 'telemetry.sdk.version', 'host.arch', 'os.type',
  'correlation_id', 'orch.session_id', 'voice.request_id', 'executor.run_id',
  'voice.session_id', 'voice.turn.role',
  'executor.transport', 'executor.harness', 'executor.status', 'model', 'tool_name_safe',
  'bash_command_class', 'error_class', 'http.status_code', 'event.name',
  'input_tokens', 'output_tokens', 'cache_read_tokens', 'total_tokens',
  'input_bytes', 'output_bytes', 'duration_ms', 'usage_seconds', 'cost_usd', 'queue.depth',
  'failure.count', 'spool.oldest_age_s', 'session.close_confirmed',
  'http.route', 'http.request.method',
  'notice.key', 'notice.priority', 'notice.outcome',
  'speech_to_dispatch_ms', 'speech_to_first_audio_ms', 'speech_to_spoken_ms',
  'floor_blocked_reason', 'input_mode', 'outbox_depth', 'ms_since_draining',
  'orch_handback_ms', 'orch_work_ms', 'secretary_return_ms',
  'console.role', 'orch.state', 'orch.dialog_kind',
  'voice.mode', 'voice.delivery_target', 'voice.announcer_target', 'voice.max_session_ms',
  'voice.telemetry_enabled', 'voice.tailnet_tls_enabled', 'voice.session_active',
  'voice.alert_target_kind', 'voice.alert_decision',
  'voice.reply_kind', 'reply.attempt', 'escalation_dispatch_ms', 'escalation_e2e_ms',
  'client.source', 'typed.outcome', 'typed.request_id',
]);
export const ORCH_SAFE_ATTRIBUTE_KEYS: readonly string[] = Object.freeze([
  ...COMMON_SAFE_ATTRIBUTE_KEYS,
  'hc.terminal', 'task.id', 'parent_task.id', 'task.role', 'task.outcome',
  'task.ack_source', 'worker.harness', 'worker.session_id', 'worker.turn_index', 'worker.review_round',
  'branch.hash', 'orch.classifier_rule', 'orch.compact_trigger',
  'orch.alert_kind', 'task.work_ms', 'task.blocked_ms', 'task.handoff_wait_ms',
  'tool_use_id',
]);
export const CLAUDE_SAFE_ATTRIBUTE_KEYS: readonly string[] = Object.freeze([
  'session.id', 'prompt.id', 'event.sequence', 'cache_creation_tokens', 'cost_usd_micros',
  'ttft_ms', 'first_content_ms', 'interaction.duration_ms', 'query_source', 'query_source_safe',
  'classifier_verdict', 'permission_mode', 'tool_source', 'tool_use_id', 'pre_tokens', 'post_tokens',
  'agent_id', 'parent_agent_id', 'agent_type', 'is_async', 'total_tool_uses',
  'claude.metric_type', 'claude.decision', 'claude.decision_source', 'claude.compact_trigger',
  'claude.effort', 'claude.speed', 'claude.stop_reason', 'claude.success', 'claude.attempt', 'claude.start_type',
]);
export const COLLECTOR_ALLOWED_KEYS: readonly string[] = Object.freeze([...new Set([
  ...VOICE_SAFE_ATTRIBUTE_KEYS, ...ORCH_SAFE_ATTRIBUTE_KEYS, ...CLAUDE_SAFE_ATTRIBUTE_KEYS,
])]);
// These identifiers remain available on logs/spans, never metric data or resources.
export const METRIC_IDENTIFIER_KEYS: readonly string[] = Object.freeze([
  'task.id', 'parent_task.id', 'prompt.id', 'tool_use_id', 'session.id',
  'branch.hash', 'hc.terminal', 'worker.session_id',
  'voice.request_id', 'correlation_id', 'voice.session_id',
  'voice.delivery_target', 'voice.announcer_target', 'typed.request_id',
]);
