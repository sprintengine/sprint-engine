// The features beside the board: Everything first, then each feature with how
// many of its tasks are done and a bar of where the rest stand. Pressing one
// shows only its tasks on the board. The field under the list adds a feature.

import { Input, List, ListItem, Stack, StackedProgress, read, set } from '@builddog/extension-sdk/components'

import type { BoardView } from '../methods'
import type { TaskRow } from '../model'
import { addFeature, featureDraft, showFeature } from './state'
import { progressOf } from './view'

function FeatureRow({ id, name, rows, current }: { id: string | null; name: string; rows: TaskRow[]; current: boolean }) {
  const progress = progressOf(rows)
  return (
    <ListItem title={name} description={`${progress.done} of ${progress.total} done`} current={current} onPress={() => showFeature(id)}>
      <StackedProgress
        label={`${name}: ${progress.done} of ${progress.total} done`}
        labelHidden
        done={progress.done}
        inReview={progress.inReview}
        inProgress={progress.inProgress}
        remaining={progress.remaining}
      />
    </ListItem>
  )
}

export function FeatureList({ view, rows, shown }: { view: BoardView; rows: TaskRow[]; shown: string | null }) {
  const features = view.features.filter((feature) => !feature.archived)
  return (
    <Stack gap="sm">
      <List label="Features">
        <FeatureRow key="everything" id={null} name="Everything" rows={rows} current={shown === null} />
        {features.map((feature) => (
          <FeatureRow
            key={feature.id}
            id={feature.id}
            name={feature.name}
            rows={rows.filter((row) => row.featureId === feature.id)}
            current={shown === feature.id}
          />
        ))}
      </List>
      <Input
        label="Add a feature"
        labelHidden
        placeholder="Add a feature"
        maxLength={80}
        value={read(featureDraft)}
        onChange={(text) => set(featureDraft, text)}
        onSubmit={(text) => addFeature(text)}
      />
    </Stack>
  )
}
