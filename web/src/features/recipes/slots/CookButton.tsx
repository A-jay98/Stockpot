import { CookingPot } from 'lucide-react'
import { Link } from 'react-router'
import { Button } from '../../../ui'

/** "I cooked this": opens the cook sheet, carrying the page's scale (`?portions=6`). */
export function CookButton({
  recipeId,
  search = '',
}: {
  recipeId: string
  versionId: string
  search?: string
}) {
  return (
    <Button asChild>
      <Link to={`/recipes/${recipeId}/cook${search}`}>
        <CookingPot aria-hidden />I cooked this
      </Link>
    </Button>
  )
}
