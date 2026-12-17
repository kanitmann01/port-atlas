import { z } from 'zod'
import { inapplicabilityApprovalRefusal } from './gate-authority.ts'
import { itemIdSchema, nodeIdSchema, parseNodeId } from './ids.ts'
import { jsonObjectSchema } from './json.ts'
import { isRepositoryToken } from './repos.ts'
import {
  behaviourCheckKindSchema,
  behaviourCheckResultSchema,
  inapplicabilitySupportIssue,
  isReadableInapplicabilityRationale,
  nodeKindSchema,
  outcomeNeedsTargetPointer,
  proofTierSchema,
  provenanceSchema,
  relationSchema,
  statusSchema,
  tierConformanceOutcomeSchema,
  tierInapplicabilitySchema,
} from './vocab.ts'

/** Largest delay a Node timer accepts; every timeout field is bounded to it. */
export const MAX_TIMEOUT_MS = 2_147_483_647
export const timeoutMsSchema = z.number().int().positive().max(MAX_TIMEOUT_MS)

/** The five identity kinds a gate action can originate from (decision D38). */
export const IDENTITY_KINDS = [
  'owner',
  'delegated-operator',
  'agent',
  'validation',
  'verifier',
] as const
export const identityKindSchema = z.enum(IDENTITY_KINDS)
export type IdentityKind = z.infer<typeof identityKindSchema>

/**
 * The truthful attribution record stored beside a gate approval: the actual
 * initiating identity (never a free `by` claim), the delegation grant when a
 * delegated operator acted, the evidence revision and criteria revision the
 * decision rested on, the timestamp, and the decision word. `validationOnly`
 * marks simulated validation-workspace actions, which never authorize
 * production work (D42). Historical records without this field remain valid.
 */
export const gateRecordSchema = z.object({
  identityId: z.string().min(1),
  identityKind: identityKindSchema,
  delegatedAuthority: z.string().min(1).nullable().optional(),
  validationOnly: z.boolean().optional(),
  at: z.iso.datetime({ offset: true }),
  evidenceRevision: z.string().min(1).optional(),
  /** The authority scope this decision exercised, e.g. inapplicability.approve. */
  action: z.string().min(1).optional(),
  criteriaRevision: z.number().int().nonnegative().optional(),
  decision: z.string().min(1),
  /** Workspace classification in force when the decision was recorded (D42). */
  workspaceClassification: z.enum(['production', 'validation']).optional(),
  classificationAt: z.iso.datetime({ offset: true }).optional(),
  classificationEvidence: z.string().min(1).optional(),
})
export type GateRecord = z.infer<typeof gateRecordSchema>

/**
 * Shared evidence nodes live under `shared`, so nodes allow that source too.
 * A repository value is any configured settings name (one safe token), never
 * the reserved `item` token.
 */
export const nodeRepoSchema = z
  .string()
  .refine(
    (value) => value === 'shared' || (isRepositoryToken(value) && value !== 'item'),
    'Node repo values are shared or one safe repository token',
  )
export type NodeRepo = z.infer<typeof nodeRepoSchema>

/**
 * One vertex of the knowledge graph. `repo` must agree with the id's source
 * (a configured repository name or `shared`); item ids are not graph nodes.
 */
export const nodeSchema = z
  .object({
    id: nodeIdSchema,
    repo: nodeRepoSchema,
    kind: nodeKindSchema,
    label: z.string().min(1),
    file: z.string().min(1).optional(),
    line: z.number().int().positive().optional(),
    props: jsonObjectSchema,
    provenance: provenanceSchema,
    extractor: z.string().min(1),
  })
  .superRefine((node, ctx) => {
    const parsed = parseNodeId(node.id)
    if (!parsed || parsed.repo !== node.repo) {
      ctx.addIssue({
        code: 'custom',
        message: `Node id ${node.id} does not belong to repo ${node.repo}`,
        path: ['id'],
      })
    }
  })
export type Node = z.infer<typeof nodeSchema>

/**
 * One edge of the graph. `confidence` is only meaningful for proposed links
 * and `evidence` lists the files, tests or documents that back the claim.
 */
export const edgeSchema = z.object({
  id: z.string().min(1),
  source: nodeIdSchema,
  target: nodeIdSchema,
  relation: relationSchema,
  props: jsonObjectSchema,
  provenance: provenanceSchema,
  confidence: z.number().min(0).max(1).optional(),
  evidence: z.array(z.string().min(1)).optional(),
})
export type Edge = z.infer<typeof edgeSchema>

const repoBuildSchema = z.object({
  commit: z.string().min(1),
  exportedAt: z.iso.datetime({ offset: true }),
  /**
   * How this repository's part of the build ended. Only complete builds are
   * stored (a failed build never becomes current), so it is always `built`;
   * absent on records written before the field existed.
   */
  outcome: z.literal('built').optional(),
})

/**
 * One graph file imported into the build for a repository: where it came
 * from, a digest of its content, and the commit it was made at.
 */
export const buildImportSchema = z.object({
  repository: z.string().min(1),
  /** The graph file, relative to the workspace where possible. */
  path: z.string().min(1),
  /** SHA-256 of the file's content, lowercase hex. */
  sha256: z.string().regex(/^[0-9a-f]{64}$/, 'A SHA-256 is 64 lowercase hex characters'),
  commit: z.string().min(1),
})
export type BuildImport = z.infer<typeof buildImportSchema>

/** The code-only substrate extractors: the Python tool and its MIT alternative. */
export const SUBSTRATES = ['graphify', 'graphify-ts'] as const
export const substrateNameSchema = z.enum(SUBSTRATES)
export type SubstrateName = z.infer<typeof substrateNameSchema>

/** What produced a build of the graph and from which repo snapshots. */
export const buildMetadataSchema = z.object({
  builtAt: z.iso.datetime({ offset: true }),
  substrate: substrateNameSchema,
  /** Version the substrate tool reported, when it reports one. */
  substrateVersion: z.string().min(1).optional(),
  repos: z.record(z.string(), repoBuildSchema.optional()),
  /** Graph files imported beside the pinned extraction, one per repository. */
  imports: z.array(buildImportSchema).optional(),
})
export type BuildMetadata = z.infer<typeof buildMetadataSchema>

export const PARITIES = ['none', 'partial', 'full', 'replaced'] as const
export const paritySchema = z.enum(PARITIES)
export type Parity = z.infer<typeof paritySchema>

export const ticketKindSchema = z.enum(['issue', 'pr'])
export type TicketKind = z.infer<typeof ticketKindSchema>

/** A ticket attached to a port item; the facts live in `ticketFactsSchema`. */
export const ticketRefSchema = z.object({
  number: z.number().int().positive(),
  kind: ticketKindSchema,
  /** True when a validation identity recorded this ticket hint in simulation. */
  validationOnly: z.boolean().optional(),
  gateRecord: gateRecordSchema.optional(),
})
export type TicketRef = z.infer<typeof ticketRefSchema>

export const portLinkSchema = z.object({
  targetId: nodeIdSchema,
  parity: paritySchema,
  provenance: provenanceSchema,
  confidence: z.number().min(0).max(1).optional(),
  confirmedAt: z.iso.datetime({ offset: true }).optional(),
  confirmedBy: z.string().min(1).optional(),
  validationOnly: z.boolean().optional(),
  gateRecord: gateRecordSchema.optional(),
})
export type PortLink = z.infer<typeof portLinkSchema>

/** Who an item is for (ticket #16): the owner works it, or an agent does. */
export const itemWhoSchema = z.enum(['owner', 'agent'])
export type ItemWho = z.infer<typeof itemWhoSchema>

/**
 * A stored status override is legacy display data only (ticket #16): it is
 * shown labelled on the item and never derives a status, a board column, or
 * Done. No action writes one.
 */
export const statusOverrideSchema = z.object({
  status: statusSchema,
  reason: z.string().min(1),
  by: z.string().min(1),
  at: z.iso.datetime({ offset: true }),
})
export type StatusOverride = z.infer<typeof statusOverrideSchema>

/**
 * One behaviour check run against the new code. `evidence` points at the
 * pull request, test output, or manual record that backs the result.
 */
export const behaviourCheckSchema = z.object({
  kind: behaviourCheckKindSchema,
  name: z.string().min(1),
  result: behaviourCheckResultSchema,
  evidence: z.string().min(1),
})
export type BehaviourCheck = z.infer<typeof behaviourCheckSchema>

const tierConformanceFields = {
  tier: proofTierSchema,
  outcome: tierConformanceOutcomeSchema,
  sourcePointer: z.string().min(1),
  targetPointer: z.string().min(1).optional(),
  rationale: z.string().min(1).optional(),
  /** Structured structural support required for new genuinely-not-applicable claims (ticket #211). */
  inapplicability: tierInapplicabilitySchema.optional(),
  /**
   * Owner approval of a structured genuinely-not-applicable claim (ticket
   * #211): recorded only by the owner gate action, stripped on agent return,
   * and required before such a tier can pass proofBlockers.
   */
  approver: z.string().min(1).optional(),
  /** True when a validation identity recorded this conformance in simulation. */
  validationOnly: z.boolean().optional(),
  gateRecord: gateRecordSchema.optional(),
}

function checkTierPointers(
  entry: { outcome: string; targetPointer?: string | undefined },
  ctx: z.RefinementCtx,
): void {
  if (
    outcomeNeedsTargetPointer(entry.outcome as Parameters<typeof outcomeNeedsTargetPointer>[0]) &&
    entry.targetPointer === undefined
  ) {
    ctx.addIssue({
      code: 'custom',
      message: 'A matched, mismatched or excepted tier entry needs a target pointer',
      path: ['targetPointer'],
    })
  }
}

function checkTierConformanceBase(
  entry: z.infer<z.ZodObject<typeof tierConformanceFields>>,
  ctx: z.RefinementCtx,
): void {
  checkTierPointers(entry, ctx)
  if (
    entry.outcome === 'genuinely-not-applicable' &&
    entry.inapplicability === undefined &&
    !isReadableInapplicabilityRationale(entry.rationale)
  ) {
    ctx.addIssue({
      code: 'custom',
      message:
        'A genuinely-not-applicable tier entry needs structured inapplicability support or a historical non-empty rationale',
      path: ['rationale'],
    })
  }
}

/**
 * The tolerant stored tier entry: historical or hand-written records load
 * (including unsupported or extraction-failure rationales) so status and the
 * owner repair gate can see, block or replace them. Production proof
 * validation uses `tierConformanceSchema` and new writes use
 * `tierConformanceWriteSchema`.
 */
export const tierConformanceStoredSchema = z
  .object(tierConformanceFields)
  .superRefine((entry, ctx) => {
    checkTierPointers(entry, ctx)
  })
export type StoredTierConformance = z.infer<typeof tierConformanceStoredSchema>

/**
 * One validated tier conformance entry. The read schema stays tolerant of
 * historical genuinely-not-applicable rationales, but any approval on the new
 * inapplicability outcome must carry a valid D38 owner gate record for
 * `inapplicability.approve`; a hand-written approver without that record is
 * invalid, not a legacy exemption.
 */
export const tierConformanceSchema = z.object(tierConformanceFields).superRefine((entry, ctx) => {
  checkTierConformanceBase(entry, ctx)
  if (entry.outcome !== 'genuinely-not-applicable') return
  if (entry.inapplicability !== undefined) {
    const supportIssue = inapplicabilitySupportIssue(entry)
    if (supportIssue !== undefined) {
      ctx.addIssue({
        code: 'custom',
        message: `A genuinely-not-applicable tier entry has invalid structured support: ${supportIssue}`,
        path: ['inapplicability'],
      })
    }
  }
  if (entry.approver === undefined) return
  const refusal = inapplicabilityApprovalRefusal(entry)
  if (refusal !== undefined) {
    ctx.addIssue({
      code: 'custom',
      message: `A genuinely-not-applicable tier entry approval is invalid: ${refusal}`,
      path: ['gateRecord'],
    })
  }
})
export type TierConformance = z.infer<typeof tierConformanceSchema>

/**
 * The write shape for one new tier conformance entry (ticket #211): a
 * genuinely-not-applicable claim needs a substantive rationale (never "n/a",
 * a vague phrase or an extraction failure), a structured inapplicability
 * object whose basis matches the tier, and at least one concrete evidence
 * pointer. Extraction-unavailable and other outcomes keep their existing
 * requirements; an extraction gap still needs no target pointer and never
 * passes as genuine inapplicability. Proof passage additionally requires the
 * owner approval recorded by the owner gate action (stripped from agent returns).
 */
export const tierConformanceWriteSchema = z
  .object(tierConformanceFields)
  .superRefine((entry, ctx) => {
    checkTierPointers(entry, ctx)
    if (entry.outcome !== 'genuinely-not-applicable') return
    const issue = inapplicabilitySupportIssue(entry)
    if (issue !== undefined) {
      ctx.addIssue({
        code: 'custom',
        message: `A genuinely-not-applicable tier entry needs structured support: ${issue}`,
        path: ['inapplicability'],
      })
    }
  })

/**
 * A deliberate difference from the source behaviour, linked to the tier it
 * excepts. `approver` is the owner approval; an exception without one is
 * unapproved and blocks done, and an excepted tier passes only with an
 * approved exception for that same tier.
 */
export const proofExceptionSchema = z.object({
  tier: proofTierSchema,
  sourceBehaviour: z.string().min(1),
  targetDifference: z.string().min(1),
  reason: z.string().min(1),
  approver: z.string().min(1).optional(),
  validationOnly: z.boolean().optional(),
  gateRecord: gateRecordSchema.optional(),
})
export type ProofException = z.infer<typeof proofExceptionSchema>

const leannessCountSchema = z.number().int().nonnegative()

/** One normalized category's final-tree snapshot measure (files and text lines). */
export const leannessFileMeasureSchema = z.object({
  files: leannessCountSchema,
  lines: leannessCountSchema,
})
export type LeannessFileMeasure = z.infer<typeof leannessFileMeasureSchema>

/** One normalized category's cumulative diff churn against the base commit. */
export const leannessDiffMeasureSchema = z.object({
  added: leannessCountSchema,
  deleted: leannessCountSchema,
})
export type LeannessDiffMeasure = z.infer<typeof leannessDiffMeasureSchema>

/**
 * A hand-maintained duplicate implementation counted as production overhead
 * rather than authored implementation (decision D41). `runtime-twin` is a
 * same-stem candidate outside the authored/generated declarations or a
 * declared runtime-twin pattern sharing a stem with an authored source;
 * `identical-content` is a byte-identical copy among authored sources.
 */
export const leannessDuplicateImplementationSchema = z.object({
  path: z.string().min(1),
  duplicateOf: z.string().min(1),
  reason: z.enum(['runtime-twin', 'identical-content']),
  lines: leannessCountSchema,
})
export type LeannessDuplicateImplementation = z.infer<typeof leannessDuplicateImplementationSchema>

/** A declaration or export name repeated in two or more authored places. */
export const leannessDuplicateNameSchema = z.object({
  name: z.string().min(1),
  paths: z.array(z.string().min(1)).min(2),
})
export type LeannessDuplicateName = z.infer<typeof leannessDuplicateNameSchema>

export const leannessCompatibilityKindSchema = z.enum([
  'alias',
  'wrapper',
  'duplicated-constructor',
  'unused-placeholder',
])
export type LeannessCompatibilityKind = z.infer<typeof leannessCompatibilityKindSchema>

/**
 * One measured compatibility surface. `required` is true only when the
 * workspace authoritative contract declares the name or path under
 * compatibility.requiredPublicApi; otherwise it is unnecessary surface
 * (measured overhead, never an automatic breach or waiver).
 */
export const leannessCompatibilityEntrySchema = z.object({
  kind: leannessCompatibilityKindSchema,
  name: z.string().min(1),
  file: z.string().min(1),
  target: z.string().min(1).optional(),
  required: z.boolean(),
  declaration: z.string().min(1).optional(),
})
export type LeannessCompatibilityEntry = z.infer<typeof leannessCompatibilityEntrySchema>

export const leannessCompatibilitySurfaceSchema = z.object({
  requiredPublicApi: z.array(leannessCompatibilityEntrySchema),
  unnecessary: z.array(leannessCompatibilityEntrySchema),
  aliases: z.array(leannessCompatibilityEntrySchema),
  wrappers: z.array(leannessCompatibilityEntrySchema),
  duplicatedConstructors: z.array(leannessCompatibilityEntrySchema),
  unusedPlaceholders: z.array(leannessCompatibilityEntrySchema),
})
export type LeannessCompatibilitySurface = z.infer<typeof leannessCompatibilitySurfaceSchema>

/**
 * Normalized leanness measurement (decision D41, issue #200). Measures are
 * recorded against one explicit snapshot (base commit, head commit and tree
 * hash) so a later commit cannot silently stale them. Final-tree categories
 * count files and lines in the snapshot; diff churn separates added and
 * deleted lines against the base. Declared generated artifacts are excluded
 * from authored implementation and reported separately; hand-maintained
 * duplicate implementations are production overhead; tests, documentation
 * and configuration each have their own category. Size figures are
 * informational only: no universal threshold exists and the owner gate
 * policy is unchanged.
 */
export const normalizedLeannessSchema = z.object({
  version: z.literal(1),
  snapshot: z.object({
    baseCommit: z.string().min(1),
    headCommit: z.string().min(1),
    treeHash: z.string().regex(/^[0-9a-f]{64}$/),
  }),
  finalTree: z.object({
    authoredImplementation: leannessFileMeasureSchema,
    generatedArtifacts: leannessFileMeasureSchema,
    tests: leannessFileMeasureSchema,
    documentation: leannessFileMeasureSchema,
    configuration: leannessFileMeasureSchema,
    duplicateImplementations: leannessFileMeasureSchema,
    other: leannessFileMeasureSchema,
  }),
  diffChurn: z.object({
    authoredImplementation: leannessDiffMeasureSchema,
    generatedArtifacts: leannessDiffMeasureSchema,
    tests: leannessDiffMeasureSchema,
    documentation: leannessDiffMeasureSchema,
    configuration: leannessDiffMeasureSchema,
    duplicateImplementations: leannessDiffMeasureSchema,
    other: leannessDiffMeasureSchema,
    total: leannessDiffMeasureSchema,
  }),
  productionOverhead: z.object({
    duplicateImplementations: z.array(leannessDuplicateImplementationSchema),
    duplicateImplementationLines: leannessCountSchema,
  }),
  helpers: z.object({
    singleUse: z.array(z.string().min(1)),
    unused: z.array(z.string().min(1)),
    duplicateDeclarations: z.array(leannessDuplicateNameSchema),
    duplicateExports: z.array(leannessDuplicateNameSchema),
  }),
  compatibilitySurface: leannessCompatibilitySurfaceSchema,
})
export type NormalizedLeanness = z.infer<typeof normalizedLeannessSchema>

/**
 * Leanness figures for a finished item. Each single-use helper is a breach
 * unless `breachApprover` records the owner approving it. `normalized` is
 * the D41 normalized measurement; it is optional so historical proof records
 * parse, render and digest unchanged and new machine proofs carry it.
 */
export const leannessSchema = z.object({
  singleUseHelpers: z.array(z.string().min(1)),
  productionLoc: z.number().int().nonnegative(),
  testLoc: z.number().int().nonnegative(),
  normalized: normalizedLeannessSchema.optional(),
  breachApprover: z.string().min(1).optional(),
  gateRecord: gateRecordSchema.optional(),
})
export type Leanness = z.infer<typeof leannessSchema>

/** The owner's own confirmation, held apart from every check and approval. */
export const ownerConfirmationSchema = z.object({
  by: z.string().min(1),
  at: z.iso.datetime({ offset: true }),
  gateRecord: gateRecordSchema.optional(),
})
export type OwnerConfirmation = z.infer<typeof ownerConfirmationSchema>

export const sha256HexSchema = z
  .string()
  .regex(/^[0-9a-f]{64}$/, 'A SHA-256 is 64 lowercase hex characters')

/** One resolved file and its SHA-256 content hash. */
export const fileHashSchema = z.object({
  path: z.string().min(1),
  sha256: sha256HexSchema,
})
export type FileHash = z.infer<typeof fileHashSchema>

/** One validation command execution as bound into a proof record. */
export const validationCommandResultSchema = z.object({
  id: z.string().min(1),
  argv: z.array(z.string().min(1)).min(1),
  exitCode: z.number().int(),
  outcome: z.enum(['passed', 'failed']),
  startedAt: z.iso.datetime({ offset: true }),
  endedAt: z.iso.datetime({ offset: true }),
  durationMs: z.number().int().nonnegative(),
  logPath: z.string().min(1),
  logDigest: sha256HexSchema,
})
export type ValidationCommandResult = z.infer<typeof validationCommandResultSchema>

/** One generated artifact declaration with its resolved hashes and state. */
export const generatedArtifactRecordSchema = z.object({
  id: z.string().min(1),
  sources: z.array(fileHashSchema).min(1),
  artifacts: z.array(fileHashSchema).min(1),
  reproduce: z.array(z.string().min(1)).min(1),
  timeoutMs: timeoutMsSchema.optional(),
  state: z.literal('reproduced'),
})
export type GeneratedArtifactRecord = z.infer<typeof generatedArtifactRecordSchema>

/** The effective validation contract as bound into a proof record. */
export const effectiveValidationConfigSchema = z.object({
  sources: z.object({
    include: z.array(z.string().min(1)).min(1),
    exclude: z.array(z.string().min(1)),
  }),
  validationCommands: z
    .array(
      z.object({
        id: z.string().min(1),
        argv: z.array(z.string().min(1)).min(1),
        timeoutMs: timeoutMsSchema.optional(),
      }),
    )
    .min(1),
  generatedArtifacts: z.array(
    z.object({
      id: z.string().min(1),
      sources: z.array(z.string().min(1)).min(1),
      artifacts: z.array(z.string().min(1)).min(1),
      reproduce: z.array(z.string().min(1)).min(1),
      timeoutMs: timeoutMsSchema.optional(),
    }),
  ),
  runtimeTwins: z
    .object({
      patterns: z.array(z.string().min(1)).min(1),
      allow: z.array(z.string().min(1)),
    })
    .optional(),
  compatibility: z
    .object({
      requiredPublicApi: z
        .array(
          z.object({
            path: z.string().min(1).optional(),
            name: z.string().min(1).optional(),
            reason: z.string().min(1).optional(),
          }),
        )
        .optional(),
    })
    .optional(),
  tests: z.object({
    command: z.array(z.string().min(1)).min(1),
    checkKind: behaviourCheckKindSchema,
    timeoutMs: timeoutMsSchema.optional(),
  }),
})
export type EffectiveValidationConfig = z.infer<typeof effectiveValidationConfigSchema>

/**
 * Authoritative implementation validation binding (issue #196): the exact
 * revision tested, the effective configuration digest and contents, every
 * validation command result with its log digest, resolved generated
 * artifacts with hashes and reproduction state, and the test settings.
 */
export const authoritativeValidationSchema = z.object({
  contractVersion: z.literal(1),
  implementationRevision: z.object({
    portingRunId: z.string().min(1),
    branch: z.string().min(1),
    baseCommit: z.string().min(1),
    headCommit: z.string().min(1),
    treeHash: sha256HexSchema,
    authoritativeSourceCount: z.number().int().positive(),
    authoritativeSourceDigest: sha256HexSchema,
  }),
  configDigest: sha256HexSchema,
  config: effectiveValidationConfigSchema,
  validationResults: z.array(validationCommandResultSchema).min(1),
  generatedArtifacts: z.array(generatedArtifactRecordSchema),
  tests: z.object({
    command: z.array(z.string().min(1)).min(1),
    checkKind: behaviourCheckKindSchema,
    timeoutMs: timeoutMsSchema.optional(),
  }),
})
export type AuthoritativeValidation = z.infer<typeof authoritativeValidationSchema>

/** Acceptance case kinds the independent verifier must cover where relevant (D46). */
export const ACCEPTANCE_CASE_KINDS = [
  'positive',
  'negative',
  'boundary',
  'state-transition',
  'error-contract',
  'cross-module',
  'integration',
  'capability',
] as const
export const acceptanceCaseKindSchema = z.enum(ACCEPTANCE_CASE_KINDS)
export type AcceptanceCaseKind = z.infer<typeof acceptanceCaseKindSchema>

/**
 * Where a reference output came from. A reference inferred from the approved
 * behavioural specification is never an independently observed source
 * observation, so inferred references can never carry an observed-equivalence
 * claim (D46).
 */
export const ACCEPTANCE_REFERENCE_PROVENANCES = [
  'inferred-from-specification',
  'observed-from-source',
] as const
export const acceptanceReferenceProvenanceSchema = z.enum(ACCEPTANCE_REFERENCE_PROVENANCES)
export type AcceptanceReferenceProvenance = z.infer<typeof acceptanceReferenceProvenanceSchema>

export const ACCEPTANCE_EQUIVALENCE_CLAIMS = [
  'inferred-from-specification',
  'independently-observed-from-source',
] as const
export const acceptanceEquivalenceClaimSchema = z.enum(ACCEPTANCE_EQUIVALENCE_CLAIMS)
export type AcceptanceEquivalenceClaim = z.infer<typeof acceptanceEquivalenceClaimSchema>

function checkReferenceProvenance(
  reference: {
    provenance: AcceptanceReferenceProvenance
    equivalenceClaim?: AcceptanceEquivalenceClaim | undefined
    sourceEvidence?: string | undefined
  },
  ctx: z.RefinementCtx,
): void {
  if (
    reference.provenance === 'inferred-from-specification' &&
    reference.equivalenceClaim === 'independently-observed-from-source'
  ) {
    ctx.addIssue({
      code: 'custom',
      message:
        'A reference inferred from the specification cannot claim independently observed source equivalence',
      path: ['equivalenceClaim'],
    })
  }
  if (
    reference.sourceEvidence !== undefined &&
    reference.provenance !== 'observed-from-source' &&
    reference.equivalenceClaim === 'independently-observed-from-source'
  ) {
    ctx.addIssue({
      code: 'custom',
      message: 'An observed source equivalence claim requires observed-from-source provenance',
      path: ['equivalenceClaim'],
    })
  }
  if (reference.provenance === 'observed-from-source' && reference.sourceEvidence === undefined) {
    ctx.addIssue({
      code: 'custom',
      message: 'An observed-from-source reference needs a pinned source evidence pointer',
      path: ['sourceEvidence'],
    })
  }
}

/** One verifier reference output with its honest provenance. */
export const acceptanceReferenceSchema = z
  .object({
    output: z.string(),
    provenance: acceptanceReferenceProvenanceSchema,
    deterministic: z.literal(true).default(true),
    equivalenceClaim: acceptanceEquivalenceClaimSchema.optional(),
    /** Pinned source pointer for an observed-from-source reference. */
    sourceEvidence: z.string().min(1).optional(),
  })
  .superRefine((reference, ctx) => checkReferenceProvenance(reference, ctx))
export type AcceptanceReference = z.infer<typeof acceptanceReferenceSchema>

/** Explicit criterion-level traceability for one acceptance case. */
export const acceptanceCriterionRefSchema = z.object({
  itemId: itemIdSchema,
  criterionId: z.string().min(1),
})
export type AcceptanceCriterionRef = z.infer<typeof acceptanceCriterionRefSchema>

export const acceptanceCaseIdSchema = z
  .string()
  .min(1)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/, 'Acceptance case ids are safe tokens')

/** One independently authored acceptance case, run in the verifier task. */
export const acceptanceCaseSchema = z
  .object({
    id: acceptanceCaseIdSchema,
    title: z.string().min(1).optional(),
    kind: acceptanceCaseKindSchema,
    /** Every criterion this case covers, explicitly, including across units. */
    criterionRefs: z.array(acceptanceCriterionRefSchema).min(1),
    /** Argv run directly, never through a shell; {suite} expands to the suite folder. */
    command: z.array(z.string().min(1)).min(1),
    timeoutMs: timeoutMsSchema.optional(),
    expectedExitCode: z.number().int().default(0),
    reference: acceptanceReferenceSchema.optional(),
  })
  .superRefine((entry, ctx) => {
    const seen = new Set<string>()
    entry.criterionRefs.forEach((ref, index) => {
      const key = `${ref.itemId}:${ref.criterionId}`
      if (seen.has(key)) {
        ctx.addIssue({
          code: 'custom',
          message: `Criterion ${ref.criterionId} on ${ref.itemId} is listed twice`,
          path: ['criterionRefs', index],
        })
      }
      seen.add(key)
    })
  })
export type AcceptanceCase = z.infer<typeof acceptanceCaseSchema>

/** The approved migration units and criteria revisions one suite covers. */
export const acceptanceScopeItemSchema = z.object({
  itemId: itemIdSchema,
  criteriaRevision: z.number().int().nonnegative(),
})
export type AcceptanceScopeItem = z.infer<typeof acceptanceScopeItemSchema>

export const acceptanceSuiteScopeSchema = z
  .object({
    items: z.array(acceptanceScopeItemSchema).min(1),
  })
  .superRefine((scope, ctx) => {
    const seen = new Set<string>()
    scope.items.forEach((entry, index) => {
      if (seen.has(entry.itemId)) {
        ctx.addIssue({
          code: 'custom',
          message: `Suite scope lists ${entry.itemId} twice`,
          path: ['items', index, 'itemId'],
        })
      }
      seen.add(entry.itemId)
    })
  })
export type AcceptanceSuiteScope = z.infer<typeof acceptanceSuiteScopeSchema>

const suiteIdSchema = z
  .string()
  .min(1)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/, 'Suite ids are safe tokens')

/**
 * One verifier-owned acceptance suite version manifest (D46). The version
 * lives beside its `files/` tree under `registry/acceptance/suites/<id>/v<n>/`;
 * every file hash is recorded, later versions are independent and existing
 * versions are immutable. Implementation agents cannot author, edit or delete
 * suite versions.
 */
export const acceptanceSuiteManifestSchema = z
  .object({
    schemaVersion: z.literal(1),
    /** True when a validation-workspace verifier authored this suite in simulation. */
    validationOnly: z.boolean().optional(),
    suiteId: suiteIdSchema,
    version: z.number().int().positive(),
    title: z.string().min(1),
    scope: acceptanceSuiteScopeSchema,
    cases: z.array(acceptanceCaseSchema).min(1),
    files: z.array(fileHashSchema),
    authoredBy: gateRecordSchema,
    createdAt: z.iso.datetime({ offset: true }),
  })
  .superRefine((manifest, ctx) => {
    const caseIds = new Set<string>()
    manifest.cases.forEach((entry, index) => {
      if (caseIds.has(entry.id)) {
        ctx.addIssue({
          code: 'custom',
          message: `Duplicate acceptance case id ${entry.id}`,
          path: ['cases', index, 'id'],
        })
      }
      caseIds.add(entry.id)
      for (const ref of entry.criterionRefs) {
        if (!manifest.scope.items.some((item) => item.itemId === ref.itemId)) {
          ctx.addIssue({
            code: 'custom',
            message: `Case ${entry.id} traces to ${ref.itemId}, which is not in the suite scope`,
            path: ['cases', index, 'criterionRefs'],
          })
        }
      }
    })
    const filePaths = new Set<string>()
    manifest.files.forEach((file, index) => {
      if (filePaths.has(file.path)) {
        ctx.addIssue({
          code: 'custom',
          message: `Suite file ${file.path} is listed twice`,
          path: ['files', index, 'path'],
        })
      }
      filePaths.add(file.path)
    })
  })
export type AcceptanceSuiteManifest = z.infer<typeof acceptanceSuiteManifestSchema>

/** A pinned source export path: relative, forward slashes, no traversal. */
export const pinnedSourcePathSchema = z
  .string()
  .min(1)
  .refine(
    (value) => !value.includes('\0') && !value.includes('\\'),
    'Pinned source paths use forward slashes and no null bytes',
  )
  .refine(
    (value) => !/^[A-Za-z]:/.test(value) && !value.startsWith('/'),
    'Pinned source paths are repository-relative',
  )
  .refine(
    (value) => !value.split('/').some((segment) => segment === '..' || segment === '.git'),
    'Pinned source paths must not contain parent traversal or .git segments',
  )

/**
 * One pinned source commit directory token. It is a single safe path segment
 * under `.atlas/repos/<repo>/`, so separators, traversal, absolute paths,
 * backslashes, quotes and colon syntax are refused before any path join.
 */
export const pinnedCommitSchema = z
  .string()
  .min(1)
  .max(200)
  .regex(
    /^[A-Za-z0-9][A-Za-z0-9._-]*$/,
    'Pinned commit ids are one safe token with letters, digits, dots, hyphens and underscores',
  )
  .refine((value) => !value.includes('..'), 'Pinned commit ids must not contain .. traversal')

/** One piece of pinned, read-only source evidence (never executed or written). */
export const behaviourSpecSourceEvidenceSchema = z.object({
  pointer: z.string().min(1),
  path: pinnedSourcePathSchema,
  sha256: sha256HexSchema,
  commit: pinnedCommitSchema.optional(),
})
export type BehaviourSpecSourceEvidence = z.infer<typeof behaviourSpecSourceEvidenceSchema>

export const BEHAVIOUR_SPEC_ESCALATION_KINDS = [
  'ambiguous-behaviour',
  'conflicting-evidence',
  'intentional-deviation',
] as const
export const behaviourSpecEscalationKindSchema = z.enum(BEHAVIOUR_SPEC_ESCALATION_KINDS)
export type BehaviourSpecEscalationKind = z.infer<typeof behaviourSpecEscalationKindSchema>

export const behaviourSpecEscalationSchema = z
  .object({
    id: z.string().min(1),
    kind: behaviourSpecEscalationKindSchema,
    description: z.string().min(1),
    criterionIds: z.array(z.string().min(1)).optional(),
    evidence: z.array(z.string().min(1)).optional(),
    status: z.enum(['open', 'escalated', 'resolved']).default('open'),
    resolution: z.string().min(1).optional(),
    resolvedBy: gateRecordSchema.optional(),
  })
  .superRefine((entry, ctx) => {
    if (
      entry.status === 'resolved' &&
      (entry.resolution === undefined || entry.resolvedBy === undefined)
    ) {
      ctx.addIssue({
        code: 'custom',
        message:
          'A resolved escalation needs both a resolution and the owner decision that resolved it',
        path: ['status'],
      })
    }
    if (entry.status !== 'resolved' && entry.resolvedBy !== undefined) {
      ctx.addIssue({
        code: 'custom',
        message: 'An open or escalated item cannot carry a resolvedBy owner decision',
        path: ['resolvedBy'],
      })
    }
  })
export type BehaviourSpecEscalation = z.infer<typeof behaviourSpecEscalationSchema>

export const acceptanceOwnerApprovalSchema = z.object({
  by: z.string().min(1),
  at: z.iso.datetime({ offset: true }),
  evidenceRevision: z.string().min(1),
  gateRecord: gateRecordSchema.optional(),
})
export type AcceptanceOwnerApproval = z.infer<typeof acceptanceOwnerApprovalSchema>

export const materialBusinessDecisionSchema = z.object({
  id: z.string().min(1),
  description: z.string().min(1),
  rationale: z.string().min(1),
  approval: acceptanceOwnerApprovalSchema.optional(),
})
export type MaterialBusinessDecision = z.infer<typeof materialBusinessDecisionSchema>

export const behaviourSpecExpectedBehaviourSchema = z.object({
  criterionId: z.string().min(1),
  behaviour: z.string().min(1),
  derivation: z.enum(['source-derived', 'criteria-derived']).default('source-derived'),
  sourceEvidence: z.array(z.string().min(1)).default([]),
})
export type BehaviourSpecExpectedBehaviour = z.infer<typeof behaviourSpecExpectedBehaviourSchema>

export const behaviourSpecReferenceFixtureSchema = z
  .object({
    id: z.string().min(1),
    criterionIds: z.array(z.string().min(1)).min(1),
    output: z.string(),
    provenance: acceptanceReferenceProvenanceSchema,
    deterministic: z.literal(true).default(true),
    equivalenceClaim: acceptanceEquivalenceClaimSchema.optional(),
    sourceEvidence: z.string().min(1).optional(),
  })
  .superRefine((fixture, ctx) => checkReferenceProvenance(fixture, ctx))
export type BehaviourSpecReferenceFixture = z.infer<typeof behaviourSpecReferenceFixtureSchema>

export const behaviourSpecApprovalSchema = z.object({
  revision: z.number().int().positive(),
  by: z.string().min(1),
  at: z.iso.datetime({ offset: true }),
  evidenceRevision: z.string().min(1),
  gateRecord: gateRecordSchema.optional(),
})
export type BehaviourSpecApproval = z.infer<typeof behaviourSpecApprovalSchema>

/**
 * One source-derived behavioural specification revision (D46). Criteria are
 * stated from pinned source evidence before implementation; deterministic
 * reference fixtures carry provenance; material business decisions and the
 * specification itself carry owner approval; ambiguous behaviour, conflicting
 * evidence and intentional deviations are escalated to the owner. Revisions
 * are immutable; a new revision supersedes the old.
 */
export const behaviourSpecSchema = z
  .object({
    schemaVersion: z.literal(1),
    itemId: itemIdSchema,
    revision: z.number().int().positive(),
    criteriaRevision: z.number().int().nonnegative(),
    summary: z.string().min(1),
    sourceEvidence: z.array(behaviourSpecSourceEvidenceSchema).min(1),
    expectedBehaviours: z.array(behaviourSpecExpectedBehaviourSchema).min(1),
    referenceFixtures: z.array(behaviourSpecReferenceFixtureSchema).default([]),
    materialDecisions: z.array(materialBusinessDecisionSchema).default([]),
    escalations: z.array(behaviourSpecEscalationSchema).default([]),
    approval: behaviourSpecApprovalSchema.optional(),
    validationOnly: z.boolean().optional(),
  })
  .superRefine((spec, ctx) => {
    const expectedIds = new Set<string>()
    spec.expectedBehaviours.forEach((entry, index) => {
      if (expectedIds.has(entry.criterionId)) {
        ctx.addIssue({
          code: 'custom',
          message: `Expected behaviour for criterion ${entry.criterionId} is listed twice`,
          path: ['expectedBehaviours', index, 'criterionId'],
        })
      }
      expectedIds.add(entry.criterionId)
    })
    const unique = (values: readonly string[], label: string, pathPrefix: string): void => {
      const seen = new Set<string>()
      values.forEach((value, index) => {
        if (seen.has(value)) {
          ctx.addIssue({
            code: 'custom',
            message: `Duplicate ${label} ${value}`,
            path: [pathPrefix, index, 'id'],
          })
        }
        seen.add(value)
      })
    }
    unique(
      spec.materialDecisions.map((entry) => entry.id),
      'material decision id',
      'materialDecisions',
    )
    unique(
      spec.escalations.map((entry) => entry.id),
      'escalation id',
      'escalations',
    )
    unique(
      spec.referenceFixtures.map((entry) => entry.id),
      'reference fixture id',
      'referenceFixtures',
    )
    const sourcePointers = new Set(spec.sourceEvidence.map((entry) => entry.pointer))
    spec.referenceFixtures.forEach((fixture, index) => {
      for (const criterionId of fixture.criterionIds) {
        if (!expectedIds.has(criterionId)) {
          ctx.addIssue({
            code: 'custom',
            message: `Reference fixture ${fixture.id} names criterion ${criterionId}, which has no expected behaviour`,
            path: ['referenceFixtures', index, 'criterionIds'],
          })
        }
      }
      if (
        fixture.provenance === 'observed-from-source' ||
        fixture.equivalenceClaim === 'independently-observed-from-source'
      ) {
        if (fixture.sourceEvidence === undefined || !sourcePointers.has(fixture.sourceEvidence)) {
          ctx.addIssue({
            code: 'custom',
            message: `Reference fixture ${fixture.id} claims observed source evidence ${fixture.sourceEvidence ?? '(none)'}, which is not a pinned sourceEvidence entry of this specification`,
            path: ['referenceFixtures', index, 'sourceEvidence'],
          })
        }
      }
      if (
        fixture.provenance === 'inferred-from-specification' &&
        fixture.sourceEvidence !== undefined &&
        !sourcePointers.has(fixture.sourceEvidence)
      ) {
        ctx.addIssue({
          code: 'custom',
          message: `Reference fixture ${fixture.id} names source evidence ${fixture.sourceEvidence}, which is not a pinned sourceEvidence entry of this specification`,
          path: ['referenceFixtures', index, 'sourceEvidence'],
        })
      }
    })
  })
export type BehaviourSpec = z.infer<typeof behaviourSpecSchema>

/** One frozen behavioural specification record, append-only per item. */
export const behaviourSpecFreezeRecordSchema = z.object({
  schemaVersion: z.literal(1),
  itemId: itemIdSchema,
  specRevision: z.number().int().positive(),
  criteriaRevision: z.number().int().nonnegative(),
  specDigest: sha256HexSchema,
  sourceEvidenceDigest: sha256HexSchema,
  referenceProvenance: z.object({
    inferredFromSpecification: z.number().int().nonnegative(),
    observedFromSource: z.number().int().nonnegative(),
  }),
  frozenAt: z.iso.datetime({ offset: true }),
  frozenBy: gateRecordSchema,
  /** True when a validation-workspace verifier froze this specification in simulation. */
  validationOnly: z.boolean().optional(),
})
export type BehaviourSpecFreezeRecord = z.infer<typeof behaviourSpecFreezeRecordSchema>

export const behaviourSpecFreezeFileSchema = z.object({
  schemaVersion: z.literal(1),
  freezes: z.array(behaviourSpecFreezeRecordSchema),
})
export type BehaviourSpecFreezeFile = z.infer<typeof behaviourSpecFreezeFileSchema>

/** One executed acceptance case result, bound into the evidence record. */
export const acceptanceCaseResultSchema = z.object({
  caseId: acceptanceCaseIdSchema,
  title: z.string().min(1).optional(),
  kind: acceptanceCaseKindSchema,
  criterionRefs: z.array(acceptanceCriterionRefSchema).min(1),
  command: z.array(z.string().min(1)).min(1),
  expandedCommand: z.array(z.string().min(1)).min(1),
  expectedExitCode: z.number().int(),
  exitCode: z.number().int(),
  outcome: z.enum(['passed', 'failed']),
  failReasons: z.array(z.string()),
  outputDigest: sha256HexSchema,
  outputMatchedReference: z.boolean().nullable(),
  reference: acceptanceReferenceSchema.optional(),
  startedAt: z.iso.datetime({ offset: true }),
  endedAt: z.iso.datetime({ offset: true }),
  durationMs: z.number().int().nonnegative(),
  logPath: z.string().min(1),
  logDigest: sha256HexSchema,
})
export type AcceptanceCaseResult = z.infer<typeof acceptanceCaseResultSchema>

/** Explicit criterion-level coverage in one independent acceptance record. */
export const acceptanceCriterionCoverageSchema = z.object({
  itemId: itemIdSchema,
  criterionId: z.string().min(1),
  criteriaRevision: z.number().int().nonnegative(),
  caseIds: z.array(acceptanceCaseIdSchema).min(1),
  covered: z.boolean(),
})
export type AcceptanceCriterionCoverage = z.infer<typeof acceptanceCriterionCoverageSchema>

/**
 * The independent acceptance evidence bound onto a proof record by the
 * verifier task (D46). It is distinct from the implementation's behaviour
 * checks and authoritative validation binding: it names the verifier identity
 * and gate record, approved scope and criteria revisions, frozen
 * specification, pinned source evidence, suite version and manifest hashes,
 * target implementation revision, validation configuration, actual case
 * results and criterion coverage. Deterministic references disclose whether
 * they were inferred from the specification or observed from source.
 */
export const independentAcceptanceSchema = z
  .object({
    contractVersion: z.literal(1),
    evidenceId: z.string().min(1),
    verifier: z.object({
      identityId: z.string().min(1),
      identityKind: z.literal('verifier'),
      gateRecord: gateRecordSchema,
    }),
    provenance: z.object({
      tool: z.literal('atlas'),
      task: z.literal('verify'),
      verifyRunId: z.string().min(1),
      recordedAt: z.iso.datetime({ offset: true }),
    }),
    scope: acceptanceSuiteScopeSchema,
    criteriaRevision: z.number().int().nonnegative(),
    specification: z.object({
      revision: z.number().int().positive(),
      criteriaRevision: z.number().int().nonnegative(),
      specDigest: sha256HexSchema,
      sourceEvidenceDigest: sha256HexSchema,
      referenceProvenance: z.object({
        inferredFromSpecification: z.number().int().nonnegative(),
        observedFromSource: z.number().int().nonnegative(),
      }),
      frozenAt: z.iso.datetime({ offset: true }),
      frozenBy: gateRecordSchema,
      approvedBy: z.string().min(1),
      approvedAt: z.iso.datetime({ offset: true }),
      approvalGateRecord: gateRecordSchema.optional(),
    }),
    sourceEvidence: z.array(behaviourSpecSourceEvidenceSchema).min(1),
    sourceEvidenceDigest: sha256HexSchema,
    suite: z.object({
      suiteId: suiteIdSchema,
      version: z.number().int().positive(),
      manifestDigest: sha256HexSchema,
      manifest: acceptanceSuiteManifestSchema,
    }),
    target: z.object({
      portingRunId: z.string().min(1),
      branch: z.string().min(1),
      baseCommit: z.string().min(1),
      headCommit: z.string().min(1),
      treeHash: sha256HexSchema,
    }),
    validationConfig: z.object({
      digest: sha256HexSchema,
      config: effectiveValidationConfigSchema,
    }),
    results: z.object({
      outcome: z.enum(['passed', 'failed']),
      cases: z.array(acceptanceCaseResultSchema).min(1),
      failureReasons: z.array(z.string()),
      startedAt: z.iso.datetime({ offset: true }),
      endedAt: z.iso.datetime({ offset: true }),
    }),
    criterionCoverage: z.array(acceptanceCriterionCoverageSchema).min(1),
    referenceProvenance: z.array(
      z.object({
        origin: z.enum(['specification', 'case']),
        id: z.string().min(1),
        provenance: acceptanceReferenceProvenanceSchema,
        equivalenceClaim: acceptanceEquivalenceClaimSchema.optional(),
        sourceEvidence: z.string().min(1).optional(),
      }),
    ),
    sourceEquivalence: z.enum([
      'not-claimed',
      'inferred-from-specification',
      'observed-from-source',
    ]),
    validationOnly: z.boolean().optional(),
  })
  .superRefine((evidence, ctx) => {
    if (evidence.suite.suiteId !== evidence.suite.manifest.suiteId) {
      ctx.addIssue({
        code: 'custom',
        message: 'Suite id does not match its manifest',
        path: ['suite', 'suiteId'],
      })
    }
    if (evidence.suite.version !== evidence.suite.manifest.version) {
      ctx.addIssue({
        code: 'custom',
        message: 'Suite version does not match its manifest',
        path: ['suite', 'version'],
      })
    }
    const caseIds = new Set(evidence.results.cases.map((entry) => entry.caseId))
    for (const coverage of evidence.criterionCoverage) {
      if (coverage.covered && !coverage.caseIds.some((caseId) => caseIds.has(caseId))) {
        ctx.addIssue({
          code: 'custom',
          message: `Coverage for ${coverage.itemId}:${coverage.criterionId} names no executed case`,
          path: ['criterionCoverage'],
        })
      }
    }
    const inferred = [
      ...evidence.referenceProvenance,
      ...evidence.results.cases.flatMap((entry) =>
        entry.reference === undefined
          ? []
          : [
              {
                id: entry.caseId,
                provenance: entry.reference.provenance,
                equivalenceClaim: entry.reference.equivalenceClaim,
              },
            ],
      ),
    ].filter((entry) => entry.provenance === 'inferred-from-specification')
    if (inferred.length > 0 && evidence.sourceEquivalence === 'observed-from-source') {
      ctx.addIssue({
        code: 'custom',
        message:
          'Independent acceptance cannot claim observed source equivalence when reference outputs were inferred from the specification',
        path: ['sourceEquivalence'],
      })
    }
    if (inferred.some((entry) => entry.equivalenceClaim === 'independently-observed-from-source')) {
      ctx.addIssue({
        code: 'custom',
        message: 'An inferred reference cannot claim independently observed source equivalence',
        path: ['referenceProvenance'],
      })
    }
    const pinnedPointers = new Set(evidence.sourceEvidence.map((entry) => entry.pointer))
    const observedReferences = [
      ...evidence.referenceProvenance,
      ...evidence.results.cases.flatMap((entry) =>
        entry.reference === undefined
          ? []
          : [
              {
                id: entry.caseId,
                provenance: entry.reference.provenance,
                equivalenceClaim: entry.reference.equivalenceClaim,
                sourceEvidence: entry.reference.sourceEvidence,
              },
            ],
      ),
    ].filter(
      (entry) =>
        entry.provenance === 'observed-from-source' ||
        entry.equivalenceClaim === 'independently-observed-from-source',
    )
    for (const reference of observedReferences) {
      if (reference.sourceEvidence === undefined || !pinnedPointers.has(reference.sourceEvidence)) {
        ctx.addIssue({
          code: 'custom',
          message: `Observed reference ${reference.id} is not bound to a verified pinned sourceEvidence entry`,
          path: ['referenceProvenance'],
        })
      }
    }
  })
export type IndependentAcceptance = z.infer<typeof independentAcceptanceSchema>

export const PROOF_QUALIFICATION_POLICIES = [
  'both-evidence-required',
  'legacy-trusted-migration',
] as const
export const proofQualificationPolicySchema = z.enum(PROOF_QUALIFICATION_POLICIES)
export type ProofQualificationPolicy = z.infer<typeof proofQualificationPolicySchema>

/**
 * Positive qualification provenance for a proof record. `atlas` writes the
 * both-evidence policy for current proofs; `migration` marks explicitly
 * trusted historical records. Absence is never treated as historical trust.
 */
export const proofQualificationEntryIdSchema = z
  .string()
  .min(1)
  .regex(
    /^PQ-[A-Za-z0-9._-]+$/,
    'Qualification entry ids start with PQ- and contain only letters, digits, dots, hyphens and underscores',
  )
export const proofQualificationSchema = z
  .strictObject({
    schemaVersion: z.literal(3),
    writtenBy: z.enum(['atlas', 'migration']),
    policy: proofQualificationPolicySchema,
    entryId: proofQualificationEntryIdSchema,
  })
  .superRefine((qualification, ctx) => {
    if (qualification.policy === 'both-evidence-required' && qualification.writtenBy !== 'atlas') {
      ctx.addIssue({
        code: 'custom',
        message: 'The both-evidence-required policy is written only by atlas',
        path: ['writtenBy'],
      })
    }
    if (
      qualification.policy === 'legacy-trusted-migration' &&
      qualification.writtenBy !== 'migration'
    ) {
      ctx.addIssue({
        code: 'custom',
        message: 'The legacy-trusted-migration policy is written only by explicit migration',
        path: ['writtenBy'],
      })
    }
  })
export type ProofQualification = z.infer<typeof proofQualificationSchema>

/**
 * The typed proof record for an item. It replaces free-text verification:
 * behaviour checks, per-tier graph conformance, exceptions, leanness, and
 * the owner's confirmation as a separate final gate. One entry per tier.
 * `authoritativeValidation` is optional so historical proof records parse
 * and digest unchanged; new machine proof writes include it.
 */
const proofRecordFields = {
  behaviourChecks: z.array(behaviourCheckSchema),
  exceptions: z.array(proofExceptionSchema),
  leanness: leannessSchema.optional(),
  authoritativeValidation: authoritativeValidationSchema.optional(),
  /** Verifier-owned independent acceptance evidence (D46); distinct from implementation checks. */
  independentAcceptance: independentAcceptanceSchema.optional(),
  /**
   * Positive proof qualification boundary: product-written proofs carry a
   * qualification marker bound to the registry qualification journal.
   * Legacy trusted migration records use the explicit migration policy.
   * Unmarked hand-written records are readable but never qualify for Done.
   */
  qualification: proofQualificationSchema.optional(),
  /** Marks a machine proof returned under a validation identity simulation (D42). */
  validationOnly: z.boolean().optional(),
  ownerConfirmation: ownerConfirmationSchema.optional(),
}
function checkDistinctProofTiers(
  proof: { tiers: readonly { tier: string }[] },
  ctx: z.RefinementCtx,
): void {
  const seen = new Set<string>()
  proof.tiers.forEach((entry, index) => {
    if (seen.has(entry.tier)) {
      ctx.addIssue({
        code: 'custom',
        message: `Duplicate ${entry.tier} tier entry`,
        path: ['tiers', index, 'tier'],
      })
    }
    seen.add(entry.tier)
  })
}

/**
 * The strict read shape of the typed proof record. It stays tolerant of
 * historical genuinely-not-applicable rationales, but refuses an invalid
 * inapplicability approval; stored items load through
 * `proofRecordStoredSchema` so status and the owner repair gate can see it.
 */
export const proofRecordSchema = z
  .object({
    ...proofRecordFields,
    tiers: z.array(tierConformanceSchema),
  })
  .superRefine(checkDistinctProofTiers)
export type ProofRecord = z.infer<typeof proofRecordSchema>

/** Tolerant stored proof shape used by port items so invalid approvals can be blocked or repaired. */
export const proofRecordStoredSchema = z
  .object({
    ...proofRecordFields,
    tiers: z.array(tierConformanceStoredSchema),
  })
  .superRefine(checkDistinctProofTiers)

/** The write shape for a new proof return: new genuinely-not-applicable claims need structured support. */
export const proofRecordWriteSchema = z
  .object({
    ...proofRecordFields,
    tiers: z.array(tierConformanceWriteSchema),
  })
  .superRefine(checkDistinctProofTiers)

/**
 * One acceptance criterion: current behaviour in the source beside the
 * expected behaviour in the target, for one graph tier, with the evidence
 * pointers (tier map entries or source documents) that back both sides.
 */
export const criterionEntrySchema = z.object({
  id: z.string().min(1),
  tier: proofTierSchema,
  currentBehaviour: z.string().min(1),
  expectedBehaviour: z.string().min(1),
  evidence: z.array(z.string().min(1)),
})
export type CriterionEntry = z.infer<typeof criterionEntrySchema>

/**
 * What the owner did with one advisor note. A conversion names the criterion
 * (the named check) it became; a waiver records who waived it and why. Both
 * record `by` and `at`, so a note can never evaporate without a trace.
 */
export const advisorNoteDispositionSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('converted'),
    criterionId: z.string().min(1),
    by: z.string().min(1),
    at: z.iso.datetime({ offset: true }),
    gateRecord: gateRecordSchema.optional(),
  }),
  z.object({
    kind: z.literal('waived'),
    by: z.string().min(1),
    at: z.iso.datetime({ offset: true }),
    reason: z.string().min(1).optional(),
    gateRecord: gateRecordSchema.optional(),
  }),
])
export type AdvisorNoteDisposition = z.infer<typeof advisorNoteDispositionSchema>

/** One risk note left by the advisor pass, with its disposition when decided. */
export const advisorNoteSchema = z.object({
  id: z.string().min(1),
  text: z.string().min(1),
  evidence: z.array(z.string().min(1)).optional(),
  disposition: advisorNoteDispositionSchema.optional(),
  /** True when a validation identity attached this note in simulation. */
  validationOnly: z.boolean().optional(),
  gateRecord: gateRecordSchema.optional(),
})
export type AdvisorNote = z.infer<typeof advisorNoteSchema>

/** The owner approval of one criteria revision: which revision, by whom, when. */
export const criteriaApprovalSchema = z.object({
  revision: z.number().int().positive(),
  by: z.string().min(1),
  at: z.iso.datetime({ offset: true }),
  gateRecord: gateRecordSchema.optional(),
})
export type CriteriaApproval = z.infer<typeof criteriaApprovalSchema>

/**
 * The acceptance criteria for one item, stored with the item under a revision.
 * Every draft, disposition and attachment moves to a new revision and clears
 * any approval, so an approval always speaks for the exact text it approved.
 * A converted note must name a criterion that is in the entries (validated
 * here, and again by the gate rule for records built by hand).
 */
export const acceptanceCriteriaSchema = z
  .object({
    revision: z.number().int().positive(),
    entries: z.array(criterionEntrySchema),
    advisorNotes: z.array(advisorNoteSchema),
    approval: criteriaApprovalSchema.optional(),
    /** True when a validation identity authored this criteria revision in simulation. */
    validationOnly: z.boolean().optional(),
    gateRecord: gateRecordSchema.optional(),
    /** Validation-only advisor notes attached without changing production criteria state. */
    validationAdvisorNotes: z.array(advisorNoteSchema).optional(),
  })
  .superRefine((criteria, ctx) => {
    const entryIds = new Set<string>()
    criteria.entries.forEach((entry, index) => {
      if (entryIds.has(entry.id)) {
        ctx.addIssue({
          code: 'custom',
          message: `Duplicate criterion id ${entry.id}`,
          path: ['entries', index, 'id'],
        })
      }
      entryIds.add(entry.id)
    })
    const noteIds = new Set<string>()
    criteria.advisorNotes.forEach((note, index) => {
      if (noteIds.has(note.id)) {
        ctx.addIssue({
          code: 'custom',
          message: `Duplicate advisor note id ${note.id}`,
          path: ['advisorNotes', index, 'id'],
        })
      }
      noteIds.add(note.id)
      if (note.disposition?.kind === 'converted' && !entryIds.has(note.disposition.criterionId)) {
        ctx.addIssue({
          code: 'custom',
          message: `Advisor note ${note.id} is converted to criterion ${note.disposition.criterionId}, which is not in the criteria`,
          path: ['advisorNotes', index, 'disposition', 'criterionId'],
        })
      }
    })
  })
export type AcceptanceCriteria = z.infer<typeof acceptanceCriteriaSchema>

/**
 * Where a mined item sits in one graph tier: the tier, the evidence pointer
 * (a file and line, or a document section) that placed it there, and the
 * source node it traces to when the entry named one.
 */
export const tierPointerSchema = z.object({
  tier: proofTierSchema,
  pointer: z.string().min(1),
  sourceNodeId: nodeIdSchema.optional(),
})
export type TierPointer = z.infer<typeof tierPointerSchema>

/**
 * One grounded mapping evidence record persisted with an item: the exact
 * pointer, the repository and file facts that grounded it in the mapping
 * slice, and a digest over those facts so a hand-edited item cannot pass
 * owner approval as a trusted mapping record.
 */
export const mappingEvidenceRecordSchema = z.object({
  pointer: z.string().min(1),
  repository: z.string().refine(isRepositoryToken, 'A repository name is one safe token'),
  kind: z.enum(['file', 'node']),
  path: z.string().min(1).optional(),
  startLine: z.number().int().positive().optional(),
  endLine: z.number().int().positive().optional(),
  lineCount: z.number().int().nonnegative().optional(),
  side: z.enum(['source', 'target']).optional(),
  digest: z.string().regex(/^[0-9a-f]{64}$/, 'A digest is 64 lowercase hex characters'),
})
export type MappingEvidenceRecord = z.infer<typeof mappingEvidenceRecordSchema>
export type MappingEvidenceDraft = Omit<MappingEvidenceRecord, 'digest'>

/** Stored mapping evidence: new accepted records or legacy bare strings (never trusted). */
export const mappingEvidenceEntrySchema = z.union([mappingEvidenceRecordSchema, z.string().min(1)])
export type MappingEvidenceEntry = z.infer<typeof mappingEvidenceEntrySchema>

/** One decision reference recorded by a skip, with its identity provenance. */
export const decisionRefRecordSchema = z.object({
  decisionRef: z.string().min(1),
  identityId: z.string().min(1),
  identityKind: identityKindSchema,
  validationOnly: z.boolean().optional(),
  at: z.iso.datetime({ offset: true }),
  gateRecord: gateRecordSchema.optional(),
})
export type DecisionRefRecord = z.infer<typeof decisionRefRecordSchema>

/**
 * Supporting target implementation revision an absorption is bound to
 * (ticket #201): the same identity an authoritative validation or independent
 * acceptance record carries, so a later implementation or proof change makes
 * the absorbed coverage stale instead of silently reusing old evidence.
 */
export const absorptionTargetRevisionSchema = z.strictObject({
  portingRunId: z.string().min(1),
  branch: z.string().min(1),
  baseCommit: z.string().min(1),
  headCommit: z.string().min(1),
  treeHash: sha256HexSchema,
})
export type AbsorptionTargetRevision = z.infer<typeof absorptionTargetRevisionSchema>

/** One absorbing criterion/check/evidence trace for an absorbed criterion. */
export const absorptionCoveredBySchema = z.strictObject({
  criterionId: z.string().min(1),
  checkNames: z.array(z.string().min(1)).min(1),
  evidence: z.array(z.string().min(1)).min(1),
})
export type AbsorptionCoveredBy = z.infer<typeof absorptionCoveredBySchema>

/** One absorbed criterion and every absorbing trace that explicitly covers it. */
export const absorptionCriterionMappingSchema = z.strictObject({
  criterionId: z.string().min(1),
  coveredBy: z.array(absorptionCoveredBySchema).min(1),
})
export type AbsorptionCriterionMapping = z.infer<typeof absorptionCriterionMappingSchema>

/** Owner-only disposal of an absorbed item, with its decision reference (D4/D38). */
export const absorptionDispositionSchema = z.strictObject({
  decisionRef: z.string().min(1),
  by: z.string().min(1),
  at: z.iso.datetime({ offset: true }),
  gateRecord: gateRecordSchema,
})
export type AbsorptionDisposition = z.infer<typeof absorptionDispositionSchema>

/**
 * Explicit absorption provenance on the absorbed item (ticket #201, D40).
 * The record points from this item to its absorbing item (`itemId` is the
 * absorbing item) and binds the criterion-level mapping to the absorbing
 * item's criteria revision, proof digest and supporting target revision/tree
 * hash. Identity, authority, time and the owner decision reference ride on
 * the record; disposal is a separate owner action on the same record.
 */
export const absorptionRecordSchema = z
  .strictObject({
    schemaVersion: z.literal(1),
    itemId: itemIdSchema,
    absorbedCriteriaRevision: z.number().int().nonnegative(),
    absorbingCriteriaRevision: z.number().int().nonnegative(),
    targetRevision: absorptionTargetRevisionSchema,
    proofDigest: sha256HexSchema,
    criteria: z.array(absorptionCriterionMappingSchema).min(1),
    recordedBy: z.string().min(1),
    recordedAt: z.iso.datetime({ offset: true }),
    gateRecord: gateRecordSchema,
    decisionRef: z.string().min(1),
    disposition: absorptionDispositionSchema.optional(),
    /** True when a validation simulation recorded this absorption; production ignores it. */
    validationOnly: z.boolean().optional(),
  })
  .superRefine((record, ctx) => {
    const seen = new Set<string>()
    record.criteria.forEach((mapping, index) => {
      if (seen.has(mapping.criterionId)) {
        ctx.addIssue({
          code: 'custom',
          message: `Absorbed criterion ${mapping.criterionId} is listed twice`,
          path: ['criteria', index, 'criterionId'],
        })
      }
      seen.add(mapping.criterionId)
      const coverCriteria = new Set<string>()
      const checks = new Set<string>()
      const evidence = new Set<string>()
      mapping.coveredBy.forEach((cover, coverIndex) => {
        const coverPath = ['criteria', index, 'coveredBy', coverIndex]
        if (coverCriteria.has(cover.criterionId)) {
          ctx.addIssue({
            code: 'custom',
            message: `Absorbing criterion ${cover.criterionId} is mapped twice`,
            path: [...coverPath, 'criterionId'],
          })
        }
        coverCriteria.add(cover.criterionId)
        cover.checkNames.forEach((check, checkIndex) => {
          if (checks.has(check)) {
            ctx.addIssue({
              code: 'custom',
              message: `Absorbing check ${check} is referenced twice`,
              path: [...coverPath, 'checkNames', checkIndex],
            })
          }
          checks.add(check)
        })
        cover.evidence.forEach((pointer, evidenceIndex) => {
          if (evidence.has(pointer)) {
            ctx.addIssue({
              code: 'custom',
              message: `Absorbing evidence ${pointer} is referenced twice`,
              path: [...coverPath, 'evidence', evidenceIndex],
            })
          }
          evidence.add(pointer)
        })
      })
    })
  })
export type AbsorptionRecord = z.infer<typeof absorptionRecordSchema>

/** One source feature tracked through the port, stored as one JSON file. */
export const portItemSchema = z.object({
  schemaVersion: z.literal(1),
  id: itemIdSchema,
  title: z.string().min(1),
  area: z.string().min(1),
  parentId: itemIdSchema.optional(),
  parity: paritySchema,
  reviewedAt: z.iso.datetime({ offset: true }).optional(),
  sourceNodeIds: z.array(nodeIdSchema),
  /** Tier positions from mining (ticket #14); absent on seeded items. */
  tierPointers: z.array(tierPointerSchema).optional(),
  /** Evidence pointers (file and line, or a document section) from mining. */
  evidence: z.array(z.string().min(1)).optional(),
  /**
   * Mapping slice evidence accepted with conformance on this item (source and
   * target files, node ids and pointers), persisted as grounded records with
   * repository identity, line bounds and a digest. Legacy bare strings stay
   * readable but are never trusted by owner approval.
   */
  mappingEvidence: z.array(mappingEvidenceEntrySchema).optional(),
  links: z.array(portLinkSchema),
  tickets: z.array(ticketRefSchema),
  decisionRefs: z.array(z.string().min(1)).optional(),
  /** Provenance of each recorded decision reference; legacy refs have no record. */
  decisionRefRecords: z.array(decisionRefRecordSchema).optional(),
  /** Who works this item (ticket #16); absent until set with `A`. */
  who: itemWhoSchema.optional(),
  statusOverride: statusOverrideSchema.optional(),
  proof: proofRecordStoredSchema.optional(),
  criteria: acceptanceCriteriaSchema.optional(),
  /** Explicit absorption provenance when this item is absorbed by another (ticket #201). */
  absorbedBy: absorptionRecordSchema.optional(),
  /** Item ids this item must follow in the queue (dependencies, ticket #71). */
  dependsOn: z.array(itemIdSchema).optional(),
  checklistItemIds: z.array(z.string().min(1)).optional(),
  /**
   * The deterministic migration unit key (ticket #146): `file:<repo>:<path>`
   * or `node:<id>` for a unit derived from an owner selection. Absent on
   * items written before derivation existed (seeded and hand-written ones).
   */
  unitKey: z.string().min(1).optional(),
  /** Scope plan revision that created this item (ticket #213). */
  scopePlan: z
    .object({
      planId: z.string().min(1),
      revision: z.number().int().positive(),
      unitId: z.string().min(1),
    })
    .optional(),
  /** True when a validation simulation created this item; production views ignore it. */
  validationOnly: z.boolean().optional(),
  /** Gate attribution for the validation simulation that created this item. */
  gateRecord: gateRecordSchema.optional(),
})
export type PortItem = z.infer<typeof portItemSchema>

/**
 * Ticket facts as the GitHub sync supplies them. A merged pull request is
 * `state: 'merged'`; a closed issue carries GitHub's `stateReason`.
 */
export const ticketFactsSchema = z
  .object({
    number: z.number().int().positive(),
    kind: ticketKindSchema,
    state: z.enum(['open', 'closed', 'merged']),
    stateReason: z.enum(['completed', 'not_planned']).optional(),
    labels: z.array(z.string()),
    mergedAt: z.iso.datetime({ offset: true }).optional(),
    closingIssues: z.array(z.number().int().positive()).optional(),
    blockedBy: z.array(z.number().int().positive()).optional(),
  })
  .superRefine((ticket, ctx) => {
    if (ticket.state === 'merged' && ticket.kind !== 'pr') {
      ctx.addIssue({ code: 'custom', message: 'Only pull requests can be merged', path: ['state'] })
    }
  })
export type TicketFacts = z.infer<typeof ticketFactsSchema>

/**
 * One behaviour to preserve on a job sheet, copied from one approved
 * criterion: the named check is the criterion id, and `evidence` points at
 * the tier maps or source material behind both sides.
 */
export const jobSheetBehaviourSchema = z.object({
  criterionId: z.string().min(1),
  tier: proofTierSchema,
  currentBehaviour: z.string().min(1),
  expectedBehaviour: z.string().min(1),
  evidence: z.array(z.string().min(1)),
})
export type JobSheetBehaviour = z.infer<typeof jobSheetBehaviourSchema>

/** One advisor note with its disposition, as the job sheet hands it over. */
export const jobSheetAdvisorDispositionSchema = z.object({
  noteId: z.string().min(1),
  text: z.string().min(1),
  disposition: advisorNoteDispositionSchema.optional(),
})
export type JobSheetAdvisorDisposition = z.infer<typeof jobSheetAdvisorDispositionSchema>

/**
 * The job sheet for one item (ticket #71): an immutable snapshot generated
 * from the item, its approved criteria and its advisor dispositions, stored
 * in the tracked queue record. Regenerating after a criteria change moves
 * to a new `revision`; a sheet handed out by assignment never changes under
 * the agent holding it. `area` is the Tier 0 capability section the queue
 * orders by.
 */
export const jobSheetSchema = z.object({
  itemId: itemIdSchema,
  title: z.string().min(1),
  area: z.string().min(1),
  revision: z.number().int().positive(),
  generatedAt: z.iso.datetime({ offset: true }),
  criteriaRevision: z.number().int().nonnegative(),
  sourcePointers: z.array(z.string().min(1)),
  behaviourToPreserve: z.array(jobSheetBehaviourSchema),
  targetConventions: z.array(z.string().min(1)),
  doneMeaning: z.array(z.string().min(1)),
  approvedExceptions: z.array(proofExceptionSchema),
  advisorDispositions: z.array(jobSheetAdvisorDispositionSchema),
})
export type JobSheet = z.infer<typeof jobSheetSchema>

/**
 * One assignment of a queued job sheet to an agent identity. `sourcePath`
 * is recorded as the pinned read-only source; `targetPath` is the only
 * place the agent may work, and it never resolves inside the source.
 */
export const queueAssignmentSchema = z.object({
  agentId: z.string().min(1),
  assignedAt: z.iso.datetime({ offset: true }),
  targetPath: z.string().min(1),
  sourcePath: z.string().min(1),
  /**
   * The queue concurrency limit in force when this assignment was admitted
   * (ticket #206). Optional for legacy assignments, which read as the
   * default limit of 1; port launch re-checks active assignments against
   * the recorded limit before creating anything.
   */
  concurrencyLimit: z.number().int().positive().optional(),
  /** True when a validation identity simulated this assignment. */
  validationOnly: z.boolean().optional(),
  gateRecord: gateRecordSchema.optional(),
})
export type QueueAssignment = z.infer<typeof queueAssignmentSchema>

export const QUEUE_ENTRY_STATES = ['waiting', 'assigned'] as const
export const queueEntryStateSchema = z.enum(QUEUE_ENTRY_STATES)
export type QueueEntryState = z.infer<typeof queueEntryStateSchema>

/**
 * One queued item: its job sheet snapshot and, while assigned, who holds
 * it. An entry is `assigned` exactly when an assignment is recorded.
 */
export const queueEntrySchema = z
  .object({
    itemId: itemIdSchema,
    queuedAt: z.iso.datetime({ offset: true }),
    state: queueEntryStateSchema,
    jobSheet: jobSheetSchema,
    assignment: queueAssignmentSchema.optional(),
    /** True when a validation identity simulated this queue entry or state. */
    validationOnly: z.boolean().optional(),
    gateRecord: gateRecordSchema.optional(),
  })
  .superRefine((entry, ctx) => {
    if (entry.state === 'assigned' && entry.assignment === undefined) {
      ctx.addIssue({
        code: 'custom',
        message: 'An assigned queue entry needs an assignment record',
        path: ['assignment'],
      })
    }
    if (entry.state === 'waiting' && entry.assignment !== undefined) {
      ctx.addIssue({
        code: 'custom',
        message: 'A waiting queue entry carries no assignment',
        path: ['assignment'],
      })
    }
    if (entry.jobSheet.itemId !== entry.itemId) {
      ctx.addIssue({
        code: 'custom',
        message: 'The job sheet belongs to a different item',
        path: ['jobSheet', 'itemId'],
      })
    }
  })
export type QueueEntry = z.infer<typeof queueEntrySchema>

/**
 * The tracked queue record (`registry/queue.json`, ticket #71): every
 * queued job sheet with its assignment, persisted across restarts. One
 * entry per item, so an item can never be queued (or assigned) twice.
 */
export const queueRecordSchema = z
  .object({
    schemaVersion: z.literal(1),
    entries: z.array(queueEntrySchema),
  })
  .superRefine((record, ctx) => {
    const seen = new Set<string>()
    record.entries.forEach((entry, index) => {
      if (seen.has(entry.itemId)) {
        ctx.addIssue({
          code: 'custom',
          message: `Duplicate queue entry for ${entry.itemId}`,
          path: ['entries', index, 'itemId'],
        })
      }
      seen.add(entry.itemId)
    })
  })
export type QueueRecord = z.infer<typeof queueRecordSchema>

export const CHECKLIST_ENTRY_STATUSES = ['open', 'done'] as const
export const checklistEntryStatusSchema = z.enum(CHECKLIST_ENTRY_STATUSES)
export type ChecklistEntryStatus = z.infer<typeof checklistEntryStatusSchema>

/**
 * One checklist entry (ticket #74): the tracked record agents tick and the
 * console edits. `criteriaRevision` and `doneWhen` are snapshots derived
 * from the linked item's approved criteria when the entry is added or
 * linked; `proofRef` is the evidence pointer a tick was recorded against;
 * `rev` is the entry's own optimistic-concurrency revision, bumped by every
 * write. An entry with no item carries criteria revision 0 and an empty
 * `doneWhen`.
 */
export const checklistEntrySchema = z
  .object({
    id: z.string().min(1),
    title: z.string().min(1),
    parentId: z.string().min(1).optional(),
    itemId: itemIdSchema.optional(),
    ticket: ticketRefSchema.optional(),
    criteriaRevision: z.number().int().nonnegative(),
    doneWhen: z.string(),
    proofRef: z.string().min(1).optional(),
    status: checklistEntryStatusSchema,
    rev: z.number().int().positive(),
  })
  .superRefine((entry, ctx) => {
    if (entry.parentId !== undefined && entry.parentId === entry.id) {
      ctx.addIssue({
        code: 'custom',
        message: 'An entry cannot be its own parent',
        path: ['parentId'],
      })
    }
  })
export type ChecklistEntry = z.infer<typeof checklistEntrySchema>

/**
 * The tracked checklist record (`registry/checklist.json`, ticket #74): one
 * record per entry in the queue store's single-file pattern, with stable
 * ids, tree parents that must exist, and no duplicate ids.
 */
export const checklistRecordSchema = z
  .object({
    schemaVersion: z.literal(1),
    entries: z.array(checklistEntrySchema),
  })
  .superRefine((record, ctx) => {
    const seen = new Set<string>()
    record.entries.forEach((entry, index) => {
      if (seen.has(entry.id)) {
        ctx.addIssue({
          code: 'custom',
          message: `Duplicate checklist entry ${entry.id}`,
          path: ['entries', index, 'id'],
        })
      }
      seen.add(entry.id)
    })
    record.entries.forEach((entry, index) => {
      if (entry.parentId !== undefined && !seen.has(entry.parentId)) {
        ctx.addIssue({
          code: 'custom',
          message: `Checklist entry ${entry.id} names missing parent ${entry.parentId}`,
          path: ['entries', index, 'parentId'],
        })
      }
    })
  })
export type ChecklistRecord = z.infer<typeof checklistRecordSchema>
