import { History, Keyboard, PencilLine, Receipt, ScanBarcode } from 'lucide-react'
import { Link, useSearchParams } from 'react-router'
import { Page } from '../../app/Page'
import { Button, Tabs, TabsContent, TabsList, TabsTrigger } from '../../ui'
import { Tip } from '../onboarding'
import { ReceiptTab } from './slots/ReceiptTab'
import { ScanTab } from './slots/ScanTab'
import { TypeTab } from './slots/TypeTab'

const tabs = [
  { id: 'type', label: 'Type', icon: Keyboard, Body: TypeTab },
  { id: 'scan', label: 'Scan', icon: ScanBarcode, Body: ScanTab },
  { id: 'receipt', label: 'Receipt', icon: Receipt, Body: ReceiptTab },
] as const

type Tab = (typeof tabs)[number]['id']
const isTab = (t: string | null): t is Tab => tabs.some((x) => x.id === t)

/**
 * Quick add (architecture-m3 §4): Type | Scan | Receipt, each ending in the shared review list.
 * The tab is in the URL (`?tab=`) so a link can open one; the M1 form stays one tap away.
 */
export function AddPage() {
  const [params, setParams] = useSearchParams()
  const t = params.get('tab')
  const tab: Tab = isTab(t) ? t : 'type'
  return (
    <Page
      title="Quick add"
      actions={
        <Button asChild variant="ghost" size="icon" aria-label="Recent captures">
          <Link to="/add/captures">
            <History aria-hidden />
          </Link>
        </Button>
      }
    >
      <Tip id="tip.add.quick" />
      <Tabs
        value={tab}
        onValueChange={(v) => setParams({ tab: v }, { replace: true })}
        className="flex flex-col gap-4"
      >
        <TabsList aria-label="How to add">
          {tabs.map(({ id, label, icon: Icon }) => (
            <TabsTrigger key={id} value={id}>
              <Icon className="size-4" aria-hidden />
              {label}
            </TabsTrigger>
          ))}
        </TabsList>
        {tabs.map(({ id, Body }) => (
          <TabsContent key={id} value={id}>
            <Body />
          </TabsContent>
        ))}
      </Tabs>
      <Button asChild variant="link" className="self-start">
        <Link to="/add/manual">
          <PencilLine aria-hidden />
          Type it in full
        </Link>
      </Button>
    </Page>
  )
}
