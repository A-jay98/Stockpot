import { Link } from 'react-router'
import { Page } from '../../app/Page'
import { Badge, Button, cn } from '../../ui'
import { BackTo, Code, Column, CopyRows, card, NotRecommended, note, WithAccess } from './parts'
import { allScopes, scopeText } from './scopes'

const heading = 't-heading m-0 mt-2 flex flex-wrap items-center gap-2'

/** Settings → Connected apps → API guide, the short one. docs/public-api.md has the rest. */
export function GuidePage() {
  return (
    <Page title="API guide" actions={<BackTo to="/settings/apps" label="Back to Connected apps" />}>
      <Column>
        <WithAccess>
          {(o) => (
            <>
              <p className={note}>Use your List and Kitchen from your own apps and scripts.</p>
              <h2 className={heading}>
                Sign in with J ID <Badge tone="fresh">Recommended</Badge>
              </h2>
              <p className={note}>
                Use OAuth 2.0: the authorization code flow with PKCE for apps, or the device code
                flow for scripts. Ask only for the scopes you need, plus{' '}
                <code className="font-mono">offline_access</code> to stay signed in, and send the
                API address as <code className="font-mono">resource</code>.
              </p>
              <CopyRows
                rows={[
                  { label: 'API address', value: o.resource },
                  { label: 'Sign-in server', value: o.signInServer },
                ]}
              />
              <Button asChild variant="secondary" className="md:self-start">
                <Link to="/settings/apps/connect">How to connect</Link>
              </Button>

              <h2 className={heading}>Call the API</h2>
              <Code label="Request">{`curl ${o.apiUrl}/list/items \\
  -H "Authorization: Bearer $TOKEN" \\
  -H "Idempotency-Key: $(uuidgen)" \\
  --json '{"text": "milk, eggs and bread"}'`}</Code>
              <Code label="Answer">{`{"added": ["Eggs", "Bread"],
 "already_on_list": ["Milk"],
 "say": "Added eggs and bread. Milk was already on the list."}`}</Code>
              <p className={note}>
                Send the same Idempotency-Key when you retry, and nothing is added twice. Every
                request and answer is in the{' '}
                <a href={`${o.apiUrl}/openapi.yaml`} target="_blank" rel="noreferrer">
                  OpenAPI file
                </a>
                .
              </p>

              <h2 className={heading}>Scopes</h2>
              <ul
                aria-label="Scopes"
                className={cn(card, 'm-0 list-none p-0 [&>li+li]:border-t [&>li+li]:border-border')}
              >
                {allScopes.map((s) => (
                  <li key={s} className="flex flex-col px-4 py-2.5">
                    <code className="font-mono text-[14px] text-brand">{s}</code>
                    <span className="text-[13px] leading-5 text-ink-muted">
                      {scopeText[s].name}
                    </span>
                  </li>
                ))}
              </ul>

              <h2 className={heading}>
                Static keys <NotRecommended />
              </h2>
              <p className={note}>
                They go in the same header. A static key is a long-lived secret with no sign-in
                behind it, so use one only where OAuth isn’t possible. Never put one in a web page,
                a repository or anything you share.
              </p>
            </>
          )}
        </WithAccess>
      </Column>
    </Page>
  )
}
