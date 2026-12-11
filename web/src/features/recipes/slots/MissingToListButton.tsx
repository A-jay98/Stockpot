import { ListPlus } from 'lucide-react'
import { useState } from 'react'
import { useNavigate } from 'react-router'
import { Button, toast } from '../../../ui'
import { addMissingToList } from '../match/addMissing'
import { useRecipeMatch } from '../match/useKitchen'

/**
 * Adds the recipe's missing ingredients to the first shopping list (creating one if there is none),
 * scaled by `factor` (smart scaling, see scale.ts), each linked to the household's product for that ingredient.
 */
export function MissingToListButton({
  recipeId,
  versionId,
  factor = 1,
}: {
  recipeId: string
  versionId: string
  factor?: number
}) {
  const match = useRecipeMatch(recipeId, versionId)
  const navigate = useNavigate()
  const [busy, setBusy] = useState(false)
  if (!match) return null
  const { kitchen, ranked } = match
  if (ranked.missing === 0)
    return (
      <Button variant="secondary" disabled>
        <ListPlus aria-hidden />
        All in stock
      </Button>
    )

  const add = async () => {
    setBusy(true)
    try {
      const res = await addMissingToList(kitchen, ranked, factor)
      if (!res) return
      const listName = res.list.name
      toast(
        res.added
          ? {
              title: `Added ${res.added} to ${listName}`,
              tone: 'success',
              action: { label: 'Open list', onClick: () => navigate('/') },
            }
          : { title: `Already on ${listName}`, description: 'Everything missing is on the list.' },
      )
    } finally {
      setBusy(false)
    }
  }
  return (
    <Button variant="secondary" disabled={busy} onClick={() => void add()}>
      <ListPlus aria-hidden />
      Missing to list ({ranked.missing})
    </Button>
  )
}
