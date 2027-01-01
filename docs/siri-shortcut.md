# The Siri Shortcut

"Hey Siri, Stockpot list" → "What should I add?" → "Milk, eggs and bread" → "Added eggs and bread. Milk was already on the list."

Someone with an iPhone builds this Shortcut once and shares its iCloud link. An admin pastes the link in Stockpot, and from then on everyone can add it from Settings → Connected apps → **Add with Siri**.

It uses a [static key](public-api.md#static-keys-not-recommended) that can only add to the List, because a Shortcut can't stay signed in to Pocket ID reliably. The key is never part of the shared link: Shortcuts asks each person for their own.

The names below are from iOS 26. Older versions say **Show Result** instead of **Show Content**.

## Build it

About ten minutes, in the Shortcuts app. Tap **+** for a new shortcut and name it **Stockpot list**: the name is what people say to Siri.

Add these actions in order. Search for each by name.

1. **Text.** Leave it empty for now. It will hold the key.

2. **Ask for Input.** Input type **Text**, prompt `What should I add?`

3. **Get Contents of URL.**
   - URL: `https://stockpot.example.com/api/public/v1/list/items`, with your own address. It's the API address in Connected apps with `/v1/list/items` after it.
   - Open the action's options (**Show More**, or the arrow).
   - **Method:** `POST`.
   - **Headers:** add one. Key `Authorization`, value `Bearer ` (with the space) followed by the **Text** variable from step 1.
   - **Request Body:** `JSON`. Add a **Text** field with key `text`, and the input from step 2 as its value (**Ask for Input**, called **Provided Input** in some versions).

4. **Get Dictionary Value.** Get the **Value** for `say` in **Contents of URL**.

5. **Show Content.** Its content is the **Dictionary Value** from step 4. Siri reads it out.

That's all. Errors come with a `say` of their own, such as "Your Stockpot key no longer works. Make a new one in Stockpot.", so there is nothing to check for.

## Try it with your own key

1. In Stockpot, make a static key that can only **Add to the List**, and paste it in the empty Text action.
2. Run the Shortcut with the play button and type `milk`. Allow it to connect to your Stockpot address.
3. Check the List. The item says it came with your key.
4. Say "Hey Siri, Stockpot list".

## Ask for the key when someone adds it

1. Open the Shortcut's details (the arrow by its name, or the info button) and go to **Setup**.
2. Add an import question, and pick the **Text** action.
3. Question: `Paste your Stockpot key`. Leave the default answer empty.

## Share it

**Clear the key first.** Whatever is in the Text action goes along with the link.

1. Empty the Text action, and check that the import question has no default answer.
2. Revoke the key you tried it with, in Stockpot → Connected apps.
3. Tap Share → **Copy iCloud Link**.
4. Open the link on a second device, or ask someone else to. Adding it must ask for the key, and its Text action must otherwise be empty.
5. In Stockpot → Admin → Connected apps, paste the link as the Siri Shortcut. It starts with `https://www.icloud.com/shortcuts/`.

"Add with Siri" now shows in everyone's Connected apps.

The link is a copy from the moment you shared it. After a change to the Shortcut, share it again and paste the new link; people who added the old one keep that until they add the new one.

## When something is wrong

| what happens | why |
| --- | --- |
| Siri says the key no longer works | It expired or was revoked. Make a new one under Add with Siri, and paste it in the Shortcut's Text action. |
| Siri says it needs permission, or nothing happens | Run the Shortcut once by hand, and allow the connection. |
| "Stockpot didn't understand that request." | The body isn't JSON with a `text` field. |
| "Stockpot couldn't find that." | The address is wrong. |
| Two things went on as one | They were said without a pause and Stockpot wasn't sure. Say "and" between them. |
