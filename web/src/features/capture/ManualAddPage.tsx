import { Page } from '../../app/Page'
import { AddItemForm } from '../inventory/AddItemForm'

/** "Type it in full": the M1 manual form, every field by hand. */
export function ManualAddPage() {
  return (
    <Page title="Add an item">
      <AddItemForm />
    </Page>
  )
}
