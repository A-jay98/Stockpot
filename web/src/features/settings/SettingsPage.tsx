import { Bell, MapPin, Store, Tags, Timer, UserRound } from 'lucide-react'
import { Link } from 'react-router'
import { Page } from '../../app/Page'
import { List, ListItem, Switch } from '../../ui'
import { FoodIcon, useColourfulIcons } from '../../ui/food-icons'
import { useMe } from '../auth/session'

export function SettingsPage() {
  const me = useMe().data
  const [colourful, setColourful] = useColourfulIcons()
  return (
    <Page title="Settings">
      <List aria-label="Account">
        <ListItem
          asChild
          leading={<UserRound />}
          title="Profile"
          subtitle={
            me ? `${me.user.displayName} · name, passkeys, devices` : 'Name, passkeys, devices'
          }
        >
          <Link to="/settings/profile" />
        </ListItem>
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
          subtitle="Expiry digest, Telegram"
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
    </Page>
  )
}
