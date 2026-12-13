import { useCallback, useEffect, useRef, useState } from 'react'
import type { ApiClient, ApiError } from '../api/client.ts'
import type { GraphNode } from '../api/types.ts'
import {
  caseVariantNamesOf,
  compareSteps,
  type FlowStepReference,
  type FlowStepView,
  stepIndexOf,
  unknownNamesOf,
} from './flows-view.ts'

/** The most flows one picker read returns, the map list cap (ticket 100). */
export const FLOW_PICKER_LIMIT = 500

export interface FlowPicker {
  flows: GraphNode[]
  total: number
  loading: boolean
  error: ApiError | null
  retry(): void
}

/**
 * The flow picker data: one map list read for kind Flow at the 500 cap, so a
 * full page is stated on screen and narrowing the search reaches the rest.
 */
export function useFlowPicker(api: ApiClient, q: string, graphVersion: number): FlowPicker {
  const [flows, setFlows] = useState<GraphNode[]>([])
  const [total, setTotal] = useState(0)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<ApiError | null>(null)
  const requestId = useRef(0)

  const load = useCallback(async (): Promise<void> => {
    const request = ++requestId.current
    setLoading(true)
    setError(null)
    try {
      const page = await api.map({
        repo: '',
        kind: 'Flow',
        tier: '',
        q,
        limit: FLOW_PICKER_LIMIT,
        offset: 0,
      })
      if (request !== requestId.current) return
      setFlows(page.nodes)
      setTotal(page.total)
    } catch (caught) {
      if (request !== requestId.current) return
      setError(caught as ApiError)
    } finally {
      if (request === requestId.current) setLoading(false)
    }
  }, [api, q])

  // biome-ignore lint/correctness/useExhaustiveDependencies: a finished job bumps graphVersion to refetch.
  useEffect(() => {
    void load()
  }, [load, graphVersion])

  return { flows, total, loading, error, retry: () => void load() }
}

export interface FlowSteps {
  steps: FlowStepView[]
  loading: boolean
  error: ApiError | null
  retry(): void
}

/** One referenced node by id, or null when that read fails (tiers stay unknown). */
async function fetchReferenceNode(api: ApiClient, id: string): Promise<GraphNode | null> {
  try {
    return (await api.node(id)).node
  } catch {
    return null
  }
}

/**
 * The steps of one flow, read through its detail: the flow detail edges give
 * the step ids (step_of, pointing in), then each step node is read by id and
 * ordered by its index prop, so the per-read list cap cannot drop a step.
 * Referenced nodes are read by id for their server-computed tiers.
 */
export function useFlowSteps(api: ApiClient, flowId: string | null): FlowSteps {
  const [steps, setSteps] = useState<FlowStepView[]>([])
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<ApiError | null>(null)
  const requestId = useRef(0)

  const load = useCallback(
    async (id: string): Promise<void> => {
      const request = ++requestId.current
      setLoading(true)
      setError(null)
      setSteps([])
      try {
        const detail = await api.node(id)
        const stepIds = [
          ...new Set(
            detail.edges
              .filter((edge) => edge.relation === 'step_of' && edge.direction === 'in')
              .map((edge) => edge.other.id),
          ),
        ]
        const stepDetails = await Promise.all(stepIds.map((stepId) => api.node(stepId)))
        const referencedIds = [
          ...new Set(
            stepDetails.flatMap((step) =>
              step.edges
                .filter((edge) => edge.relation === 'references' && edge.direction === 'out')
                .map((edge) => edge.other.id),
            ),
          ),
        ]
        const nodesById = new Map<string, GraphNode | null>()
        await Promise.all(
          referencedIds.map(async (targetId) => {
            nodesById.set(targetId, await fetchReferenceNode(api, targetId))
          }),
        )
        if (request !== requestId.current) return
        const views = stepDetails.map((step): FlowStepView => {
          const references: FlowStepReference[] = step.edges
            .filter((edge) => edge.relation === 'references' && edge.direction === 'out')
            .map((edge) => ({
              id: edge.other.id,
              label: edge.other.label,
              kind: edge.other.kind,
              repo: edge.other.repo,
              node: nodesById.get(edge.other.id) ?? null,
            }))
          return {
            id: step.node.id,
            index: stepIndexOf(step.node),
            label: step.node.label,
            references,
            unknownNames: unknownNamesOf(step.node),
            caseVariantNames: caseVariantNamesOf(step.node),
          }
        })
        views.sort(compareSteps)
        setSteps(views)
      } catch (caught) {
        if (request !== requestId.current) return
        setError(caught as ApiError)
      } finally {
        if (request === requestId.current) setLoading(false)
      }
    },
    [api],
  )

  useEffect(() => {
    if (flowId === null) {
      requestId.current += 1
      setSteps([])
      setError(null)
      setLoading(false)
      return
    }
    void load(flowId)
  }, [load, flowId])

  const retry = useCallback(() => {
    if (flowId !== null) void load(flowId)
  }, [load, flowId])

  return { steps, loading, error, retry }
}
