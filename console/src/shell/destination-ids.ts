/** The ten console destinations, in rail order. The id is stable. */
export const DESTINATION_IDS = [
  'overview',
  'items',
  'board',
  'map',
  'features',
  'flows',
  'checklist',
  'tickets',
  'review',
  'runs',
] as const

export type DestinationId = (typeof DESTINATION_IDS)[number]
