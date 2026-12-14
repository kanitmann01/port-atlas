import type { ComponentType } from 'react'
import { BoardScreen } from '../screens/BoardScreen.tsx'
import { ChecklistScreen } from '../screens/ChecklistScreen.tsx'
import { FeaturesScreen } from '../screens/FeaturesScreen.tsx'
import { FlowsScreen } from '../screens/FlowsScreen.tsx'
import { ItemsScreen } from '../screens/ItemsScreen.tsx'
import { OverviewScreen } from '../screens/OverviewScreen.tsx'
import { PortMapScreen } from '../screens/PortMapScreen.tsx'
import { ReviewScreen } from '../screens/ReviewScreen.tsx'
import { RunsScreen } from '../screens/RunsScreen.tsx'
import { TicketsScreen } from '../screens/TicketsScreen.tsx'
import type { DestinationId } from './destination-ids.ts'
import { chordFor } from './keys.ts'
import type { ScreenProps } from './screen-props.ts'

export interface DestinationMeta {
  id: DestinationId
  label: string
  /** The g chord letter, lowercase. */
  chord: string
  /** The one-line context sentence under the title. */
  context: string
}

export interface Destination extends DestinationMeta {
  component: ComponentType<ScreenProps>
}

/**
 * The ten destinations in rail order. A later ticket registers its screen by
 * swapping the component here, in one line.
 */
export const DESTINATIONS: readonly Destination[] = [
  {
    id: 'overview',
    label: 'Overview',
    chord: chordFor('overview'),
    context: 'How far along the port is, and what needs you',
    component: OverviewScreen,
  },
  {
    id: 'items',
    label: 'Items',
    chord: chordFor('items'),
    context: 'What exists in the source repository, and what to do next',
    component: ItemsScreen,
  },
  {
    id: 'board',
    label: 'Board',
    chord: chordFor('board'),
    context: 'Where work is stuck',
    component: BoardScreen,
  },
  {
    id: 'map',
    label: 'Port map',
    chord: chordFor('map'),
    context: 'What ports to what',
    component: PortMapScreen,
  },
  {
    id: 'features',
    label: 'Features',
    chord: chordFor('features'),
    context: 'What mining discovered in the source, and what covers it',
    component: FeaturesScreen,
  },
  {
    id: 'flows',
    label: 'Flows',
    chord: chordFor('flows'),
    context: 'How a user journey survives the port, step by step',
    component: FlowsScreen,
  },
  {
    id: 'checklist',
    label: 'Checklist',
    chord: chordFor('checklist'),
    context: 'What every port must satisfy, readable by agents',
    component: ChecklistScreen,
  },
  {
    id: 'tickets',
    label: 'Tickets',
    chord: chordFor('tickets'),
    context: 'GitHub issues and pull requests of the target repository',
    component: TicketsScreen,
  },
  {
    id: 'review',
    label: 'Review',
    chord: chordFor('review'),
    context: 'Decide which proposed mappings are right',
    component: ReviewScreen,
  },
  {
    id: 'runs',
    label: 'Runs',
    chord: chordFor('runs'),
    context: 'What the machine did, and whether the data on screen can be trusted',
    component: RunsScreen,
  },
]

export function destinationById(id: DestinationId): Destination {
  const found = DESTINATIONS.find((destination) => destination.id === id)
  if (found === undefined) throw new Error(`Unknown destination: ${id}`)
  return found
}
