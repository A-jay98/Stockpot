import {
  Bell,
  Lightbulb,
  MapPin,
  PlayCircle,
  Plug,
  Sparkles,
  Store,
  Tags,
  Timer,
  UserRound,
} from 'lucide-react'
import { Link } from 'react-router'
import { Page } from '../../app/Page'
import { List, ListItem, Switch, toast } from '../../ui'
import { FoodIcon, useColourfulIcons } from '../../ui/food-icons'
import { usePublicApi } from '../access/flag'
import { useMe } from '../auth/session'
import { replayTour, useUpdateOnboarding } from '../onboarding/state'

export function SettingsPage() {
  const me = useMe().data
  const publicApi = usePublicApi()
  const [colourful, setColourful] = useColourfulIcons()
  const onboarding = useUpdateOnboarding()
  return (
    <Page title="Settings">
      <List aria-label="Account">
        <ListItem
          asChild
          leading={<UserRound />}
          title="Profile"
          subtitle={me ? `${me.user.displayName} · account, devices` : 'Account, devices'}
        >
          <Link to="/settings/profile" />
        </ListItem>
        {publicApi && (
          <ListItem
            asChild
            leading={<Plug />}
            title="Connected apps"
            subtitle="Apps, scripts and Siri that use Stockpot"
          >
            <Link to="/settings/apps" />
          </ListItem>
        )}
      </List>
      <List aria-label="Household">
        <ListItem asChild leading={<Store />} title="Stores" subtitle="Where you shop">
          <Link to="/settings/stores" />
        </ListItem>
        <ListItem
          asChild
          leading={<MapPin />}
          title="Locations"
          subtitle="Fridge, freezer, pantry and more"
        >
          <Link to="/settings/locations" />
        </ListItem>
        <ListItem asChild leading={<Timer />} title="Food rules" subtitle="How long things keep">
          <Link to="/settings/food-rules" />
        </ListItem>
        <ListItem
          asChild
          leading={<Tags />}
          title="Learned names"
          subtitle="What your names mean, fix or forget them"
        >
          <Link to="/settings/names" />
        </ListItem>
        <ListItem
          asChild
          leading={<Bell />}
          title="Notifications"
          subtitle="Expiry digest, running low"
        >
          <Link to="/settings/notifications" />
        </ListItem>
      </List>
      <List aria-label="Appearance">
        <ListItem
          leading={<FoodIcon k="tangerine" size={22} />}
          title={<label htmlFor="colourful-icons">Colourful food icons</label>}
          subtitle="Off shows simple outline icons. Saved on this device."
          trailing={
            <Switch id="colourful-icons" checked={colourful} onCheckedChange={setColourful} />
          }
        />
      </List>
      <List aria-label="Help">
        <ListItem asChild leading={<Sparkles />} title="What’s new" subtitle="Recent features">
          <Link to="/settings/whats-new" />
        </ListItem>
        <ListItem
          asChild
          leading={<PlayCircle />}
          title="Replay the tour"
          subtitle="A quick look around"
        >
          <button type="button" onClick={replayTour} />
        </ListItem>
        <ListItem
          asChild
          leading={<Lightbulb />}
          title="Show tips again"
          subtitle="One-time hints on each screen"
        >
          <button
            type="button"
            onClick={() =>
              onboarding.mutate(
                { resetTips: true },
                { onSuccess: () => toast({ title: 'Tips will show again', tone: 'success' }) },
              )
            }
          />
        </ListItem>
      </List>
    </Page>
  )
}
