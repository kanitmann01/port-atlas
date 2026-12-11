import type { ExtractorInput, ExtractorIssue, ExtractorResult } from '../extractor.ts'

/** The adapter's input and output are the shared extractor contract. */
export type TargetRegistryInput = ExtractorInput
export type TargetRegistryIssue = ExtractorIssue
export type TargetRegistryOutput = ExtractorResult
