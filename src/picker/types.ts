export type UseLocation = {
  line: number;
  end_line: number;
  start_offset: number;
  end_offset: number;
};
export type TextRange = {
  start_line: number;
  end_line: number;
  start_offset: number;
  end_offset: number;
};
export type CanonicalIssue = {
  issue_key: string;
  rule: string;
  file: string | null;
  line: number | null;
  text_range: TextRange | null;
  message: string | null;
  severity: string | null;
  type: string | null;
  effort_min: number | null;
  uses: UseLocation[];
  status: string | null;
  line_hash: string | null;
  created_at: string | null;
  cross_file: boolean;
};
export type EligibilityReason =
  | "R18_RULE_NOT_ALLOWED"
  | "P3_LANGUAGE_OR_PATH"
  | "P3_CROSS_FILE"
  | "P3_FROZEN_PATH"
  | "P3_EFFORT_LIMIT"
  | "P3_SECONDARY_LOCATION_LIMIT"
  | "P3_USE_COUNT_MISMATCH"
  | "P3_STATUS"
  | "P3_ALREADY_JUDGED";
export type QueueTask = {
  task_id: string;
  issue_key: string;
  rule: string;
  file: string;
  effort_min: number;
  line: number | null;
};
export type RejectedIssue = Pick<
  CanonicalIssue,
  "issue_key" | "rule" | "file" | "line"
> & {
  reason: EligibilityReason;
};
export interface EligibilityContext {
  earlierVerdicts: readonly EarlierVerdict[];
  projectKey: string;
}
export type EarlierVerdict = {
  issue_key: string;
  prompt_version?: string;
  policy_version?: string;
  verdict: string;
};
export type RulePause = {
  rule: string;
  file: "";
  code: "rule_refusals";
  task_ids: string[];
  paused: true;
};
export type FilePause = {
  rule: "python:S1192";
  file: string;
  code: string;
  task_ids: string[];
  paused: true;
  paused_at_ms: number;
  last_probe_ms?: number;
};
export type PauseState = {
  rule_counters: Record<string, number>;
  rule_task_ids?: Record<string, string[]>;
  file_counters: Record<string, Record<string, number>>;
  file_task_ids?: Record<string, Record<string, string[]>>;
  paused_rules: RulePause[];
  paused_files: FilePause[];
};
export type TaskOutcome = {
  rule: string;
  file: string;
  task_id: string;
  status: "refused" | "allowed" | "would_merge" | "error" | "deferred";
  codes?: string[];
  at_ms: number;
  probe?: boolean;
};
