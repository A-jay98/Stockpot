import type { RouteObject } from 'react-router'
import { AccessGate } from './AccessGate'
import { AccessItemPage } from './AccessItemPage'
import { AppsPage } from './AppsPage'
import { ConnectPage } from './ConnectPage'
import { GuidePage } from './GuidePage'
import { NewKeyPage } from './NewKeyPage'
import { SiriPage } from './SiriPage'

/** Settings → Connected apps, only while the public API is on. */
export const accessRoutes: RouteObject = {
  Component: AccessGate,
  children: [
    { path: 'settings/apps', Component: AppsPage },
    { path: 'settings/apps/connect', Component: ConnectPage },
    { path: 'settings/apps/new-key', Component: NewKeyPage },
    { path: 'settings/apps/siri', Component: SiriPage },
    { path: 'settings/apps/guide', Component: GuidePage },
    { path: 'settings/apps/:id', Component: AccessItemPage },
  ],
}
