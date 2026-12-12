import { History, Receipt, ScanBarcode } from 'lucide-react'
import { useEffect } from 'react'
import { Link, useNavigate, useSearchParams } from 'react-router'
import { Page } from '../../app/Page'
import { Button, Tabs, TabsContent, TabsList, TabsTrigger } from '../../ui'
import { type AddMode, useAddSheet } from '../add'
import { ReceiptTab } from './slots/ReceiptTab'
import { ScanTab } from './slots/ScanTab'

const tabs = [
  { id: 'scan', label: 'Scan', icon: ScanBarcode, Body: ScanTab },
  { id: 'receipt', label: 'Receipt', icon: Receipt, Body: ReceiptTab },
] as const

type Tab = (typeof tabs)[number]['id']
const isTab = (t: string | null): t is Tab => tabs.some((x) => x.id === t)

/**
 * Scan or snap into the Kitchen (architecture-m3 §5–6), each ending in the shared review list.
 * The tab is in the URL (`?tab=`) so the + sheet can open one. Typing moved into the + sheet
 * (architecture-ux-aplus §2): any other `/capture` link opens the sheet on Kitchen instead.
 */
export function AddPage() {
  const [params, setParams] = useSearchParams()
  const t = params.get('tab')
  if (!isTab(t)) return <OpenAddSheet mode="paste" />
  return (
    <Page
      title="Add to Kitchen"
      actions={
        <Button asChild variant="ghost" size="icon" aria-label="Recent captures">
          <Link to="/captures">
            <History aria-hidden />
          </Link>
        </Button>
      }
    >
      <Tabs
        value={t}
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
    </Page>
  )
}

/**
 * Old typed-add links: `/capture` (and `/add`, which redirects there) open the sheet's paste mode,
 * `/capture/manual` (and `/add/manual`) one item; both on Kitchen.
 */
export function OpenAddSheet({ mode = 'one' }: { mode?: AddMode }) {
  const { open } = useAddSheet()
  const navigate = useNavigate()
  // biome-ignore lint/correctness/useExhaustiveDependencies: once, on arrival
  useEffect(() => {
    void navigate('/kitchen', { replace: true })
    open({ target: 'kitchen', mode })
  }, [])
  return null
}
