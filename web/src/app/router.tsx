import { createBrowserRouter, type RouteObject } from 'react-router'
import { adminRoutes } from '../admin/routes'
import { isPublicPage, setUnauthorizedHandler } from '../api/client'
import { accessRoutes } from '../features/access/routes'
import { InvitePage } from '../features/auth/InvitePage'
import { LoginPage } from '../features/auth/LoginPage'
import { RequireSession } from '../features/auth/RequireSession'
import { AddPage, OpenAddSheet } from '../features/capture/AddPage'
import { CapturePage } from '../features/capture/CapturePage'
import { CapturesPage } from '../features/capture/CapturesPage'
import { CookPage } from '../features/cook/CookPage'
import { FillKitchenPage } from '../features/inventory/fill/FillKitchenPage'
import { InventoryPage } from '../features/inventory/InventoryPage'
import { ItemDetailPage } from '../features/inventory/ItemDetailPage'
import { MorePage } from '../features/more/MorePage'
import { NotificationSettingsPage } from '../features/notifications/NotificationSettingsPage'
import { WhatsNewPage } from '../features/onboarding'
import { PlanGate } from '../features/plan/PlanGate'
import { PlanPage } from '../features/plan/PlanPage'
import { LightCookPage } from '../features/plan/slots/LightCookPage'
import { PurchasesPage } from '../features/receipts/PurchasesPage'
import { ReceiptsPage } from '../features/receipts/ReceiptsPage'
import { CommunityPage, PublicRecipePage } from '../features/recipes/CommunityPages'
import { CookHomePage } from '../features/recipes/CookHomePage'
import { DiscoverPage, DiscoverRecipePage } from '../features/recipes/DiscoverPages'
import {
  CookedLatelyPage,
  ImportPage,
  KitchenMatchesPage,
  RecipesPage,
} from '../features/recipes/LibraryPages'
import { RecipeEditor } from '../features/recipes/RecipeEditor'
import { RecipePage } from '../features/recipes/RecipePage'
import { SharedRecipePage } from '../features/recipes/SharedRecipePage'
import { VersionPage } from '../features/recipes/VersionPage'
import { FoodRulesPage } from '../features/settings/FoodRulesPage'
import { LearnedNamesPage } from '../features/settings/LearnedNamesPage'
import { LocationsPage } from '../features/settings/LocationsPage'
import { ProfilePage } from '../features/settings/ProfilePage'
import { SettingsPage } from '../features/settings/SettingsPage'
import { StoresPage } from '../features/settings/StoresPage'
import { ShoppingPage } from '../features/shopping/ShoppingPage'
import { IconGallery } from '../ui/food-icons/IconGallery'
import { AppShell } from './AppShell'
import { ErrorPage } from './ErrorPage'
import { legacyRedirects } from './redirects'

// Dev builds only: tree-shaken out of production.
const devRoutes: RouteObject[] = import.meta.env.DEV
  ? [{ path: 'dev/icons', Component: IconGallery }]
  : []

export const routes: RouteObject[] = [
  {
    ErrorBoundary: ErrorPage,
    children: [
      ...devRoutes,
      { path: 'login', Component: LoginPage },
      { path: 'invite', Component: InvitePage },
      // A shared recipe link: readable signed out, the recipe rides in the URL fragment.
      { path: 'r', Component: SharedRecipePage },
      ...legacyRedirects,
      {
        ...adminRoutes,
        // Signed in first; AdminGuard inside explains when the user isn't an admin.
        element: <RequireSession>{adminRoutes.element}</RequireSession>,
      },
      {
        element: (
          <RequireSession>
            <AppShell />
          </RequireSession>
        ),
        children: [
          { index: true, Component: ShoppingPage },
          { path: 'kitchen', Component: InventoryPage },
          { path: 'kitchen/fill', Component: FillKitchenPage },
          { path: 'kitchen/:id', Component: ItemDetailPage },
          { path: 'cook', Component: CookHomePage },
          {
            Component: PlanGate,
            children: [
              { path: 'cook/plan', Component: PlanPage },
              { path: 'cook/plan/:entryId/cook', Component: LightCookPage },
            ],
          },
          { path: 'cook/recipes', Component: RecipesPage },
          { path: 'cook/import', Component: ImportPage },
          { path: 'cook/cooked', Component: CookedLatelyPage },
          { path: 'cook/kitchen', Component: KitchenMatchesPage },
          { path: 'cook/community', Component: CommunityPage },
          { path: 'cook/community/:id', Component: PublicRecipePage },
          { path: 'cook/discover', Component: DiscoverPage },
          { path: 'cook/discover/:id', Component: DiscoverRecipePage },
          { path: 'more', Component: MorePage },
          { path: 'recipes/new', Component: RecipeEditor },
          { path: 'recipes/:id', Component: RecipePage },
          { path: 'recipes/:id/v/:n', Component: VersionPage },
          { path: 'recipes/:id/edit', Component: RecipeEditor },
          { path: 'recipes/:id/cook', Component: CookPage },
          { path: 'capture', Component: AddPage },
          { path: 'capture/manual', element: <OpenAddSheet /> },
          { path: 'captures', Component: CapturesPage },
          { path: 'captures/:id', Component: CapturePage },
          { path: 'receipts', Component: ReceiptsPage },
          { path: 'products/:id/purchases', Component: PurchasesPage },
          { path: 'settings', Component: SettingsPage },
          { path: 'settings/profile', Component: ProfilePage },
          { path: 'settings/stores', Component: StoresPage },
          { path: 'settings/locations', Component: LocationsPage },
          { path: 'settings/food-rules', Component: FoodRulesPage },
          { path: 'settings/names', Component: LearnedNamesPage },
          { path: 'settings/notifications', Component: NotificationSettingsPage },
          { path: 'settings/whats-new', Component: WhatsNewPage },
          accessRoutes,
        ],
      },
    ],
  },
]

export function createRouter() {
  const router = createBrowserRouter(routes)
  // Session expired or missing: go to sign-in and come back afterwards.
  setUnauthorizedHandler(() => {
    const { pathname, search } = router.state.location
    if (isPublicPage(pathname)) return
    void router.navigate(`/login?next=${encodeURIComponent(pathname + search)}`, { replace: true })
  })
  return router
}
