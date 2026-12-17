/**
 * One error anatomy for every command, in text and in JSON: what failed
 * (`message`), why (`why`), what to do (`fix`), what was preserved
 * (`preserved`) and a machine-readable `code`.
 */
export interface AtlasErrorDetails {
  code: string
  message: string
  why?: string
  fix?: string
  preserved?: string
}

export class AtlasError extends Error {
  readonly code: string
  readonly why: string | undefined
  readonly fix: string | undefined
  readonly preserved: string | undefined

  constructor(details: AtlasErrorDetails) {
    super(details.message)
    this.name = 'AtlasError'
    this.code = details.code
    this.why = details.why
    this.fix = details.fix
    this.preserved = details.preserved
  }
}

/** Codes the CLI can print; kept together so tests can name them. */
export const ATLAS_CODES = {
  usage: 'ATLAS_USAGE',
  portInUse: 'ATLAS_PORT_IN_USE',
  workspaceMissing: 'ATLAS_WORKSPACE_NOT_INITIALISED',
  configInvalid: 'ATLAS_CONFIG_INVALID',
  repoMissing: 'ATLAS_REPO_MISSING',
  repoNotGit: 'ATLAS_REPO_NOT_GIT',
  gitMissing: 'ATLAS_GIT_MISSING',
  commitUnknown: 'ATLAS_COMMIT_UNKNOWN',
  gitFailed: 'ATLAS_GIT_FAILED',
  exportFailed: 'ATLAS_EXPORT_FAILED',
  substrateMissing: 'ATLAS_SUBSTRATE_MISSING',
  substrateFailed: 'ATLAS_SUBSTRATE_FAILED',
  extractorFailed: 'ATLAS_EXTRACTOR_FAILED',
  storeUnreadable: 'ATLAS_STORE_UNREADABLE',
  outputLimit: 'ATLAS_OUTPUT_LIMIT',
  toolArgument: 'ATLAS_TOOL_ARGUMENT',
  toolTimeout: 'ATLAS_TOOL_TIMEOUT',
  graphInvalid: 'ATLAS_GRAPH_INVALID',
  loadFailed: 'ATLAS_LOAD_FAILED',
  buildCancelled: 'ATLAS_BUILD_CANCELLED',
  ghMissing: 'ATLAS_GH_MISSING',
  ghAuth: 'ATLAS_GH_AUTH',
  ghInvalid: 'ATLAS_GH_INVALID',
  syncFailed: 'ATLAS_SYNC_FAILED',
  noBuild: 'ATLAS_NO_BUILD',
  taskUnsupported: 'ATLAS_TASK_UNSUPPORTED',
  runnerMissing: 'ATLAS_RUNNER_MISSING',
  runnerUnknown: 'ATLAS_RUNNER_UNKNOWN',
  runnerUnavailable: 'ATLAS_RUNNER_UNAVAILABLE',
  runnerNoAdapter: 'ATLAS_RUNNER_NO_ADAPTER',
  runnerFailed: 'ATLAS_RUNNER_FAILED',
  runnerTimeout: 'ATLAS_RUNNER_TIMEOUT',
  runnerOutputInvalid: 'ATLAS_RUNNER_OUTPUT_INVALID',
  runnerModeUnsupported: 'ATLAS_RUNNER_MODE_UNSUPPORTED',
  portingNotHolder: 'ATLAS_PORTING_NOT_HOLDER',
  portingTargetNotGit: 'ATLAS_PORTING_TARGET_NOT_GIT',
  portingTargetNotTopLevel: 'ATLAS_PORTING_TARGET_NOT_TOP_LEVEL',
  portingTargetOverlapsSource: 'ATLAS_PORTING_TARGET_OVERLAPS_SOURCE',
  portingSourceModified: 'ATLAS_PORTING_SOURCE_MODIFIED',
  portingSourceUnresolved: 'ATLAS_PORTING_SOURCE_UNRESOLVED',
  portingSourceTooLarge: 'ATLAS_PORTING_SOURCE_TOO_LARGE',
  portingPinnedExportMissing: 'ATLAS_PORTING_PINNED_EXPORT_MISSING',
  portingBundleCommitted: 'ATLAS_PORTING_BUNDLE_COMMITTED',
  portingAlreadyRunning: 'ATLAS_PORTING_ALREADY_RUNNING',
  portingSymlinkEscape: 'ATLAS_PORTING_SYMLINK_ESCAPE',
  provingValidationConfigMissing: 'ATLAS_PROVING_VALIDATION_CONFIG_MISSING',
  provingValidationConfigMismatch: 'ATLAS_PROVING_VALIDATION_CONFIG_MISMATCH',
  provingValidationBinaryMissing: 'ATLAS_PROVING_VALIDATION_BINARY_MISSING',
  provingValidationFailed: 'ATLAS_PROVING_VALIDATION_FAILED',
  provingValidationTimeout: 'ATLAS_PROVING_VALIDATION_TIMEOUT',
  provingValidationStopped: 'ATLAS_PROVING_VALIDATION_STOPPED',
  provingValidationUnavailable: 'ATLAS_PROVING_VALIDATION_UNAVAILABLE',
  provingUndeclaredRuntimeDuplicate: 'ATLAS_PROVING_UNDECLARED_RUNTIME_DUPLICATE',
  provingGeneratedArtifactStale: 'ATLAS_PROVING_GENERATED_ARTIFACT_STALE',
  provingGeneratedArtifactInvalid: 'ATLAS_PROVING_GENERATED_ARTIFACT_INVALID',
  provingGeneratedArtifactTimeout: 'ATLAS_PROVING_GENERATED_ARTIFACT_TIMEOUT',
  provingSymlinkEscape: 'ATLAS_PROVING_SYMLINK_ESCAPE',
  provingSymlinkUnsupported: 'ATLAS_PROVING_SYMLINK_UNSUPPORTED',
  provingNoTestCommand: 'ATLAS_PROVING_NO_TEST_COMMAND',
  provingNoPortingOutcome: 'ATLAS_PROVING_NO_PORTING_OUTCOME',
  provingWorktreeMismatch: 'ATLAS_PROVING_WORKTREE_MISMATCH',
  provingTestBinaryMissing: 'ATLAS_PROVING_TEST_BINARY_MISSING',
  provingTestStopped: 'ATLAS_PROVING_TEST_STOPPED',
  provingTestUnavailable: 'ATLAS_PROVING_TEST_UNAVAILABLE',
  provingOutcomeInvalid: 'ATLAS_PROVING_OUTCOME_INVALID',
  provingLeannessUnavailable: 'ATLAS_PROVING_LEANNESS_UNAVAILABLE',
  provingTreeChanged: 'ATLAS_PROVING_TREE_CHANGED',
  portingNotProven: 'ATLAS_PORTING_NOT_PROVEN',
  portingNothingToPromote: 'ATLAS_PORTING_NOTHING_TO_PROMOTE',
  portingPromoteDiverged: 'ATLAS_PORTING_PROMOTE_DIVERGED',
  portingPromoteOutcomeInvalid: 'ATLAS_PORTING_PROMOTE_OUTCOME_INVALID',
  portingPromoteNoOutcome: 'ATLAS_PORTING_PROMOTE_NO_OUTCOME',
  portingPromoteWorktreeMismatch: 'ATLAS_PORTING_PROMOTE_WORKTREE_MISMATCH',
  portingPromoteBundleArtifact: 'ATLAS_PORTING_PROMOTE_BUNDLE_ARTIFACT',
  portingPromoteHolderMismatch: 'ATLAS_PORTING_PROMOTE_HOLDER_MISMATCH',
  runFailed: 'ATLAS_RUN_FAILED',
  runPartial: 'ATLAS_RUN_PARTIAL',
  runCancelled: 'ATLAS_RUN_CANCELLED',
  proposalInvalid: 'ATLAS_PROPOSAL_INVALID',
  proposalUnknown: 'ATLAS_PROPOSAL_UNKNOWN',
  proposalPending: 'ATLAS_PROPOSAL_PENDING',
  proposalDecided: 'ATLAS_PROPOSAL_DECIDED',
  proposalNotEditable: 'ATLAS_PROPOSAL_NOT_EDITABLE',
  duplicateInvalid: 'ATLAS_DUPLICATE_INVALID',
  ontologyInvalid: 'ATLAS_ONTOLOGY_INVALID',
  ontologyApproved: 'ATLAS_ONTOLOGY_APPROVED',
  importInvalid: 'ATLAS_IMPORT_INVALID',
  importDangling: 'ATLAS_IMPORT_DANGLING',
  importUnsupported: 'ATLAS_IMPORT_UNSUPPORTED',
  importCommitMismatch: 'ATLAS_IMPORT_COMMIT_MISMATCH',
  itemInvalid: 'ATLAS_ITEM_INVALID',
  itemUnknown: 'ATLAS_ITEM_UNKNOWN',
  itemSeedEmpty: 'ATLAS_ITEM_SEED_EMPTY',
  itemDeriveInvalid: 'ATLAS_ITEM_DERIVE_INVALID',
  itemDeriveConflict: 'ATLAS_ITEM_DERIVE_CONFLICT',
  featuresInvalid: 'ATLAS_FEATURES_INVALID',
  queueSourceOverlap: 'ATLAS_QUEUE_SOURCE_OVERLAP',
  itemSkipReferenceRequired: 'ATLAS_ITEM_SKIP_REFERENCE_REQUIRED',
  itemWhoInvalid: 'ATLAS_ITEM_WHO_INVALID',
  criteriaMissing: 'ATLAS_CRITERIA_MISSING',
  criteriaStaleRevision: 'ATLAS_CRITERIA_STALE_REVISION',
  criteriaGateBlocked: 'ATLAS_CRITERIA_GATE_BLOCKED',
  criteriaNoteUnknown: 'ATLAS_CRITERIA_NOTE_UNKNOWN',
  criteriaCriterionUnknown: 'ATLAS_CRITERIA_CRITERION_UNKNOWN',
  queueInvalid: 'ATLAS_QUEUE_INVALID',
  queueNotQueued: 'ATLAS_QUEUE_NOT_QUEUED',
  queueNotReady: 'ATLAS_QUEUE_NOT_READY',
  queueAlreadyAssigned: 'ATLAS_QUEUE_ALREADY_ASSIGNED',
  queueNotAssigned: 'ATLAS_QUEUE_NOT_ASSIGNED',
  queueLimitReached: 'ATLAS_QUEUE_LIMIT_REACHED',
  queueTargetInSource: 'ATLAS_QUEUE_TARGET_IN_SOURCE',
  boardProofMissing: 'ATLAS_BOARD_PROOF_MISSING',
  boardStaleProofDigest: 'ATLAS_BOARD_STALE_PROOF_DIGEST',
  boardExceptionUnknown: 'ATLAS_BOARD_EXCEPTION_UNKNOWN',
  boardGateBlocked: 'ATLAS_BOARD_GATE_BLOCKED',
  boardStaleRevision: 'ATLAS_BOARD_STALE_REVISION',
  boardAlreadyConfirmed: 'ATLAS_BOARD_ALREADY_CONFIRMED',
  checklistInvalid: 'ATLAS_CHECKLIST_INVALID',
  checklistEntryUnknown: 'ATLAS_CHECKLIST_ENTRY_UNKNOWN',
  checklistStaleRevision: 'ATLAS_CHECKLIST_STALE_REVISION',
  checklistProofRequired: 'ATLAS_CHECKLIST_PROOF_REQUIRED',
  checklistProofMismatch: 'ATLAS_CHECKLIST_PROOF_MISMATCH',
  checklistNotHolder: 'ATLAS_CHECKLIST_NOT_HOLDER',
  checklistLinkRequired: 'ATLAS_CHECKLIST_LINK_REQUIRED',
  checklistAlreadyDone: 'ATLAS_CHECKLIST_ALREADY_DONE',
  checklistParentInvalid: 'ATLAS_CHECKLIST_PARENT_INVALID',
  ticketUnknown: 'ATLAS_TICKET_UNKNOWN',
  issueCreationDeferred: 'ATLAS_ISSUE_CREATION_DEFERRED',
} as const
